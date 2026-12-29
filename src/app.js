/* app.js — 主控：上传 → 摄取 → OCR → 切题 → 听力 → 作答 → 渲染 → 导出
 *
 * 手机内存注意：300dpi 的 A4 画布约 2480×3508×4 ≈ 35MB，多页会直接 OOM。
 * 所以每页 OCR 完成后立刻把画布转成压缩 JPEG dataURL（用于「原图」页与原题截图），
 * 然后释放原始画布引用，让 GC 能回收。
 */
import { segmentPages, parseAnswerKey, TYPE_BY_NAME } from './segment.js?b=x';
import { ingestFile, cropBBox, warmUp, loadTesseract } from './ocr.js?b=x';
import {
  alignToQuestions, detectGroups, segmentsToSrt, segmentsFromText,
  transcribeBrowser, transcribeApi, decodeAudioTo16k,
} from './listening.js?b=x';
import { localSolve, llmSolve, verifySolve, retryUnsolved, visionOcr, thirdCheck, debateDisputed } from './solver.js?b=x';
import { resetUsage, usageLine, USAGE } from './cost.js?b=x';
import * as EXP from './export.js?b=x';
import { PROXY, apiHeaders } from './proxy.js?b=x';

/* ------------------------------------------------------------ 状态 */
const S = {
  papers: [], audios: [], result: null, cancelled: false, running: false,
  cfg: loadCfg(),
};
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

/* 常见厂商的 OpenAI 兼容地址。选预设只负责把下面几个输入框填好，
   字段仍可手动改——预设是省得你去抄文档，不是硬性限制。
   注意：Agent Plan 专属 Key（非 sk- 开头）必须配 /api/plan/v3，
   与方舟普通 Key 的 /api/v3 不通用，混用会 401。 */
