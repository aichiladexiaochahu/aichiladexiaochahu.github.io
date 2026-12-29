/* listening.js — 浏览器端听力导入、转写与三级对齐
 *
 * 转写有三条路，按可用性依次降级，任何一条都不该让功能直接失效：
 *   1. 配了大模型 Key → 走 ASR 接口（最快最准）
 *   2. 没 Key → transformers.js 在浏览器里跑 whisper-tiny
 *      （模型走 hf-mirror.com，国内可达；编码器 9MB + 解码器 29MB，手机上偏慢）
 *   3. 都不行 → 手动粘贴听力原文，照样能对齐到每道题
 *
 * 对齐策略逐条移植自 Python 版 app/pipeline/listening.py，行为保持一致。
 */

import { apiHeaders } from './proxy.js?b=x';
import { recordUsage } from './cost.js?b=x';

const NUM_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};
const NUM_ALT = Object.keys(NUM_WORDS).join('|');
/* 注意：这里走 new RegExp(模板串)，模板串里的反斜杠必须写两层。
   写成一层会被 JS 当无效转义吃掉（\\.→. 、\\s→s 、\\b→退格符），
   正则就永远匹配不上「Question 1」这类口播标记。 */
const RE_Q_MARK = new RegExp(`(?:question|number|no\\.?)\\s*(\\d{1,3}|${NUM_ALT})\\b`, 'i');
const GAP_SEC = 0.9;                                  // 对应 Python 的 listening_gap_sec

function markValue(raw) {
  if (/^\d+$/.test(raw)) return parseInt(raw, 10);
  return NUM_WORDS[raw.toLowerCase()] ?? null;
}

/* 按句切分，但不用 lookbehind。
   含 (?<=...) 的正则字面量在 iOS Safari 16.4 以下会在模块解析阶段直接抛
   SyntaxError，整个 listening.js 就加载不出来了。
   做法：先把切分点替换成哨兵 \u0001 再 split，结果与
   /(?<=[.!?。！？])\s+|\n+/ 完全一致（$1 未参与匹配时替换为空串）。 */
const RE_SENT_SPLIT = /([.!?。！？])\s+|\n+/g;
function splitSentencesPlain(t) {
  return String(t || '')
    .replace(RE_SENT_SPLIT, '$1\u0001')
    .split('\u0001')
    .map(s => s.trim())
    .filter(Boolean);
}

/* ------------------------------------------------------------ 切分 */
function splitByGaps(segments, target, minGap = 0) {
  if (target <= 1 || segments.length <= 1) return [segments];
  const gaps = [];
  for (let i = 1; i < segments.length; i++) gaps.push([segments[i].start - segments[i - 1].end, i]);
  gaps.sort((a, b) => (b[0] - a[0]) || (a[1] - b[1]));
  const threshold = Math.max(minGap, GAP_SEC);
  let picked = gaps.filter(([g]) => g >= threshold).map(([, i]) => i).slice(0, target - 1);
  for (const [, i] of gaps) {
    if (picked.length >= target - 1) break;
    if (!picked.includes(i)) picked.push(i);
  }
  picked = picked.sort((a, b) => a - b).slice(0, target - 1);
  const bounds = [0, ...picked, segments.length];
  const out = [];
  for (let k = 0; k < bounds.length - 1; k++) {
    if (bounds[k] < bounds[k + 1]) out.push(segments.slice(bounds[k], bounds[k + 1]));
  }
  return out;
}

export function splitByQuestions(segments, target, minGap = 0) {
  /* 切成 target 段：优先在「Question N」口播标记处切，其次在长静音处切 */
  if (!segments.length) return [];
  if (target <= 1) return [segments];

  const marks = [], seen = [];
  segments.forEach((s, i) => {
    const m = RE_Q_MARK.exec(s.text);
    if (m) {
      const v = markValue(m[1]);
      if (v && !seen.includes(v) && (!seen.length || v === seen[seen.length - 1] + 1)) {
        seen.push(v); marks.push(i);
      }
    }
  });
  if (marks.length >= Math.max(2, target - 2)) {
    const mk = marks.slice(0, target);
    const groups = [];
    for (let k = 0; k < mk.length; k++) {
      const end = k + 1 < mk.length ? mk[k + 1] : segments.length;
      if (mk[k] < end) groups.push(segments.slice(mk[k], end));
    }
    if (groups.length === target) return groups;
  }
  return splitByGaps(segments, target, minGap);
}