const PRESETS = {
  /* 火山方舟豆包：新用户送 50 万 tokens 免费额度，走网页代理（直连有 CORS） */
  ark:       { base: PROXY.base + '/api/v3',
               model: 'doubao-seed-2-1-pro-260915', upstream: 'ark',
               asr: '', asrPath: '' },
  plan:      { base: 'https://ark.cn-beijing.volces.com/api/plan/v3',
               model: 'ark-code-latest', asr: '', asrPath: '' },
  openai:    { base: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
               asr: 'whisper-1', asrPath: '/audio/transcriptions' },
  /* DeepSeek 走网页代理：官方直连有 CORS，会被浏览器拦（Load failed）。
     这个预设自动填代理地址，你只需填自己的 DeepSeek Key。 */
  deepseek:  { base: PROXY.base, model: 'deepseek-flash', upstream: 'deepseek', asr: '', asrPath: '' },
  zhipu:     { base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', asr: '', asrPath: '' },
  silicon:   { base: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3', asr: '', asrPath: '' },
  dashscope: { base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', asr: '', asrPath: '' },
  moonshot:  { base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', asr: '', asrPath: '' },
  groq:      { base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile',
               asr: 'whisper-large-v3', asrPath: '/audio/transcriptions' },
};

function loadCfg() {
  const d = { baseUrl: PROXY.base + '/api/v3',
              model: 'doubao-seed-2-1-pro-260915', asrModel: '', asrPath: '', provider: 'ark',
              upstream: 'ark', verifyModel: '', verifyEnabled: false, vision: false,
              thirdModel: '', thirdBaseUrl: '', thirdApiKey: '', thirdUpstream: '',
              priceIn: '', priceOut: '', verifyPriceIn: '', verifyPriceOut: '',
              thirdPriceIn: '', thirdPriceOut: '',
              apiKey: '', boost: true, langs: 'chi_sim+eng',
              whisper: 'Xenova/whisper-tiny', mirror: true };
  try { Object.assign(d, JSON.parse(localStorage.getItem('ps_cfg') || '{}')); } catch { /* ignore */ }
  /* 旧版本存的是不带 /api/v3 的代理地址，方舟上游需要版本路径，这里自动补上 */
  if (d.upstream === 'ark' && (d.baseUrl || '').replace(/\/$/, '') === PROXY.base) d.baseUrl = PROXY.base + '/api/v3';
  /* 方舟语音走音频理解（多模态模型），旧的 doubao-seed-asr-* 模型名清掉 */
  if (d.upstream === 'ark' && /asr/i.test(d.asrModel || '')) d.asrModel = '';
  return d;
}
function saveCfg() {
  localStorage.setItem('ps_cfg', JSON.stringify(S.cfg));
}
function hasKey() { return !!S.cfg.apiKey?.trim(); }

/* ------------------------------------------------------------ 小工具 */
let toastTimer = null;
function toast(msg, kind = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}
function log(msg) {
  const box = $('#logBox');
  const t = new Date().toTimeString().slice(0, 8);
  box.textContent += `[${t}] ${msg}\n`;
  box.scrollTop = box.scrollHeight;
}
let lastStageMsg = '';
function stage(text, pct) {
  lastStageMsg = text;
  $('#stageText').textContent = text;
  if (pct !== undefined) {
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    $('#barIn').style.width = v + '%';
    $('#pctText').textContent = v + '%';
  }
  log(text);
}
function show(step) {
  for (const id of ['stepUpload', 'stepProgress', 'stepResult']) {
    $('#' + id).classList.toggle('hidden', id !== step);
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
function checkAbort() { if (S.cancelled) throw new Error('已取消'); }

/* ------------------------------------------------------------ 上传交互 */
function bindDrop(dropSel, inputSel, listSel, kind) {
  const drop = $(dropSel), input = $(inputSel), list = $(listSel);
  const open = () => input.click();
  drop.addEventListener('click', open);
  drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  input.addEventListener('change', () => { addFiles([...input.files], kind); input.value = ''; });
  ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => {
    e.preventDefault(); drop.classList.add('over');
  }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => {
    e.preventDefault(); drop.classList.remove('over');
  }));
  drop.addEventListener('drop', e => addFiles([...(e.dataTransfer?.files || [])], kind));
  return list;
}

function addFiles(files, kind) {
  if (!files?.length) return;
  const target = kind === 'paper' ? S.papers : S.audios;
  for (const f of files) {
    if (kind === 'paper' && !/\.(pdf|jpe?g|png|webp|bmp|gif|avif)$/i.test(f.name) && !f.type.startsWith('image/') && f.type !== 'application/pdf') {
      toast(`不支持的试卷格式：${f.name}`, 'err'); continue;
    }
    target.push(f);
  }
  renderFileList();
}

function renderFileList() {
  for (const [kind, arr, sel] of [['paper', S.papers, '#paperList'], ['audio', S.audios, '#audioList']]) {
    const ul = $(sel);
    ul.innerHTML = '';
    arr.forEach((f, i) => {
      const li = document.createElement('li');
      const nm = document.createElement('span'); nm.className = 'fn'; nm.textContent = f.name;
      const sz = document.createElement('span'); sz.className = 'fs'; sz.textContent = fmtSize(f.size);
      const rm = document.createElement('button'); rm.className = 'rm'; rm.textContent = '✕';
      rm.setAttribute('aria-label', '移除 ' + f.name);
      rm.onclick = () => { arr.splice(i, 1); renderFileList(); };
      li.append(nm, sz, rm);
      ul.appendChild(li);
    });
  }
  const ok = S.papers.length > 0 || ($('#listeningText').value.trim() && S.audios.length === 0 && S.papers.length > 0);
  $('#btnRun').disabled = S.papers.length === 0;
  $('#runHint').textContent = S.papers.length === 0
    ? '请先选择至少一份试卷'
    : `已选 ${S.papers.length} 份试卷${S.audios.length ? ` + ${S.audios.length} 段听力` : ''}，点开始解析`;
}

/* 粘贴截图：手机上长按图片也能走这条路 */
document.addEventListener('paste', e => {
  const items = [...(e.clipboardData?.items || [])];
  const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
  if (files.length) { addFiles(files, 'paper'); toast(`已粘贴 ${files.length} 张图片`); }
});

/* ------------------------------------------------------------ 设置抽屉 */
function openDrawer() {
  $('#cfgBase').value = S.cfg.baseUrl; $('#cfgModel').value = S.cfg.model;
  $('#cfgAsr').value = S.cfg.asrModel; $('#cfgKey').value = S.cfg.apiKey;
  $('#cfgAsrPath').value = S.cfg.asrPath || '/audio/transcriptions';
  $('#cfgPriceIn').value = S.cfg.priceIn || '';
  $('#cfgPriceOut').value = S.cfg.priceOut || '';
  $('#cfgVerifyPriceIn').value = S.cfg.verifyPriceIn || '';
  $('#cfgVerifyPriceOut').value = S.cfg.verifyPriceOut || '';
  $('#cfgThirdPriceIn').value = S.cfg.thirdPriceIn || '';
  $('#cfgThirdPriceOut').value = S.cfg.thirdPriceOut || '';
  $('#cfgVerifyModel').value = S.cfg.verifyModel || '';
  $('#cfgThirdModel').value = S.cfg.thirdModel || '';
  $('#cfgThirdBase').value = S.cfg.thirdBaseUrl || '';
  $('#cfgThirdKey').value = S.cfg.thirdApiKey || '';
  $('#cfgThirdUpstream').value = S.cfg.thirdUpstream || '';
  $('#cfgVerify').checked = !!S.cfg.verifyEnabled;
  $('#cfgVision').checked = !!S.cfg.vision;
  $('#cfgPreset').value = PRESETS[S.cfg.provider] ? S.cfg.provider : '';
  $('#optBoost').checked = S.cfg.boost; $('#optLangs').value = S.cfg.langs;
  $('#optWhisper').value = S.cfg.whisper; $('#optMirror').checked = S.cfg.mirror;
  $('#drawer').classList.remove('hidden');
}
function closeDrawer() { $('#drawer').classList.add('hidden'); }

/* ------------------------------------------------------------ 主流程 */
/* 屏幕常亮：iPhone 锁屏或切到后台后浏览器会暂停网页脚本（fetch/解码都会断），
   解析/解题期间用 Wake Lock 阻止自动锁屏；用户手动锁屏或切走仍会被系统暂停。 */
let _wakeLock = null;
async function keepAwake() {
  try {
    if ('wakeLock' in navigator && !_wakeLock) {
      _wakeLock = await navigator.wakeLock.request('screen');
      _wakeLock.addEventListener('release', () => { _wakeLock = null; });
    }
  } catch (_) { /* 不支持或被拒就静默 */ }
}
function releaseAwake() {
  try { if (_wakeLock) _wakeLock.release(); } catch (_) {}
  _wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.running) keepAwake();
});

async function run() {
  if (S.running) return;
  S.running = true; S.cancelled = false;
  $('#logBox').textContent = '';
  resetUsage();
  show('stepProgress');
  stage('准备…', 2);
  keepAwake();

  try {
    /* ---- 1. 摄取 + OCR ---- */
    await loadTesseract(m => stage(m, 5));
    if (S.cfg.boost) stage('已开启英文空格增强：每页会识别两遍，耗时约翻倍', 5);

    const pages = [];
    const pageImgs = [];                       // 压缩后的页面图 dataURL
    let idx = 0;
    for (let i = 0; i < S.papers.length; i++) {
      checkAbort();
      const f = S.papers[i];
      stage(`读取 ${f.name}（${fmtSize(f.size)}）`, 6 + 40 * (i / S.papers.length));
      let visFn = null;
      if (S.cfg.vision) {
        if (hasKey()) visFn = (dataUrl) => visionOcr(dataUrl, S.cfg);
        else log('⚠ 已勾选「AI 识图」但还没填 API Key，本页改用本地 OCR');
      }
      const got = await ingestFile(f, {
        langs: S.cfg.langs, englishBoost: S.cfg.boost, visionOcr: visFn,
      }, m => stage(m, undefined), undefined);
      if (visFn) log(`已用 AI 识图识别 ${f.name}（${got.length} 页）`);

      for (const p of got) {
        checkAbort();
        idx++;
        const realIdx = idx;
        /* 立刻裁原题截图 + 页面缩略图，然后释放画布，防止手机 OOM */
        pages.push({ index: realIdx, lines: p.lines, text: p.text });
        pageImgs.push({ index: realIdx, canvas: p.canvas, name: f.name });
      }
    }
    if (!pages.length) throw new Error('没有读到任何页面内容');

    const pageSizes = {};
    for (const p of pageImgs) pageSizes[p.index] = [p.canvas.width, p.canvas.height];

    /* ---- 2. 切题 ---- */
    stage('切分题目…', 52);
    const res = segmentPages(pages, pageSizes);
    stage(`切出 ${res.questions.length} 道题、${res.sections.length} 个大题`, 58);
    if (res.restart_pages.length) {
      log(`⚠ 检测到题号在第 ${res.restart_pages.join('、')} 页重新从 1 开始`
        + '（可能一次传了多份卷子）。答案册已按卷隔离，不会串号。');
    }

    /* ---- 3. 原题截图 ---- */
    stage('裁剪原题截图…', 62);
    const canvasByIdx = new Map(pageImgs.map(p => [p.index, p.canvas]));
    let cropped = 0;
    for (const q of res.questions) {
      checkAbort();
      const cv = canvasByIdx.get(q.page);
      if (cv && q.bbox) { q.crop = cropBBox(cv, q.bbox); if (q.crop) cropped++; }
    }
    stage(`${cropped}/${res.questions.length} 题裁出原题截图`, 66);

    /* 页面图转压缩 dataURL 后释放画布 */
    const thumbs = [];
    for (const p of pageImgs) {
      checkAbort();
      const c = p.canvas;
      const scale = Math.min(1, 1400 / c.width);
      const tc = document.createElement('canvas');
      tc.width = Math.round(c.width * scale); tc.height = Math.round(c.height * scale);
      tc.getContext('2d').drawImage(c, 0, 0, tc.width, tc.height);
      thumbs.push({ index: p.index, url: tc.toDataURL('image/jpeg', 0.78), name: p.name,
                    w: c.width, h: c.height });
    }
    /* 给题目挂上原页图：几何/函数图像/表格读不出文字，解题时把整页图带给视觉模型看。
       AI 识图模式全部挂；普通模式只挂题干里像是有图的题（提到图/figure/graph/table 等）。 */
    const pageUrl = new Map(thumbs.map(t => [t.index, t.url]));
    const NEED_FIG = /图|figure|diagram|graph|shown|illustrat|table|chart|下图|上图|如图|figure out/i;
    let figCount = 0;
    for (const q of res.questions) {
      const hay = `${q.stem || ''} ${q.section || ''}`;
      if (S.cfg.vision || NEED_FIG.test(hay)) {
        const u = pageUrl.get(q.page);
        if (u) { q.page_img = u; figCount++; }
      }
    }
    if (figCount) log(`已给 ${figCount} 道题附上原页图，解题时会让模型看图作答`);

    for (const p of pageImgs) { p.canvas.width = 0; p.canvas.height = 0; }   // 主动释放
    canvasByIdx.clear();
    pageImgs.length = 0;

    /* ---- 4. 听力 ---- */
    let listening = null;
    const pasted = $('#listeningText').value.trim();
    const needListening = S.audios.length > 0 || !!pasted;
    const listeningQs = res.questions.filter(q => q.qtype === 'listening');

    if (needListening) {
      if (S.audios.length) {
        const mode = document.querySelector('input[name=asrMode]:checked').value;
        for (let i = 0; i < S.audios.length; i++) {
          checkAbort();
          const f = S.audios[i];
          stage(`处理听力音频 ${f.name}（${fmtSize(f.size)}）`, 70);
          let r = null;
          if (mode === 'api' || (mode === 'auto' && hasKey())) {
            if (!hasKey()) throw new Error('选择了云端转写，但设置里没填 API Key');
            r = await transcribeApi(f, S.cfg, m => stage(m, undefined));
          } else {
            r = await transcribeBrowser(f, { model: S.cfg.whisper, mirror: S.cfg.mirror, language: 'en' },
                                        m => stage(m, 74), () => {});
          }
          listening = listening ? mergeListening(listening, r) : r;
          stage(`转写完成：${r.segments.length} 段 / ${r.duration.toFixed(1)} 秒 / 引擎 ${r.engine}`, 80);
        }
      } else if (pasted) {
        stage('使用手动粘贴的听力原文', 78);
        const segs = segmentsFromText(pasted, listeningQs.length);
        listening = { engine: 'manual_paste', duration: 0, segments: segs,
                      text: segs.map(s => s.text).join(' '), note: '手动粘贴，无时间戳' };
      }

      if (listening) {
        listening.srt = segmentsToSrt(listening.segments);
        /* 三级对齐：口播题号 → 卷面分组 → 静音平均切分 */
        const groups = detectGroups(listeningQs);
        const aligned = alignToQuestions(listening.segments, listeningQs, groups.length ? groups : null);
        let hit = 0;
        for (const q of listeningQs) {
          const t = aligned[String(q.number)];
          if (t) { q.transcript = t; hit++; }
        }
        stage(`听力对齐：${hit}/${listeningQs.length} 道听力题拿到对应原文${groups.length ? `（卷面分 ${groups.length} 组）` : ''}`, 84);
      }
    } else if (listeningQs.length) {
      stage(`⚠ 卷面有 ${listeningQs.length} 道听力题，但没导入音频或原文，这些题只能识别题干`, 84);
    }

    /* ---- 5. 答案册回填 + 证据定位 ---- */
    stage('解析卷面参考答案…', 88);
    const globalKey = parseAnswerKey(res.answer_key_text);
    const keyByGroup = {};
    for (const [g, t] of Object.entries(res.answer_zones || {})) {
      const km = parseAnswerKey(t);
      if (Object.keys(km).length) keyByGroup[g] = km;
    }
    let useKey = null, flatKey = globalKey;
    if (Object.keys(keyByGroup).length > 1) {
      /* 多份卷子同传：题号会重复，必须按组隔离，否则 A 卷答案会填到 B 卷同题号上 */
      useKey = keyByGroup; flatKey = {};
      log(`检测到 ${Object.keys(keyByGroup).length} 组独立题号，答案册已按卷隔离`);
    } else if (Object.keys(keyByGroup).length === 1) {
      useKey = keyByGroup;
    }
    const totalKeys = Object.keys(flatKey).length
      + Object.values(keyByGroup).reduce((a, b) => a + Object.keys(b).length, 0);
    if (totalKeys) log(`从卷面解析到 ${totalKeys} 个参考答案`);

    stage('本地作答与原文依据定位…', 91);
    const stats = localSolve(res.questions, flatKey, listening?.text || '', useKey);
    log(`本地引擎：答案册回填 ${stats.from_key}，本地推断 ${stats.local_guess}，`
      + `证据定位 ${stats.evidence}，待大模型 ${stats.need_llm}`);

    /* ---- 6. 可选：大模型作答 ---- */
    let llmStats = { solved: 0, failed: 0, batches: 0 };
    if (hasKey() && stats.need_llm > 0) {
      stage(`用大模型补全 ${stats.need_llm} 道题…`, 93);
      try { llmStats = await llmSolve(res.questions, S.cfg, 3, m => stage(m, undefined)); }
      catch (e) { log('⚠ 大模型作答失败：' + e.message); }
    }

    /* ---- 6.2 单题重试：首轮没答出来的题逐题再问一次大模型并复核，连续失败就标未解答 ---- */
    if (hasKey() && res.questions.some(q => q.qtype !== 'essay'
        && !(q.qtype === 'listening' && !q.transcript)
        && !String(q.answer || '').trim())) {
      stage('单题重试没答出来的题目…', 95);
      try {
        const rt = await retryUnsolved(res.questions, S.cfg, { maxTry: 3, onStatus: m => stage(m, undefined) });
        if (rt.tried) {
          log(`单题重试：尝试 ${rt.tried} 题，补答 ${rt.rescued} 题，标记未解答 ${rt.gaveUp} 题`);
          llmStats.retry = rt;
        }
      } catch (e) { log('⚠ 单题重试失败：' + e.message); }
    }

    /* ---- 6.5 双模型交叉校验（可选） ---- */
    let verifyStats = { checked: 0, corrected: 0, failed: 0 };
    if (S.cfg.verifyEnabled && S.cfg.verifyModel && hasKey()) {
      stage('用校验模型复核答案…', 96);
      try { verifyStats = await verifySolve(res.questions, S.cfg, 3, m => stage(m, undefined)); }
      catch (e) { log('⚠ 交叉校验失败：' + e.message); }
      if (verifyStats.checked) {
        log(`交叉校验：复核 ${verifyStats.checked} 题，纠错 ${verifyStats.corrected} 题，失败 ${verifyStats.failed}`);
      }
    }

    /* ---- 6.7 三号模型复算 + 三模型会诊（最多 3 轮） ---- */
    let thirdStats = null;
    if (S.cfg.verifyEnabled && S.cfg.verifyModel && S.cfg.thirdModel && hasKey()
        && res.questions.some(q => q.verified === 'corrected')) {
      try {
        stage('三号模型复算被纠错的题目…', 97);
        const tc = await thirdCheck(res.questions, S.cfg, m => stage(m, undefined));
        let db = null;
        if (tc.disagreed > 0) {
          stage('三模型会诊（最多 3 轮）…', 98);
          db = await debateDisputed(res.questions, S.cfg, { maxRounds: 3, onStatus: m => stage(m, undefined) });
        }
        thirdStats = { third: tc, debate: db };
        log(`三号模型：复算 ${tc.checked} 题，一致 ${tc.agreed}，分歧 ${tc.disagreed}，失败 ${tc.failed}`
          + (db ? `；会诊 ${db.debated} 题，达成一致 ${db.consensus}，仍有分歧 ${db.unresolved}，共 ${db.roundsUsed} 轮` : ''));
      } catch (e) { log('⚠ 三号模型复算失败：' + e.message); }
    }

    /* ---- 7. 组装结果 ---- */
    const title = guessTitle(res.preamble, res.questions, S.papers[0]?.name);
    S.result = {
      title, preamble: res.preamble, sections: res.sections, questions: res.questions,
      listening, thumbs,
      meta: {
        pages: pages.length, engine: 'browser(tesseract.js)',
        stats: { local: stats, llm: llmStats, verify: verifyStats, third: thirdStats, cost: { ...USAGE } },
        answer_key: flatKey, answer_key_by_group: keyByGroup,
        answer_zones: res.answer_zones, restart_pages: res.restart_pages,
        groups: detectGroups(listeningQs),
      },
    };
    stage('完成', 100);
    render();
    show('stepResult');
    toast(`解析完成：${res.questions.length} 道题`, 'ok');
  } catch (e) {
    console.error(e);
    const where = lastStageMsg ? `（卡在：${lastStageMsg}）` : '';
    log('✗ 失败：' + (e?.message || e) + where);
    toast(e?.message === '已取消' ? '已取消' : '解析失败：' + (e?.message || e) + where, e?.message === '已取消' ? '' : 'err');
    if (e?.message !== '已取消') show('stepUpload'); else show('stepUpload');
  } finally {
    S.running = false;
    releaseAwake();
  }
}

function mergeListening(a, b) {
  const off = a.duration || 0;
  return {
    engine: a.engine + '+' + b.engine,
    duration: off + (b.duration || 0),
    segments: [...a.segments, ...b.segments.map(s => ({ ...s, start: s.start + off, end: s.end + off }))],
    text: [a.text, b.text].filter(Boolean).join(' '),
    note: [a.note, b.note].filter(Boolean).join('；'),
  };
}

function guessTitle(preamble, questions, fname) {
  /* 试卷抬头通常就是首行，如「上海市市西中学 2026 学年第一学期高一年级期末考试」 */
  const first = (preamble || '').split('\n').map(s => s.trim()).filter(Boolean)[0] || '';
  if (first && first.length >= 6 && first.length <= 60) return first;
  return (fname || '试卷').replace(/\.[^.]+$/, '') + ' · 解析结果';
}

/* ------------------------------------------------------------ 渲染 */
function render() {
  const r = S.result;
  const qs = r.questions;
  const answered = qs.filter(q => q.answer).length;
  const byType = {};
  for (const q of qs) byType[q.qtype] = (byType[q.qtype] || 0) + 1;

  $('#statsCard').innerHTML = `
    <div class="stat"><div class="k">识别题目</div><div class="v">${qs.length}</div></div>
    <div class="stat"><div class="k">已得答案</div><div class="v ${answered ? 'ok' : 'warn'}">${answered}</div></div>
    <div class="stat"><div class="k">大题 / 页面</div><div class="v">${r.sections.length} / ${r.meta.pages}</div></div>
    <div class="stat"><div class="k">听力题</div><div class="v">${byType.listening || 0}</div></div>`;
  const cl = $('#costLine');
  const line = usageLine() || (r.meta?.stats?.cost?.calls ? (() => {
    const u = r.meta.stats.cost;
    const money = u.cost >= 0.01 ? u.cost.toFixed(3) : u.cost.toFixed(4);
    return `本次大模型：调用 ${u.calls} 次，输入 ${u.prompt} / 输出 ${u.completion} tokens，估算费用约 ¥${money}`;
  })() : '');
  if (cl) { cl.textContent = line ? line + ' · 按官方刊例价估算，以账单为准' : ''; cl.classList.toggle('hidden', !line); }
  $('#tabQn').textContent = qs.length;

  /* 题型筛选器 */
  const sel = $('#filterType');
  sel.innerHTML = '<option value="">全部题型</option>'
    + Object.entries(byType).sort((a, b) => b[1] - a[1])
        .map(([t, n]) => `<option value="${t}">${TYPE_BY_NAME[t] || t}（${n}）</option>`).join('');

  $('#btnLlmSolve').classList.toggle('hidden', !hasKey());
  renderQuestions();
  renderListening();
  renderPages();
}

function renderQuestions() {
  const r = S.result;
  const ft = $('#filterType').value;
  const onlyUn = $('#onlyUnanswered').checked;
  const box = $('#qList');
  box.innerHTML = '';
  let lastSec = null, shown = 0;

  for (const q of r.questions) {
    if (ft && q.qtype !== ft) continue;
    if (onlyUn && q.answer) continue;
    shown++;
    if (q.section && q.section !== lastSec) {
      lastSec = q.section;
      const g = document.createElement('div');
      g.className = 'qgroup';
      g.textContent = q.section;
      box.appendChild(g);
    }
    box.appendChild(renderQ(q));
  }
  if (!shown) box.innerHTML = '<p class="hint" style="text-align:center;padding:20px">没有符合筛选条件的题目</p>';
}

/* 题目头部右侧的答案简介：短答案直接写出来，证明题写「详见证明」，长答案写「详见过程」 */
function answerBrief(q) {
  const raw = String(q.answer || '').trim();
  if (!raw) return '未作答';
  const stem = String(q.stem || '');
  const flat = EXP.latexToUnicode(raw).replace(/\s+/g, ' ').trim();
  if (/证明|求证|试证/.test(stem) || /^(证明|求证|试证)[：:，,\s]/.test(flat)) return '详见证明';
  const hasSteps = raw.includes('\n') || /(综上所述|故得证|所以|因此)/.test(flat) && flat.length > 24;
  if (q.qtype === 'essay' || hasSteps || flat.length > 18) return '详见过程';
  return flat.slice(0, 18);
}

function renderQ(q) {
  const item = document.createElement('div');
  item.className = 'qitem';
  const tagCls = q.answer ? (q.answer_source === 'llm' ? 'qtag llm' : 'qtag ans') : 'qtag noans';
  const tagTxt = answerBrief(q);

  const head = document.createElement('div');
  head.className = 'qhead';
  head.innerHTML = `<span class="qno${q.parent_number ? ' sub' : ''}">${esc(q.number)}</span>
    <span class="qtitle">${q.stem ? mathHtml(firstLineRaw(q.stem), true) : esc(TYPE_BY_NAME[q.qtype] || '题目')}</span>
    <span class="qtag">${esc(TYPE_BY_NAME[q.qtype] || q.qtype)}</span>
    <span class="${tagCls}">${esc(tagTxt)}</span>`;

  const body = document.createElement('div');
  body.className = 'qbody hidden';
  head.onclick = () => body.classList.toggle('hidden');

  const parts = [];
  if (q.parent_number) parts.push(sec('所属大题', `第 ${q.parent_number} 题`));
  if (q.passage) parts.push(sec('材料 / 阅读文章', q.passage));
  parts.push(sec('题干', q.stem || '（空）'));
  if (q.options?.length) {
    const ul = document.createElement('ul');
    ul.className = 'opts';
    for (const o of q.options) {
      const li = document.createElement('li');
      if (q.answer === o.key) li.classList.add('hit');
      li.innerHTML = `<b>${esc(o.key)}.</b> ${mathHtml(o.text)}`;
      ul.appendChild(li);
    }
    const w = document.createElement('div'); w.className = 'qsec';
    w.innerHTML = '<div class="lbl">选项</div>';
    w.appendChild(ul);
    parts.push(w);
  }
  if (q.transcript) parts.push(sec('听力原文（已对齐到本题）', q.transcript));
  if (q.evidence?.length) {
    const w = document.createElement('div'); w.className = 'qsec';
    w.innerHTML = '<div class="lbl">原文依据</div>';
    for (const e of q.evidence) {
      const d = document.createElement('div'); d.className = 'ev'; d.textContent = e;
      w.appendChild(d);
    }
    parts.push(w);
  }
  if (q.answer) {
    const a = document.createElement('div'); a.className = 'ans-line';
    a.innerHTML = `<b>${mathHtml(q.answer)}</b> <span style="color:#888;font-size:11.5px">${esc(srcName(q.answer_source))}</span>`;
    parts.push(a);
  }
  const VTAGS = {
    confirmed: ['✓ 双模型一致', 'ok'],
    corrected: ['⚠ 交叉校验已纠错', 'warn'],
    triple_confirmed: ['✓ 三模型一致', 'ok'],
    debate_consensus: ['✓ 三模型讨论后一致', 'ok'],
    disputed: ['⚠ 三模型仍有分歧', 'warn'],
  };
  if (VTAGS[q.verified]) {
    const [txt, cls] = VTAGS[q.verified];
    const v = document.createElement('div'); v.className = 'vtag ' + cls; v.textContent = txt;
    if (q.debate_rounds) v.textContent += `（讨论 ${q.debate_rounds} 轮）`;
    parts.push(v);
  }
  if (q.verify_note) parts.push(sec('交叉校验评语', q.verify_note));
  if (q.explanation) parts.push(sec('解析', q.explanation));
  if (q.note) { const n = document.createElement('div'); n.className = 'note'; n.textContent = '⚠ ' + q.note; parts.push(n); }
  if (q.crop) {
    const im = document.createElement('img');
    im.className = 'crop'; im.src = q.crop; im.loading = 'lazy'; im.alt = '原题截图';
    parts.push(im);
  }
  parts.push(...editRow(q));
  for (const p of parts) body.appendChild(p);

  item.append(head, body);
  return item;
}

function sec(label, text, useMath = true) {
  const w = document.createElement('div');
  w.className = 'qsec';
  w.innerHTML = `<div class="lbl">${esc(label)}</div><div class="val">${useMath ? mathHtml(text) : esc(text)}</div>`;
  return w;
}

/* 手改答案/解析并写回——手机上也能直接改 */
function editRow(q) {
  const w = document.createElement('div');
  w.className = 'editrow';
  const ai = document.createElement('input');
  ai.type = 'text'; ai.value = q.answer || ''; ai.placeholder = '手填答案';
  ai.style.maxWidth = '110px';
  const ti = document.createElement('textarea');
  ti.rows = 1; ti.value = q.explanation || ''; ti.placeholder = '手填解析（可选）';
  const btn = document.createElement('button');
  btn.className = 'btn sm primary'; btn.textContent = '保存';
  btn.onclick = () => {
    q.answer = ai.value.trim();
    q.explanation = ti.value.trim();
    if (q.answer) { q.answer_source = 'manual'; q.needs_llm = false; }
    toast('已保存', 'ok');
    render();
  };
  w.append(ai, ti, btn);
  return [w];
}

function renderListening() {
  const box = $('#listenPanel');
  box.innerHTML = '';
  const L = S.result.listening;
  if (!L) {
    box.innerHTML = '<p class="hint">本次没有导入听力。英语卷可以上传录音自动转写，或直接粘贴听力原文。</p>';
    return;
  }
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.innerHTML = `引擎 <b>${esc(L.engine)}</b>｜时长 <b>${(L.duration || 0).toFixed(1)} 秒</b>｜
    <b>${L.segments.length}</b> 段${L.note ? '｜' + esc(L.note) : ''}`;
  box.appendChild(meta);

  if (S.audios[0]) {
    const au = document.createElement('audio');
    au.controls = true; au.preload = 'metadata';
    au.src = URL.createObjectURL(S.audios[0]);
    box.appendChild(au);
    /* 点时间戳跳到对应位置（事件委托，只绑一次） */
    box.addEventListener('click', e => {
      const t = e.target.closest('[data-seek]');
      if (t) { au.currentTime = Number(t.dataset.seek); au.play(); }
    });
  }

  const wrap = document.createElement('div');
  wrap.className = 'listen';
  for (const s of L.segments) {
    const d = document.createElement('div');
    d.className = 'seg';
    const ts = document.createElement('span');
    ts.className = 't'; ts.textContent = fmtTime(s.start);
    if (S.audios[0]) { ts.dataset.seek = String(s.start); ts.title = '点击跳播'; }
    const x = document.createElement('span'); x.className = 'x'; x.textContent = s.text;
    d.append(ts, x);
    wrap.appendChild(d);
  }
  box.appendChild(wrap);
}

function renderPages() {
  const box = $('#pagePanel');
  box.innerHTML = '';
  for (const t of S.result.thumbs) {
    const f = document.createElement('figure');
    const im = document.createElement('img');
    im.src = t.url; im.loading = 'lazy'; im.alt = `第 ${t.index} 页`;
    const c = document.createElement('figcaption');
    c.textContent = `第 ${t.index} 页 · ${t.w}×${t.h} · ${t.name}`;
    f.append(im, c);
    box.appendChild(f);
  }
}

/* ------------------------------------------------------------ 导出 */
function doExport(kind) {
  const r = S.result;
  if (!r) return;
  try {
    let name = null;
    if (kind === 'docx') name = EXP.exportDoc(r, {});
    else if (kind === 'blank') name = EXP.exportDoc(r, { blank: true });
    else if (kind === 'md') name = EXP.exportMarkdown(r, {});
    else if (kind === 'key') name = EXP.exportAnswerKey(r);
    else if (kind === 'json') name = EXP.exportJson(r);
    else if (kind === 'srt') {
      name = EXP.exportSrt(r);
      if (!name) return toast('本次没有听力转写，无字幕可导出', 'err');
    } else if (kind === 'transcript') {
      name = EXP.exportListeningText(r);
      if (!name) return toast('本次没有听力转写，无原文可导出', 'err');
    } else if (kind === 'print') { EXP.printResult(r); return toast('已打开打印页，选「存为 PDF」'); }
    if (name) toast('已导出 ' + name, 'ok');
  } catch (e) { toast('导出失败：' + e.message, 'err'); }
}

/* ------------------------------------------------------------ 杂项 */
function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
/* 数学公式渲染：有 KaTeX 就排成真正数学公式，没加载到就把 LaTeX 转成 Unicode 符号文本 */
function mathHtml(raw, inlineOnly = false) {
  let s = esc(raw);
  const conv = (texEsc, display) => {
    if (inlineOnly) display = false;
    const tex = texEsc.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    if (window.katex) {
      try {
        return window.katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: 'ignore' });
      } catch (_) { /* 落到下面 */ }
    }
    return `<span class="mathfallback">${esc(EXP.latexToUnicode(tex))}</span>`;
  };
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (m, t) => conv(t, true));
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, (m, t) => conv(t, true));
  s = s.replace(/\\\(([\s\S]+?)\\\)/g, (m, t) => conv(t, false));
  s = s.replace(/\$([^$\n]+?)\$/g, (m, t) => conv(t, false));
  return s;
}