export function mapByMarks(segments) {
  /* 识别录音里口播的 "Question 1 / Number one"，建立 题号→文本 映射 */
  const out = {};
  let cur = null;
  for (const s of segments) {
    const m = RE_Q_MARK.exec(s.text);
    if (m) {
      const v = markValue(m[1]);
      if (v) {
        cur = v;
        const tail = s.text.slice(m.index + m[0].length).replace(/^[\s.,;:]+|[\s.,;:]+$/g, '');
        out[cur] = out[cur] || [];
        if (tail) out[cur].push(tail);
        continue;
      }
    }
    if (cur !== null) { (out[cur] = out[cur] || []).push(s.text); }
  }
  const res = {};
  for (const [k, v] of Object.entries(out)) if (v.length) res[k] = v.join(' ').trim();
  return res;
}

export function detectGroups(listeningQuestions) {
  /* 从卷面推断听力分组：「听第X段材料，回答第N至M题」即成组 */
  const groups = [];
  let cur = [], lastMarker = null;
  for (const q of listeningQuestions) {
    const hay = `${q.stem || ''} ${q.section || ''} ${q.passage || ''}`;
    const num = String(q.number || '').replace(/[()（）]/g, '');
    if (!/^\d+$/.test(num)) continue;
    const m = /听\s*第?\s*([一二三四五六七八九十\d]+)\s*段/.exec(hay)
           || /回答第?\s*(\d{1,3})\s*[至到\-~—]\s*(\d{1,3})\s*题/.exec(hay);
    const marker = m ? m[0] : null;
    if (marker && marker !== lastMarker) {
      if (cur.length) groups.push(cur);
      cur = []; lastMarker = marker;
    }
    cur.push(parseInt(num, 10));
  }
  if (cur.length) groups.push(cur);
  return groups.length > 1 ? groups : [];   // 只有 1 组等于没分组信息
}

export function alignToQuestions(segments, listeningQuestions, groups = null) {
  /* 三级策略，越靠前越可信：口播题号 → 卷面分组 → 静音平均切分 */
  if (!segments.length || !listeningQuestions.length) return {};
  const nums = [];
  for (const q of listeningQuestions) {
    const n = String(q.number || '').replace(/[()（）]/g, '');
    if (/^\d+$/.test(n)) nums.push(parseInt(n, 10));
  }
  if (!nums.length) return {};

  /* 策略 1：口播题号 */
  const marked = mapByMarks(segments);
  const hit = nums.filter(n => marked[n] !== undefined).length;
  if (hit >= Math.max(2, Math.floor(nums.length * 0.6))) {
    const full = segments.map(s => s.text).join(' ').trim();
    const out = {};
    for (const n of nums) {
      out[String(n)] = marked[n] !== undefined
        ? marked[n]
        /* 录音里没口播这题的题号（Whisper 漏识或题号被连读吞掉）：
           回填完整原文并显式标注，绝不留空 */
        : '[未定位到本题独立录音片段，以下为完整听力原文]\n' + full;
    }
    if (Object.keys(out).length) return out;
  }

  /* 策略 2：卷面分组 */
  if (groups && groups.length > 1) {
    const macro = splitByGaps(segments, groups.length);
    if (macro.length === groups.length) {
      const out = {};
      macro.forEach((part, gi) => {
        const group = groups[gi];
        const shared = part.map(s => s.text).join(' ').trim();
        if (group.length === 1) { out[String(group[0])] = shared; return; }
        const sub = splitByGaps(part, group.length);
        group.forEach((n, i) => {
          out[String(n)] = i < sub.length ? sub[i].map(s => s.text).join(' ').trim() : shared;
        });
        /* 长对话/短文材料通常整段共享，附上完整材料便于对照 */
        for (const n of group) {
          out[String(n)] = ((out[String(n)] || '') + `\n\n[本组完整材料] ${shared}`).trim();
        }
      });
      if (Object.keys(out).length) return out;
    }
  }

  /* 策略 3：静音平均切分 */
  const parts = splitByQuestions(segments, nums.length);
  const full = segments.map(s => s.text).join(' ').trim();
  const out = {};
  nums.forEach((n, i) => {
    out[String(n)] = i < parts.length ? parts[i].map(s => s.text).join(' ').trim() : full;
  });
  return out;
}