/* 标题用：取题干首行但保留 LaTeX 源码（交给 mathHtml 排版），只去掉 Markdown 标记 */
function firstLineRaw(s) {
  const t = String(s || '').replace(/\r/g, '').split('\n').map(x => x.trim()).filter(Boolean)[0] || '';
  return t.replace(/^#{1,6}\s*/, '').replace(/[*`]/g, '').trim().slice(0, 220);
}
function firstLine(s) {
  const t = String(s || '').replace(/\r/g, '').split('\n').map(x => x.trim()).filter(Boolean)[0] || '';
  return t.replace(/^#{1,6}\s*/, '').replace(/[*`$#>]/g, '').replace(/\\[a-zA-Z]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 110);
}
function srcName(s) {
  return { printed: '卷面已印', answer_key: '卷面参考答案', llm: '大模型', local: '本地推断', manual: '手动填写' }[s] || s || '';
}
function fmtTime(v) {
  const m = Math.floor(v / 60), s = Math.floor(v % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function testCfg() {
  const msg = $('#cfgMsg');
  if (!S.cfg.apiKey) { msg.textContent = '请先填 API Key'; return; }
  msg.textContent = '测试中…';
  try {
    const url = S.cfg.baseUrl.replace(/\/$/, '') + '/chat/completions';
    const r = await fetch(url, {
      method: 'POST',
      headers: apiHeaders(S.cfg),
      body: JSON.stringify({ model: S.cfg.model,
        messages: [{ role: 'user', content: '回复“ok”' }], max_tokens: 8 }),
    });
    if (r.ok) { msg.textContent = '✓ 连通正常'; msg.style.color = 'var(--ok)'; }
    else {
      const code = r.status, body = (await r.text()).slice(0, 140);
      let hint = '';
      if (code === 401 || code === 403) {
        hint = '　Key 被拒：确认用的是这家厂商的 Key。火山 Agent Plan 专属 Key（非 sk- 开头）'
             + '必须把预设选成「Agent Plan」，它的地址是 /api/plan/v3，和普通的 /api/v3 不通用。';
      } else if (code === 404) {
        hint = '　地址或模型名不对：检查「接口地址」结尾是否带版本路径、模型 ID 是否拼对。';
      } else if (code === 429) {
        hint = '　触发限流或额度用完。';
      }
      msg.textContent = `✗ ${code}: ${body}${hint}`;
      msg.style.color = 'var(--err)';
    }
  } catch (e) {
    msg.textContent = '✗ 请求失败：' + e.message
      + '（浏览器直连需目标服务允许跨域；火山方舟等厂商通常允许）';
    msg.style.color = 'var(--err)';
  }
}

function updateAsrWarn() {
  const mode = document.querySelector('input[name=asrMode]:checked').value;
  const w = $('#asrWarn');
  if (mode === 'api' && !hasKey()) {
    w.textContent = '选了云端转写但还没填 Key，去右上角 ⚙ 设置里填。';
    w.classList.remove('hidden');
  } else if (mode !== 'api' && !hasKey() && S.audios.length) {
    w.textContent = '未配 Key，将在浏览器本地跑 Whisper：首次要下载约 40MB 模型，手机上 1 分钟音频可能要算几分钟。想快就去设置里填 Key。';
    w.classList.remove('hidden');
  } else w.classList.add('hidden');
}

/* ------------------------------------------------------------ 绑定 */
function bind() {
  bindDrop('#dropPaper', '#filePaper', '#paperList', 'paper');
  bindDrop('#dropAudio', '#fileAudio', '#audioList', 'audio');
  $('#btnRun').onclick = run;
  $('#btnCancel').onclick = () => { S.cancelled = true; toast('正在取消…'); };
  $('#btnAgain').onclick = () => {
    S.papers = []; S.audios = []; S.result = null;
    $('#listeningText').value = '';
    renderFileList(); show('stepUpload');
  };
  $('#btnSettings').onclick = openDrawer;
  $('#btnCloseDrawer').onclick = closeDrawer;
  $('#drawer').onclick = e => { if (e.target.id === 'drawer') closeDrawer(); };
  $('#btnSaveCfg').onclick = () => {
    S.cfg.baseUrl = $('#cfgBase').value.trim() || S.cfg.baseUrl;
    S.cfg.model = $('#cfgModel').value.trim() || S.cfg.model;
    S.cfg.asrModel = $('#cfgAsr').value.trim();
    S.cfg.asrPath = $('#cfgAsrPath').value.trim() || '/audio/transcriptions';
    S.cfg.provider = $('#cfgPreset').value;
    S.cfg.upstream = PRESETS[S.cfg.provider]?.upstream || '';
    S.cfg.apiKey = $('#cfgKey').value.trim();
    S.cfg.verifyModel = $('#cfgVerifyModel').value.trim();
    S.cfg.thirdModel = $('#cfgThirdModel').value.trim();
    S.cfg.thirdBaseUrl = $('#cfgThirdBase').value.trim();
    S.cfg.thirdApiKey = $('#cfgThirdKey').value.trim();
    S.cfg.thirdUpstream = $('#cfgThirdUpstream').value;
    S.cfg.priceIn = $('#cfgPriceIn').value.trim();
    S.cfg.priceOut = $('#cfgPriceOut').value.trim();
    S.cfg.verifyPriceIn = $('#cfgVerifyPriceIn').value.trim();
    S.cfg.verifyPriceOut = $('#cfgVerifyPriceOut').value.trim();
    S.cfg.thirdPriceIn = $('#cfgThirdPriceIn').value.trim();
    S.cfg.thirdPriceOut = $('#cfgThirdPriceOut').value.trim();
    S.cfg.verifyEnabled = $('#cfgVerify').checked;
    S.cfg.vision = $('#cfgVision').checked;
    S.cfg.boost = $('#optBoost').checked;
    S.cfg.langs = $('#optLangs').value;
    S.cfg.whisper = $('#optWhisper').value;
    S.cfg.mirror = $('#optMirror').checked;
    saveCfg();
    toast('设置已保存在本机浏览器', 'ok');
    $('#btnLlmSolve')?.classList.toggle('hidden', !hasKey());
    updateAsrWarn();
  };
  /* 选预设只填「非空」的字段：某家没有语音模型时不清空你已有的配置 */
  $('#cfgPreset').onchange = () => {
    const p = PRESETS[$('#cfgPreset').value];
    if (!p) return;
    $('#cfgBase').value = p.base;
    $('#cfgModel').value = p.model;
    if (p.verifyModel) $('#cfgVerifyModel').value = p.verifyModel;
    if (p.asr) $('#cfgAsr').value = p.asr;
    if (p.asrPath) $('#cfgAsrPath').value = p.asrPath;
    toast(`已填入「${$('#cfgPreset').selectedOptions[0].textContent}」的默认配置，可直接改`, 'ok');
  };
  $('#btnTestCfg').onclick = () => { $('#btnSaveCfg').click(); testCfg(); };
  $$('input[name=asrMode]').forEach(r => r.onchange = updateAsrWarn);
  $('#filterType').onchange = renderQuestions;
  $('#onlyUnanswered').onchange = renderQuestions;
  $$('[data-exp]').forEach(b => b.onclick = () => doExport(b.dataset.exp));
  $$('.tab').forEach(t => t.onclick = () => {
    $$('.tab').forEach(x => x.classList.toggle('active', x === t));
    $('#tabQ').classList.toggle('hidden', t.dataset.tab !== 'q');
    $('#tabL').classList.toggle('hidden', t.dataset.tab !== 'l');
    $('#tabP').classList.toggle('hidden', t.dataset.tab !== 'p');
  });
  $('#btnLlmSolve').onclick = async () => {
    if (!S.result || !hasKey()) return;
    const todo = S.result.questions.filter(q => q.needs_llm);
    if (!todo.length) return toast('没有待补全的题目');
    toast(`正在用大模型作答 ${todo.length} 题…`);
    resetUsage();
    show('stepProgress'); stage('大模型作答…', 10);
    try {
      const st = await llmSolve(S.result.questions, S.cfg, 3, m => stage(m, undefined));
      S.result.meta.stats.llm = st;
      if (S.cfg.verifyEnabled && S.cfg.verifyModel) {
        stage('用校验模型复核…', 60);
        const vs = await verifySolve(S.result.questions, S.cfg, 3, m => stage(m, undefined));
        S.result.meta.stats.verify = vs;
      }
      if (S.cfg.verifyEnabled && S.cfg.verifyModel && S.cfg.thirdModel
          && S.result.questions.some(q => q.verified === 'corrected')) {
        stage('三号模型复算被纠错的题目…', 80);
        const tc = await thirdCheck(S.result.questions, S.cfg, m => stage(m, undefined));
        let db = null;
        if (tc.disagreed > 0) {
          stage('三模型会诊（最多 3 轮）…', 90);
          db = await debateDisputed(S.result.questions, S.cfg, { maxRounds: 3, onStatus: m => stage(m, undefined) });
        }
        S.result.meta.stats.third = { third: tc, debate: db };
      }
      stage(`完成：作答 ${st.solved} 题，失败 ${st.failed}`, 100);
      render(); show('stepResult');
      toast(`大模型补全 ${st.solved} 题`, 'ok');
    } catch (e) { toast('作答失败：' + e.message, 'err'); show('stepResult'); }
  };
  $('#listeningText').addEventListener('input', renderFileList);
}

/* 启动：把已保存的设置回填，并预热 OCR 引擎（后台下载语言包） */
bind();
renderFileList();
updateAsrWarn();
if (S.cfg.apiKey) $('#btnLlmSolve')?.classList.remove('hidden');
/* 空闲时预热，用户点「开始解析」就不用等语言包下载 */
if ('requestIdleCallback' in window) {
  requestIdleCallback(() => warmUp(S.cfg.langs).catch(() => {}), { timeout: 8000 });
} else {
  setTimeout(() => warmUp(S.cfg.langs).catch(() => {}), 2500);
}