export function segmentsToSrt(segments) {
  const ts = v => {
    const h = Math.floor(v / 3600), m = Math.floor(v % 3600 / 60);
    const s = Math.floor(v % 60), ms = Math.round((v - Math.floor(v)) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };
  return segments.map((s, i) =>
    `${i + 1}\n${ts(s.start)} --> ${ts(s.end)}\n${s.text.trim()}\n`).join('\n');
}

/* ------------------------------------------------------------ 音频解码 */
/* 浏览器解码 → 单声道 → 重采样到 16kHz Float32（Whisper 要求） */
export async function decodeAudioTo16k(file, onStatus) {
  onStatus?.('解码音频…');
  const buf = await file.arrayBuffer();
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) throw new Error('当前浏览器不支持 AudioContext，无法解码音频');
  const ctx = new AC();
  let decoded;
  try { decoded = await ctx.decodeAudioData(buf); }
  finally { try { await ctx.close(); } catch { /* ignore */ } }

  const sr = decoded.sampleRate;
  const ch0 = decoded.getChannelData(0);
  let mono = ch0;
  if (decoded.numberOfChannels > 1) {
    const ch1 = decoded.getChannelData(1);
    mono = new Float32Array(ch0.length);
    for (let i = 0; i < ch0.length; i++) mono[i] = (ch0[i] + ch1[i]) / 2;
  }
  if (sr === 16000) return { audio: mono, duration: decoded.duration, sampleRate: sr };

  /* 线性插值重采样到 16k */
  const ratio = 16000 / sr;
  const outLen = Math.floor(mono.length * ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i / ratio;
    const i0 = Math.floor(src), i1 = Math.min(mono.length - 1, i0 + 1);
    const f = src - i0;
    out[i] = mono[i0] * (1 - f) + mono[i1] * f;
  }
  return { audio: out, duration: decoded.duration, sampleRate: 16000 };
}

/* ------------------------------------------------------------ 转写实现 */
let _pipe = null, _pipeModel = '';

export async function transcribeBrowser(file, opts = {}, onStatus, onProgress) {
  const model = opts.model || 'Xenova/whisper-tiny';
  const host = opts.mirror === false ? 'https://huggingface.co/' : 'https://hf-mirror.com/';
  onStatus?.(`加载浏览器语音模型 ${model}（首次约 40MB）…`);
  const tf = await import(`${'https://cdn.jsdelivr.net/npm'}/@huggingface/transformers@3`);
  tf.env.allowLocalModels = false;
  tf.env.remoteHost = host;
  tf.env.useBrowserCache = true;

  if (!_pipe || _pipeModel !== model) {
    const device = opts.device || (await hasWebGPU() ? 'webgpu' : 'wasm');
    _pipe = await tf.pipeline('automatic-speech-recognition', model, {
      device,
      progress_items: (p) => {
        if (p.status === 'progress' && p.total) {
          onStatus?.(`下载模型 ${Math.round((p.loaded / p.total) * 100)}%`);
        }
      },
    });
    _pipeModel = model;
  }

  const { audio, duration } = await decodeAudioTo16k(file, onStatus);
  onStatus?.(`转写中（音频 ${duration.toFixed(1)} 秒，浏览器端计算，请耐心等待）…`);
  const t0 = Date.now();
  const out = await _pipe(audio, {
    chunk_length_s: 30, stride_length_s: 5, return_timestamps: true,
    language: opts.language || 'en', task: 'transcribe',
  });

  const chunks = (out.chunks || []).filter(c => c.text?.trim());
  /* 有些模型不返回 timestamps，退化为按句均分时间轴 */
  let segments;
  if (chunks.length && chunks[0].timestamp) {
    segments = chunks.map(c => ({
      start: Number(c.timestamp[0] ?? 0),
      end: Number(c.timestamp[1] ?? c.timestamp[0] ?? 0),
      text: c.text.trim(),
    }));
  } else {
    const texts = chunks.length ? chunks.map(c => c.text.trim())
                                : splitSentencesPlain(out.text);
    const step = duration / Math.max(1, texts.length);
    segments = texts.map((t, i) => ({ start: i * step, end: (i + 1) * step, text: t }));
  }
  onProgress?.(1);
  return {
    engine: `browser_whisper(${model.split('/').pop()})`,
    language: opts.language || 'en',
    duration, segments,
    text: segments.map(s => s.text).join(' '),
    elapsed_sec: (Date.now() - t0) / 1000,
    note: '浏览器端本地转写，未上传任何音频',
  };
}

async function hasWebGPU() {
  try { return !!navigator.gpu && !!(await navigator.gpu.requestAdapter()); }
  catch { return false; }
}

/* 把 16k 单声道 Float32 编码成 16bit PCM WAV */
function encodeWav16k(audio) {
  const n = audio.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const wr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  wr(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); wr(8, 'WAVE'); wr(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); wr(36, 'data'); v.setUint32(40, n * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++, o += 2) {
    let x = Math.max(-1, Math.min(1, audio[i]));
    v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7FFF, true);
  }
  return new Uint8Array(buf);
}

function bytesToBase64(bytes) {
  let bin = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
  }
  return btoa(bin);
}

/* 火山方舟「音频理解」：把音频塞进 chat/completions 的 input_audio（base64），
   不是 OpenAI 的 /audio/transcriptions（方舟没有这个路由，会 404）。
   关键：不要在手机上 decodeAudioData——30 分钟的 mp3 解出来是几百 MB 的 Float32，
   iOS Safari 直接内存爆掉（表面现象就是 fetch「Load failed」）。
   所以这里按字节切块，直接上传原始音频片段（mp3 帧流从中间切开也能解码）。 */
const ARK_AUDIO_CHUNK = 4 * 1024 * 1024;      // 4MB 原始字节 → base64 约 5.3MB
const ARK_ASR_PROMPT = '你是语音转写引擎。请把音频里的内容逐字转写成文本，保留题号标记（如 Question 1 / Text 1）。不要翻译，不要总结，不要任何解释，只输出转写文本。';

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(new Error('读取音频失败'));
    fr.readAsDataURL(blob);
  });
}

function audioFormatOf(name = '', type = '') {
  const s = (name + ' ' + type).toLowerCase();
  if (s.includes('wav')) return 'wav';
  if (s.includes('m4a') || s.includes('mp4')) return 'm4a';
  if (s.includes('aac')) return 'aac';
  if (s.includes('mp3') || s.includes('mpeg')) return 'mp3';
  if (s.includes('ogg')) return 'ogg';
  return 'mp3';
}

function probeAudioDuration(file) {
  return new Promise(resolve => {
    try {
      const url = URL.createObjectURL(file);
      const a = new Audio();
      a.preload = 'metadata';
      a.onloadedmetadata = () => { const d = Number(a.duration) || 0; URL.revokeObjectURL(url); resolve(d); };
      a.onerror = () => { URL.revokeObjectURL(url); resolve(0); };
      a.src = url;
      setTimeout(() => resolve(0), 5000);
    } catch { resolve(0); }
  });
}

async function transcribeArkAudio(file, cfg, onStatus) {
  let model = (cfg.asrModel || '').trim();
  if (!model || /asr/i.test(model)) model = cfg.model;   /* 方舟语音走多模态模型，纯 ASR 模型名不适用 */
  if (!model) throw new Error('缺少模型名，无法调用方舟语音识别');
  const fmt = audioFormatOf(file.name, file.type);
  const url = (cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '') + '/chat/completions';
  const duration = await probeAudioDuration(file);
  /* 每段按「约 60 秒音频」切：开启深度思考时模型会想很久，代理 3 分钟不返回就断连（浏览器报 Load failed）。
     同时请求里带 thinking:disabled，一段音频几秒就回。 */
  const chunkBytes = duration > 5
    ? Math.max(256 * 1024, Math.min(3 * 1024 * 1024, Math.floor(file.size * 60 / duration)))
    : ARK_AUDIO_CHUNK;
  const total = Math.max(1, Math.ceil(file.size / chunkBytes));
  const texts = [];
  for (let c = 0; c < total; c++) {
    const blob = file.slice(c * chunkBytes, Math.min(file.size, (c + 1) * chunkBytes));
    onStatus?.(`云端转写 第 ${c + 1}/${total} 段…`);
    const b64 = await blobToBase64(blob);
    const payload = JSON.stringify({
      model, temperature: 0, thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: [
        { type: 'input_audio', input_audio: { data: b64, format: fmt } },
        { type: 'text', text: ARK_ASR_PROMPT },
      ] }],
    });
    let r = null, lastErr = null;
    for (let attempt = 1; attempt <= 2 && !r; attempt++) {
      try { r = await fetch(url, { method: 'POST', headers: apiHeaders(cfg), body: payload }); }
      catch (e) { lastErr = e; if (attempt < 2) onStatus?.('上传中断，重试…'); }
    }
    if (!r) throw new Error('上传音频失败（网络中断）：' + (lastErr?.message || ''));
    if (!r.ok) {
      const code = r.status, body = (await r.text()).slice(0, 300);
      let hint = '';
      if (code === 401 || code === 403) hint = '　Key 被拒，确认设置里的 Key 是方舟普通推理 Key。';
      else if (code === 413) hint = '　音频太大，换更短的片段或改用浏览器本地转写。';
      else if (/ModelNotOpen/i.test(body)) hint = '　这个模型还没开通：去方舟控制台「开通管理」点开通。';
      else if (/audio input is not supported/i.test(body)) hint = '　当前模型不支持听音频：把「语音模型」填成 doubao-seed-2-2-turbo-261215。';
      else if (code === 404) hint = '　语音模型名不对：填 doubao-seed-2-2-turbo-261215。';
      throw new Error(`方舟语音接口 ${code}: ${body}${hint}`);
    }
    const j = await r.json();
    recordUsage(model, j.usage, cfg);
    const t = j.choices?.[0]?.message?.content || '';
    if (t.trim()) texts.push(t.trim());
  }
  const fullText = texts.join('\n').trim();
  if (!fullText) throw new Error('云端转写没有返回文本');
  const segs = segmentsFromText(fullText);
  /* 文本没有时间戳：按各段字数占比把合成时间轴摊到真实时长上 */
  if (duration > 0) {
    const totalChars = segs.reduce((a, s) => a + s.text.length, 0) || 1;
    let t0 = 0;
    for (const s of segs) {
      const d = Math.max(0.3, (s.text.length / totalChars) * duration);
      s.start = t0; s.end = t0 + d; t0 += d;
    }
  }
  return { engine: `api(ark-audio:${model})`, language: cfg.language || 'en', duration,
           segments: segs, text: fullText, note: '方舟音频理解转写（无逐句时间戳）' };
}

export async function transcribeApi(file, cfg, onStatus) {
  /* 火山方舟没有 OpenAI 的 /audio/transcriptions 路由，走它的音频理解接口 */
  if (cfg.upstream === 'ark' || (!cfg.upstream && /volces\.com|tianacloud\.com/.test(cfg.baseUrl || ''))) {
    return transcribeArkAudio(file, cfg, onStatus);
  }
  /* OpenAI 兼容 /audio/transcriptions。浏览器直连需注意目标服务是否允许跨域。 */
  if (!cfg.asrModel?.trim()) {
    throw new Error('当前厂商预设没有可用的语音识别模型（如 DeepSeek、智谱不提供语音接口）。'
                  + '请改用「浏览器本地转写」，或直接「粘贴听力原文」。');
  }
  const url = (cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '')
            + (cfg.asrPath || '/audio/transcriptions');
  onStatus?.('调用云端语音识别…');
  const fd = new FormData();
  fd.append('file', file, file.name);
  fd.append('model', cfg.asrModel || 'doubao-seed-asr-250815');
  if (cfg.language) fd.append('language', cfg.language);
  fd.append('response_format', 'verbose_json');
  const r = await fetch(url, { method: 'POST', headers: apiHeaders(cfg, ''), body: fd });
  if (!r.ok) {
    const code = r.status, body = (await r.text()).slice(0, 300);
    let hint = '';
    if (code === 401 || code === 403) {
      hint = '　Key 被拒：火山 Agent Plan 专属 Key 与方舟普通 Key 不通用，'
           + '确认设置里的「厂商预设」与你手里的 Key 匹配。';
    } else if (code === 404) {
      hint = '　该厂商不支持这个语音接口路径，去设置改「语音接口路径」，或改用浏览器本地转写。';
    }
    throw new Error(`ASR 接口 ${code}: ${body}${hint}`);
  }
  const j = await r.json();
  const segs = (j.segments || []).map(s => ({ start: Number(s.start || 0), end: Number(s.end || 0), text: String(s.text || '').trim() }))
             .filter(s => s.text);
  if (!segs.length && j.text) {
    const texts = splitSentencesPlain(j.text);
    const step = (Number(j.duration) || texts.length) / Math.max(1, texts.length);
    texts.forEach((t, i) => segs.push({ start: i * step, end: (i + 1) * step, text: t }));
  }
  return { engine: `api(${cfg.asrModel || 'asr'})`, language: j.language || cfg.language || 'en',
           duration: Number(j.duration || 0), segments: segs,
           text: j.text || segs.map(s => s.text).join(' '), note: '' };
}

/* 手动粘贴原文 → 合成 segments。没有时间戳也能用策略 1（口播题号），
   没有时间戳时策略 2/3 退化为按句平均分配，仍能保证每题都有内容。 */
export function segmentsFromText(text, targetCount = 0) {
  const t = String(text || '').trim();
  if (!t) return [];
  /* 优先按口播题号标记切 */
  const parts = t.split(/(?=(?:question|number|no\.?)\s*(?:\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b)/i)
                 .map(s => s.trim()).filter(Boolean);
  const useParts = parts.length >= 2 ? parts
                 : splitSentencesPlain(t);
  const step = 3;                                    // 合成时间轴，仅用于排序与切分
  return useParts.map((s, i) => ({ start: i * step, end: (i + 1) * step - 0.1, text: s }));
}
