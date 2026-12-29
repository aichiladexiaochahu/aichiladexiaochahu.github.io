/* solver.js — 作答引擎（浏览器版）
 *
 * 设计原则与 Python 版一致：**宁可不答，不可乱答**。
 * 无 Key 时只做三件有把握的事：
 *   1. 从卷面「参考答案」区回填客观题答案（多卷混传时按分组隔离，防串号）；
 *   2. 为阅读/听力/完形题定位原文依据句；
 *   3. 仅当候选项显著领先时才给「本地推断答案」，并明确标注来源与置信度。
 * 其余题目保持 needs_llm=true，配好 Key 后一键补全。
 *
 * 移植注意：不使用 lookbehind（iOS Safari 16.4 以下不支持），
 * split_sentences 改用哨兵字符实现，与 Python 的 re.split 结果等价。
 */

import { apiHeaders } from './proxy.js?b=x';
import { recordUsage } from './cost.js?b=x';

const STOP_EN = new Set(`a an the and or but if then than that this these those of to in on at by for
with about against between into through during before after above below up down out off over
under again further once here there all any both each few more most other some such no nor
not only own same so too very can will just don should now is are was were be been being do
does did doing have has had having i you he she it we they them his her its our your their
what which who whom whose when where why how`.split(/\s+/).filter(Boolean));

/* 英文按词、中文按字 + 二元组，统一小写 */
export function tokenize(text) {
  if (!text) return [];
  const t = String(text).toLowerCase();
  const en = (t.match(/[a-z][a-z'\-]+|\d+/g) || []).filter(w => !STOP_EN.has(w) && w.length > 1);
  const cjk = t.match(/[\u4e00-\u9fff]/g) || [];
  const grams = [];
  for (let i = 0; i < cjk.length - 1; i++) grams.push(cjk[i] + cjk[i + 1]);
  return [...en, ...cjk, ...grams];
}

function overlap(a, b) {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a), sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  if (!inter) return 0;
  return inter / (Math.sqrt(sa.size) * Math.sqrt(sb.size));
}

/* 把 PDF/OCR 的硬换行重新拼成正常句子：
   上一行不以句末标点结尾、且下一行以小写字母/中文/数字开头 → 视为同句被折断 */
export function reflow(text) {
  if (!text) return '';
  const out = [];
  for (const raw of String(text).split('\n')) {
    const t = raw.trim();
    if (!t) { out.push(''); continue; }
    if (out.length && out[out.length - 1]) {
      const prev = out[out.length - 1];
      const c0 = t[0], cl = prev[prev.length - 1];
      const joinable = !'.!?。！？；;:：'.includes(cl)
        && (c0 === c0.toLowerCase() && /[a-z]/.test(c0)
            || (c0 >= '\u4e00' && c0 <= '\u9fff')
            || /\d/.test(c0));
      if (joinable) {
        const bothCjk = cl >= '\u4e00' && cl <= '\u9fff' && c0 >= '\u4e00' && c0 <= '\u9fff';
        out[out.length - 1] = prev + (bothCjk ? '' : ' ') + t;
        continue;
      }
    }
    out.push(t);
  }
  return out.join('\n');
}

const SENTINEL = '\u0001';
export function splitSentences(text) {
  if (!text) return [];
  let s = reflow(text);
  /* 对应 Python: re.split(r"(?<=[\.!?。！？])\s+|(?<=[\.!?])(?=[A-Z\u4e00-\u9fff])|\n{2,}") */
  s = s.replace(/\n{2,}/g, SENTINEL);
  s = s.replace(/([.!?。！？])\s+/g, `$1${SENTINEL}`);
  s = s.replace(/([.!?])(?=[A-Z\u4e00-\u9fff])/g, `$1${SENTINEL}`);
  return s.split(SENTINEL).map(x => x.trim()).filter(x => x.length > 3);
}

/* 返回 [最相关的原文句子, 各选项得分排序] */
export function localEvidence(q, extraCorpus = '') {
  const corpus = reflow([q.passage, q.transcript, extraCorpus].filter(Boolean).join('\n'));
  if (!corpus || !q.options?.length) return [[], []];

  const sents = splitSentences(corpus);
  if (!sents.length) return [[], []];
  const stemTokens = tokenize(q.stem);
  const scored = sents
    .map(s => [overlap(stemTokens, tokenize(s)), s])
    .sort((a, b) => b[0] - a[0]);
  const topSents = scored.slice(0, 4).filter(([sc]) => sc > 0.05).map(([, s]) => s);

  /* 用「题干 + 高分句」作为上下文给每个选项打分 */
  const ctx = [...stemTokens];
  for (const s of topSents) ctx.push(...tokenize(s));
  const low = corpus.toLowerCase();
  const optScores = q.options.map(o => {
    let sc = overlap(tokenize(o.text), ctx);
    const key = String(o.text).toLowerCase().replace(/^[\s.,;]+|[\s.,;]+$/g, '');
    if (key && key.length > 3 && low.includes(key)) sc += 0.35;   // 原文直接出现，额外加权
    return [o.key, Math.round(sc * 10000) / 10000];
  }).sort((a, b) => b[1] - a[1]);
  return [topSents, optScores];
}

/* 就地修改 questions，返回统计。answerKeyByGroup 优先于全局 answerKey */
export function localSolve(questions, answerKey = {}, transcript = '', answerKeyByGroup = null) {
  const stats = { from_key: 0, local_guess: 0, evidence: 0, need_llm: 0 };
  for (const q of questions) {
    /* 1) 卷面/答案册回填。小题 (1)(2) 不与大题号混用，避免张冠李戴 */
    let keymap = answerKey;
    if (answerKeyByGroup) keymap = answerKeyByGroup[q.group ?? 0] || {};
    if (!q.answer && Object.keys(keymap).length
        && !String(q.number).startsWith('(') && !q.parent_number) {
      const kn = String(q.number).trim();
      if (keymap[kn] !== undefined) {
        q.answer = keymap[kn];
        q.answer_source = 'answer_key';
        q.needs_llm = false;
        q.explanation = q.explanation || '答案取自试卷所附参考答案，非模型推断。';
        stats.from_key++;
      }
    }
    if (q.answer_source === 'printed') { stats.from_key++; q.needs_llm = false; }

    /* 2) 证据定位 */
    const corpus = q.qtype === 'listening' ? transcript : '';
    const [ev, scores] = localEvidence(q, corpus);
    if (ev.length) { q.evidence = ev.slice(0, 3); stats.evidence++; }
    if (scores.length && !q.answer) {
      const best = scores[0];
      const second = scores.length > 1 ? scores[1] : ['', 0];
      /* 只有显著领先才敢给答案，否则留空等 Key */
      if (best[1] > 0.25 && best[1] >= second[1] * 1.35) {
        q.answer = best[0];
        q.answer_source = 'local';
        q.note = `本地词面匹配推断，置信度 ${best[1].toFixed(2)}（次优 ${second[0]}:${second[1].toFixed(2)}）。建议配置大模型 Key 复核。`;
        q.needs_llm = true;                     // 仍建议复核
        stats.local_guess++;
      }
    }
    if (q.needs_llm && q.qtype !== 'essay') stats.need_llm++;
  }
  return stats;
}

/* ------------------------------------------------------------ 大模型（可选） */
const SOLVE_SYSTEM = `你是一位经验丰富的中国中学全科教师，正在为学生批改并讲解试卷。

请针对给出的每道题作答并讲解。严格要求：
1. 只输出 JSON，格式为 {"results": [{"number": "题号原文", "answer": "最终答案", "explanation": "解析", "knowledge_points": ["考点"], "confidence": 0.95}]}
2. number 必须与输入的 number 完全一致，不得改写、不得漏题、不得凭空增加。
3. answer 规则：
   - 选择题只写字母，如 "B"；多选题写字母连写，如 "ACD"；
   - 填空题写答案内容，多空用 " | " 分隔；
   - 解答题/作文写完整作答过程与最终结果，可用 Markdown；
   - 听力题若无录音原文依据，answer 填 ""，并在 explanation 说明「缺少听力原文，无法确定」。
4. explanation 用中文，说清「为什么选它」以及「其他选项为什么错」，理科题给出推导步骤，公式用 LaTeX 的 $...$ 包裹。解析要精炼：普通题 250 字以内，解答题不超过 600 字，不抄题干、不重复啰嗦。
5. 题目信息不足（图片缺失、材料被截断）时，confidence 给低分并在 explanation 指出缺什么，不要编造。
6. 若附图里包含原卷页面（几何图形、函数图像、表格、示意图），请结合图片作答；图形题要在 explanation 里写出从图中读到的条件（如边长、角度、坐标）。
7. 填空题若要求「填序号」（如 ①②③④），必须逐项判断后把所有正确的序号全部写出（例：①②③④），一个都不能漏。
8. answer 必须与 explanation 的最终结论完全一致：写 answer 前先对照解析复核——解析判定正确的序号/选项，answer 必须全部包含；解析判定错误的，answer 绝不能包含。两者矛盾时以解析为准修正 answer。`;

/* 双模型交叉校验：主模型作答后，用校验模型审阅，降低单模型幻觉。
 * 只校验「大模型 / 本地推断」出来的答案（answer_source 为 llm 或 local），
 * 卷面已印的参考答案（answer_key / printed）是标准答案，无需复核。 */
const VERIFY_SYSTEM = `你是一位严格的阅卷校验员，正在复核另一位 AI 教师给出的答案。

请逐题判断候选答案是否正确。严格要求：
1. 只输出 JSON，格式为 {"results": [{"number": "题号原文", "verdict": "correct"|"wrong", "correct_answer": "修正后的答案", "explanation": "判定理由", "confidence": 0.95}]}
2. number 必须与输入的 number 完全一致，不得改写、漏题、凭空增题。
3. 敢于推翻：只要发现步骤、公式、结论有任何错误，verdict 必须为 "wrong"，correct_answer 填修正后的正确答案。
4. 不盲目附和，也不鸡蛋里挑骨头：答案确实正确时 verdict 为 "correct"，correct_answer 可留空字符串。
5. 选择题修正答案只写字母（如 "B"，多选 "ACD"）；填空题多空用 " | " 分隔；解答题给出正确结论，可用 Markdown。
6. 必须核对 candidate_answer 与 candidate_explanation 的最终结论是否一致：尤其「填序号」类填空题是否漏写了正确的序号、答案是否与解析自相矛盾（解析说某项正确但答案没有它）。不一致必须判 "wrong"，并把与解析一致的完整正确答案写入 correct_answer。
7. 对「填序号」填空题，逐项核对每个序号的正误，把所有正确的序号完整列出（如解析论证四项均正确，答案就必须是 ①②③④）。`;

function pack(q) {
  const d = { number: q.number, section: q.section, type: q.qtype, stem: String(q.stem || '').slice(0, 3000) };
  if (q.options?.length) {
    d.options = {};
    for (const o of q.options) d.options[o.key] = String(o.text).slice(0, 400);
  }
  if (q.passage) d.passage = String(q.passage).slice(0, 6000);
  if (q.transcript) d.transcript = String(q.transcript).slice(0, 6000);
  return d;
}

/* 把字符串字面量里的裸换行/制表符转义掉，模型偶尔会输出非法控制字符 */
function sanitizeJsonStrings(s) {
  let out = '', inStr = false, esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) { esc = false; out += ch; }
      else if (ch === '\\') { esc = true; out += ch; }
      else if (ch === '"') { inStr = false; out += ch; }
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else out += ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}

/* 三级 JSON 抽取：直接 parse → 去 ```json 围栏 → 抓第一个 {...} */
export function parseJsonLoose(text) {
  const s = String(text || '').replace(/^\uFEFF/, '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* fall through */ }
  try { return JSON.parse(sanitizeJsonStrings(s)); } catch { /* fall through */ }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fenced) {
    const f = fenced[1].trim();
    try { return JSON.parse(f); } catch { /* fall through */ }
    try { return JSON.parse(sanitizeJsonStrings(f)); } catch { /* fall through */ }
  }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    const cut = s.slice(a, b + 1);
    try { return JSON.parse(cut); } catch { /* ignore */ }
    try { return JSON.parse(sanitizeJsonStrings(cut)); } catch { /* ignore */ }
  }
  return null;
}

/* 从模型输出里提取 results 数组：正常 parse 失败（输出超长被截断）时，
   扫出已经写完整的 {...} 对象抢救回来，剩下的题再由调用方拆小批重试，避免整批作废。 */
export function extractResults(raw) {
  const s = String(raw || '');
  const parsed = parseJsonLoose(s);
  const arr = Array.isArray(parsed) ? parsed : (parsed?.results || parsed?.data || []);
  if (Array.isArray(arr) && arr.length) return { results: arr, partial: false };

  const keyIdx = s.indexOf('"results"');
  let start = keyIdx >= 0 ? s.indexOf('[', keyIdx) : s.indexOf('[');
  if (start < 0) return { results: [], partial: false };
  const objs = [];
  let i = start + 1;
  while (i < s.length) {
    const a = s.indexOf('{', i);
    if (a < 0) break;
    let depth = 0, inStr = false, esc = false, b = -1;
    for (let j = a; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (!depth) { b = j; break; } }
    }
    if (b < 0) break;
    const frag = s.slice(a, b + 1);
    let obj = null;
    try { obj = JSON.parse(frag); } catch { try { obj = JSON.parse(sanitizeJsonStrings(frag)); } catch { /* skip */ } }
    if (obj && obj.number !== undefined) objs.push(obj);
    i = b + 1;
  }
  return { results: objs, partial: objs.length > 0 };
}

/* 兜底纠偏：解析里论证了所有序号都正确、答案却漏写时，把漏掉的序号补回去。
   只处理纯序号答案（如 ①②③④），且只在这道题的序号在解析里逐项有明确肯定结论时才动手。 */
export function reconcileComboAnswer(q) {
  const CIR = '①②③④⑤⑥⑦⑧⑨⑩';
  const ans = String(q.answer || '').trim();
  const expl = String(q.explanation || '');
  if (!expl || !ans) return false;
  if (!new RegExp('^[' + CIR + ']+$').test(ans)) return false;
  /* 题干里列出的序号（最多到 ⑩） */
  const stemItems = [...new Set((String(q.stem || '') + ' ' + (q.options || []).map(o => o.text).join(' ')).match(new RegExp('[' + CIR + ']', 'g')) || [])];
  if (stemItems.length < 2) return false;
  const items = stemItems.sort((a, b) => CIR.indexOf(a) - CIR.indexOf(b));
  /* 在解析中找每个序号分段的结论 */
  const pos = items.map(it => expl.indexOf(it));
  if (pos.some(p => p < 0)) return false;
  const order = items.map((it, k) => [it, pos[k]]).sort((a, b) => a[1] - b[1]);
  const verdict = {};
  for (let k = 0; k < order.length; k++) {
    const [it, p] = order[k];
    const end = k + 1 < order.length ? order[k + 1][1] : expl.length;
    const seg = expl.slice(p, Math.min(end, p + 400));
    const neg = /(错误|不正确|不成立|不对|有误|矛盾|排除|舍去|不合题意|错)/.test(seg);
    const positive = /(正确|成立|符合|无误)/.test(seg);
    verdict[it] = positive && !neg;
  }
  const shouldInclude = items.filter(it => verdict[it]);
  if (shouldInclude.length <= new Set(ans.split('')).size) return false;
  const cur = new Set(ans.split(''));
  const missing = shouldInclude.filter(it => !cur.has(it));
  if (!missing.length) return false;
  const fixed = items.filter(it => cur.has(it) || verdict[it]).join('');
  if (fixed === ans) return false;
  q.answer = fixed;
  q.answer_source = q.answer_source || 'llm';
  q.verify_note = (q.verify_note ? q.verify_note + ' ' : '') + `【一致性修正】解析论证 ${shouldInclude.join('')} 均正确，答案补全为 ${fixed}。`;
  return true;
}

async function chatFull(cfg, messages, maxTokens = 8192) {
  const url = (cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '') + '/chat/completions';
  /* 方舟的 thinking 模型默认开「深度思考」：思考好几分钟，代理 3 分钟就断连。
     关掉深度思考、提高 max_tokens 防解析被截断，一次几秒就回来。 */
  const build = mt => ({ model: cfg.model || 'doubao-seed-1-6-250615', messages, temperature: cfg.temperature ?? 0.2,
                         thinking: { type: 'disabled' }, max_tokens: mt });
  let r = await fetch(url, { method: 'POST', headers: apiHeaders(cfg), body: JSON.stringify(build(maxTokens)) });
  if (!r.ok) {
    const errText = await r.text();
    /* 某些模型上限更低：退回 4096 再试一次 */
    if (r.status === 400 && /max_tokens|maximum|超出/i.test(errText) && maxTokens > 4096) {
      r = await fetch(url, { method: 'POST', headers: apiHeaders(cfg), body: JSON.stringify(build(4096)) });
      if (!r.ok) throw new Error(`大模型接口 ${r.status}: ${(await r.text()).slice(0, 300)}`);
    } else {
      throw new Error(`大模型接口 ${r.status}: ${errText.slice(0, 300)}`);
    }
  }
  const j = await r.json();
  recordUsage(cfg.model || 'doubao-seed-1-6-250615', j.usage, cfg);
  return { content: j.choices?.[0]?.message?.content || '', finish: j.choices?.[0]?.finish_reason || '' };
}

async function chat(cfg, messages, maxTokens) {
  return (await chatFull(cfg, messages, maxTokens)).content;
}


/* AI 识图：把一页试卷图片交给多模态大模型转成纯文本，用于手写体 / 拍照卷。
   走的是当前配置的对话接口（方舟 2.1-pro 等支持图片输入），会消耗 token。 */
const VISION_PROMPT = `你是 OCR 引擎。请把图片里的试卷内容完整转写为纯文本，只输出文本本身，不要任何解释、不要 Markdown 代码围栏：
- 每行输出页面中的一行文字，保持原有换行与阅读顺序；
- 题号写在行首，如 "1. "、"21. "；选项 A. B. C. D. 各占一行；
- 手写文字也要识别；数学公式用普通文本（如 x^2、a/b）；
- 看不清的字用 □ 代替，不要编造；
- 忽略水印、页码、装订线等无关内容。`;

export async function visionOcr(dataUrl, cfg) {
  const url = (cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '') + '/chat/completions';
  const body = {
    model: cfg.model || 'doubao-seed-2-1-pro-260915',
    temperature: 0,
    thinking: { type: 'disabled' },
    max_tokens: 6000,
    messages: [{ role: 'user', content: [
      { type: 'text', text: VISION_PROMPT },
      { type: 'image_url', image_url: { url: dataUrl } },
    ] }],
  };
  const r = await fetch(url, { method: 'POST', headers: apiHeaders(cfg), body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`AI 识图接口 ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  recordUsage(body.model, j.usage, cfg);
  return j.choices?.[0]?.message?.content || '';
}

/* 分批作答，按大题排序以节省 token（同组题目共享材料）。
   批大小默认 3：一次 6 题解析太长会被 max_tokens 截断（非法 JSON）。
   即使仍被截断，也先抢救已写完整的题，剩下没答的再拆小批重试。 */
export async function llmSolve(questions, cfg, batch = 3, onStatus) {
  const todo = questions.filter(q => q.needs_llm && q.qtype !== 'essay');
  const stats = { solved: 0, failed: 0, batches: 0 };
  if (!todo.length) return stats;
  const sorted = [...todo].sort((a, b) => (a.section || '').localeCompare(b.section || '') || a.seq - b.seq);
  let pending = [...sorted];
  let size = Math.max(1, Math.min(batch, 3));
  while (pending.length) {
    const part = pending.slice(0, size);
    onStatus?.(`大模型作答（剩余 ${pending.length} 题，本批 ${part.length} 题）`);
    try {
      const { content, finish } = await chatFull(cfg, buildSolveMessages(part));
      const { results, partial } = extractResults(content);
      if (!results.length) {
        throw new Error(finish === 'length' ? '模型回答超长被截断' : '模型返回的内容不是合法 JSON（可能被截断）');
      }
      const byNum = new Map(results.map(r => [String(r.number), r]));
      const done = new Set();
      for (const q of part) {
        const r = byNum.get(String(q.number));
        if (!r) continue;
        if (r.answer !== undefined && String(r.answer).trim()) {
          q.answer = String(r.answer).trim();
          q.answer_source = 'llm';
          q.needs_llm = false;
          if (r.explanation) q.explanation = String(r.explanation);
          if (r.confidence !== undefined) q.llm_confidence = Number(r.confidence) || 0;
          if (Array.isArray(r.knowledge_points)) q.knowledge_points = r.knowledge_points;
          reconcileComboAnswer(q);
          done.add(q);
          stats.solved++;
        } else if (r.explanation) {
          q.explanation = String(r.explanation);
        }
      }
      if (!done.size) throw new Error(partial ? '截断前没有完整题目' : '返回结果未匹配到题号');
      stats.batches++;
      pending = pending.filter(q => !done.has(q));
      /* 整批都答上 → 恢复常规批大小；只答上一部分 → 缩小批大小再问剩下的 */
      size = done.size === part.length ? Math.max(1, Math.min(batch, 3)) : Math.max(1, Math.floor(size / 2));
    } catch (e) {
      if (size > 1) {
        size = Math.max(1, Math.floor(size / 2));
        onStatus?.(`⚠ 本批作答失败（${e.message}），改为每批 ${size} 题重试`);
        continue;
      }
      stats.failed += 1;
      onStatus?.(`⚠ 第 ${part[0]?.number} 题作答失败：${e.message}`);
      pending.shift();
    }
  }
  return stats;
}


/* 组装「带图作答」的 messages：几何图形、函数图像、表格这些读不出文字，把原卷页面图一起发给视觉模型看 */
function buildSolveMessages(part) {
  const imgs = [...new Set(part.map(q => q.page_img).filter(Boolean))].slice(0, 3);
  /* 同一篇材料挂在多道题上会重复发给模型，浪费上下文又容易让模型混乱：
     本批有 ≥2 题共用同一段 passage 时，只在顶层 shared_passage 发一次 */
  const shared = {};
  const items = part.map(q => {
    const d = pack(q);
    const pas = String(q.passage || '');
    if (pas.length > 80) {
      const used = part.filter(x => String(x.passage || '') === pas).length;
      if (used >= 2) {
        const key = 'P' + (Object.keys(shared).find(k => shared[k] === pas)?.slice(1) ?? Object.keys(shared).length + 1);
        shared[key] = pas.slice(0, 6000);
        delete d.passage;
        d.shared_passage = key;
      }
    }
    return d;
  });
  const body = { questions: items };
  if (Object.keys(shared).length) body.shared_passage = shared;
  const payload = JSON.stringify(body);
  const extra = '\n\n若题目带 shared_passage 字段，表示该题的材料在顶层 shared_passage 中，请结合材料作答。';
  const userMsg = imgs.length
    ? { role: 'user', content: [
        { type: 'text', text: payload + extra + '\n\n附图是这些题目所在的原卷页面（按顺序给出）：遇到几何图形、函数图像、表格、看图题，请直接看图作答。' },
        ...imgs.map(u => ({ type: 'image_url', image_url: { url: u } })),
      ] }
    : { role: 'user', content: payload + extra };
  return [{ role: 'system', content: SOLVE_SYSTEM }, userMsg];
}

function buildVerifyMessages(part) {
  return [
    { role: 'system', content: VERIFY_SYSTEM },
    { role: 'user', content: JSON.stringify({ questions: part.map(q => ({
      ...pack(q),
      candidate_answer: String(q._candAnswer || q.answer || ''),
      candidate_explanation: String(q.explanation || '').slice(0, 3000),
    })) }) },
  ];
}

/* 单题重试：首轮批量里没拿到答案的题，逐题单独再发给大模型，拿到答案后再复核；
   连续 maxTry 次仍失败就明确标记为「未解答」，不再空着。 */
export async function retryUnsolved(questions, cfg, { maxTry = 3, onStatus } = {}) {
  const todo = questions.filter(q => q.qtype !== 'essay' && !String(q.answer || '').trim()
    && !(q.qtype === 'listening' && !q.transcript));
  const stats = { tried: 0, rescued: 0, gaveUp: 0 };
  if (!todo.length || !cfg?.apiKey) return stats;
  for (let i = 0; i < todo.length; i++) {
    const q = todo[i];
    stats.tried++;
    onStatus?.(`单题重试 ${i + 1}/${todo.length}（第 ${q.number} 题）`);
    let got = false;
    for (let k = 0; k < maxTry && !got; k++) {
      try {
        const { content, finish } = await chatFull(cfg, buildSolveMessages([q]));
        const { results: rs } = extractResults(content);
        const r = rs.find(x => String(x.number) === String(q.number)) || rs[0];
        if (!r && finish === 'length') throw new Error('模型回答超长被截断');
        let ans = r && r.answer !== undefined ? String(r.answer).trim() : '';
        if (!ans) throw new Error('模型没给出有效答案');
        let expl = String(r?.explanation || q.explanation || '');
        /* 复核：同一模型（若配了校验模型则用校验模型）再确认一遍 */
        try {
          const vc = { ...cfg, model: cfg.verifyModel || cfg.model };
          const vraw = await chat(vc, buildVerifyMessages([{ ...q, _candAnswer: ans, explanation: expl }]), 4096);
          const vr = extractResults(vraw).results[0];
          if (vr) {
            if (String(vr.verdict || '').toLowerCase() === 'wrong' && String(vr.correct_answer || '').trim()) {
              ans = String(vr.correct_answer).trim();
            }
            if (vr.explanation) expl += '\n【复核】' + String(vr.explanation);
          }
        } catch (_) { /* 复核失败不推翻已得答案 */ }
        q.answer = ans;
        q.answer_source = 'llm';
        q.needs_llm = false;
        q.retry_ok = true;
        if (expl) q.explanation = expl;
        reconcileComboAnswer(q);
        got = true;
        stats.rescued++;
      } catch (e) {
        onStatus?.(`⚠ 第 ${q.number} 题第 ${k + 1} 次重试失败：${e.message}`);
      }
    }
    if (!got) {
      q.needs_llm = false;
      q.unanswered = true;
      q.explanation = (q.explanation ? q.explanation + '\n' : '')
        + `（已连续 ${maxTry} 次提交大模型仍未得到有效答案，标记为未解答）`;
      stats.gaveUp++;
    }
  }
  return stats;
}

/* 双模型交叉校验：主模型作答后，用校验模型复核，降低单模型幻觉。
 * 只校验「大模型 / 本地推断」出来的答案（answer_source 为 llm 或 local），
 * 卷面已印的参考答案（answer_key / printed）是标准答案，无需复核。 */
export async function verifySolve(questions, cfg, batch = 3, onStatus) {
  if (!cfg.verifyModel) return { checked: 0, corrected: 0, failed: 0 };
  const todo = questions.filter(q => q.answer
    && (q.answer_source === 'llm' || q.answer_source === 'local'));
  const stats = { checked: 0, corrected: 0, fixed: 0, failed: 0 };
  if (!todo.length) return stats;
  const vcfg = { ...cfg, model: cfg.verifyModel };   // 校验模型与主模型同厂商同 Key，只换 model
  const sorted = [...todo].sort((a, b) => (a.section || '').localeCompare(b.section || '') || a.seq - b.seq);
  let pending = [...sorted];
  let size = Math.max(1, Math.min(batch, 3));
  while (pending.length) {
    const part = pending.slice(0, size);
    onStatus?.(`交叉校验（剩余 ${pending.length} 题，本批 ${part.length} 题）`);
    try {
      const payload = part.map(q => ({
        ...pack(q),
        candidate_answer: String(q.answer || ''),
        candidate_explanation: String(q.explanation || '').slice(0, 3000),
      }));
      const { content: raw, finish } = await chatFull(vcfg, [
        { role: 'system', content: VERIFY_SYSTEM },
        { role: 'user', content: JSON.stringify({ questions: payload }) },
      ], 6144);
      const { results } = extractResults(raw);
      if (!results.length) throw new Error(finish === 'length' ? '校验回答超长被截断' : '校验返回不是合法 JSON');
      const byNum = new Map(results.map(r => [String(r.number), r]));
      let touched = 0;
      for (const q of part) {
        const r = byNum.get(String(q.number));
        if (!r) continue;
        touched++;
        stats.checked++;
        /* 留一份「主模型原始答案/解析」，三模型会诊时作为主模型立场 */
        if (q.llm_answer === undefined) q.llm_answer = q.answer;
        if (q.llm_explanation === undefined) q.llm_explanation = q.explanation;
        if (String(r.verdict).toLowerCase() === 'wrong') {
          const fix = String(r.correct_answer || '').trim();
          if (fix) { q.answer = fix; q.answer_source = 'llm'; q.verified = 'corrected'; }
          q.verify_note = String(r.explanation || '校验模型判定原答案有误');
          stats.corrected++;
        } else {
          q.verified = 'confirmed';
          if (r.explanation) q.verify_note = String(r.explanation);
        }
        if (r.confidence !== undefined) q.verify_confidence = Number(r.confidence) || 0;
        if (reconcileComboAnswer(q)) { q.verified = 'corrected'; stats.fixed++; }
      }
      if (!touched) throw new Error('校验结果未匹配到题号');
      pending = pending.filter(q => !byNum.has(String(q.number)));
      size = touched === part.length ? Math.max(1, Math.min(batch, 3)) : Math.max(1, Math.floor(size / 2));
    } catch (e) {
      if (size > 1) {
        size = Math.max(1, Math.floor(size / 2));
        onStatus?.(`⚠ 本批校验失败（${e.message}），改为每批 ${size} 题重试`);
        continue;
      }
      stats.failed += 1;
      onStatus?.(`⚠ 第 ${part[0]?.number} 题校验失败：${e.message}`);
      pending.shift();
    }
  }
  return stats;
}


/* ------------------------------------------------------------ 三号模型复算 + 三模型会诊 */
/* 交叉校验纠出错之后，把题交给第三个模型独立再算一遍；
   如果三号模型和校验模型的结论不一致，就让三个模型循环讨论，最多 maxRounds 轮。 */

function normAns(x) {
  return String(x || '').trim()
    .replace(/\$/g, '')
    .replace(/\\(?:left|right|text|mathrm|mathbf)\b/g, '')
    .replace(/\\d?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '$1/$2')
    .replace(/\\d?frac\s*([0-9A-Za-z])\s*\{([^{}]*)\}/g, '$1/$2')
    .replace(/\\d?frac\s*([0-9A-Za-z])\s*([0-9A-Za-z])/g, '$1/$2')
    .replace(/[\s,，。.;；:：、]/g, '')
    .replace(/（/g, '(').replace(/）/g, ')')
    .toLowerCase();
}

/* 两个答案是否等价：忽略空格/$、多选题字母顺序、序号顺序 */
export function sameAnswer(a, b) {
  const x = normAns(a), y = normAns(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (/^[a-g]+$/.test(x) && /^[a-g]+$/.test(y)) {
    return x.split('').sort().join('') === y.split('').sort().join('');
  }
  if (/^[①②③④⑤⑥⑦⑧⑨⑩]+$/.test(x) && /^[①②③④⑤⑥⑦⑧⑨⑩]+$/.test(y)) {
    return x.split('').sort().join('') === y.split('').sort().join('');
  }
  return false;
}

function thirdCfg(cfg) {
  const c = { ...cfg, model: cfg.thirdModel || cfg.model };
  if (cfg.thirdBaseUrl) c.baseUrl = cfg.thirdBaseUrl;
  if (cfg.thirdApiKey) c.apiKey = cfg.thirdApiKey;
  if (cfg.thirdUpstream) c.upstream = cfg.thirdUpstream;
  return c;
}

const DEBATE_SYSTEM = `你是一位严谨的阅卷仲裁员。现在有三个 AI 模型对同一道题给出了不同答案，请你独立重新解题并作出裁决。

严格要求：
1. 只输出 JSON，格式为 {"results": [{"number": "题号原文", "final_answer": "你认为正确的最终答案", "reason": "裁决理由：独立推导过程，并指出其他答案错在哪", "confidence": 0.95}]}
2. 不要因为多数模型选某个答案就附和——必须自己独立推导后再判断；如果另两个答案确实都错，就写你自己算出的答案。
3. answer 规则：选择题只写字母（多选连写如 "ACD"）；填空题多空用 " | " 分隔；「填序号」题把所有正确的序号写全（如 ①②③④）；解答题写最终结论与关键步骤。
4. reason 用中文、精炼（250 字以内），公式用 LaTeX 的 $...$ 包裹。
5. number 必须与输入的 number 完全一致。`;

/* 三号模型：对「交叉校验纠错过」的题独立重算。返回 {checked, agreed, disagreed, failed} */
export async function thirdCheck(questions, cfg, onStatus) {
  const stats = { checked: 0, agreed: 0, disagreed: 0, failed: 0 };
  const todo = questions.filter(q => q.verified === 'corrected' && String(q.answer || '').trim());
  if (!todo.length || !cfg?.thirdModel) return stats;
  const t3 = thirdCfg(cfg);
  for (let i = 0; i < todo.length; i++) {
    const q = todo[i];
    onStatus?.(`三号模型复算 ${i + 1}/${todo.length}（第 ${q.number} 题）`);
    try {
      const { content, finish } = await chatFull(t3, buildSolveMessages([q]), 6144);
      const { results } = extractResults(content);
      const r = results.find(x => String(x.number) === String(q.number)) || results[0];
      const ans3 = r && r.answer !== undefined ? String(r.answer).trim() : '';
      if (!ans3) throw new Error(finish === 'length' ? '三号模型回答超长被截断' : '三号模型没给出答案');
      q.third_model = t3.model;
      q.third_answer = ans3;
      q.third_explanation = String(r.explanation || '').slice(0, 1500);
      stats.checked++;
      if (sameAnswer(ans3, q.answer)) {
        q.third_check = 'agree';
        q.verified = 'triple_confirmed';
        q.verify_note = (q.verify_note ? q.verify_note + '\n' : '')
          + `【三号模型 ${t3.model} 复算】与校验模型修正后的答案一致：${ans3}`;
        stats.agreed++;
      } else {
        q.third_check = 'disagree';
        stats.disagreed++;
      }
    } catch (e) {
      q.third_check = 'error';
      stats.failed++;
      onStatus?.(`⚠ 三号模型复算第 ${q.number} 题失败：${e.message}`);
    }
  }
  return stats;
}

async function askJudge(jcfg, q, cands, round) {
  const payload = JSON.stringify({
    round,
    question: pack(q),
    candidates: cands.map(c => ({
      model: c.role, model_id: c.model,
      answer: String(c.answer || '').slice(0, 1500),
      explanation: String(c.explanation || '').slice(0, 1200),
    })),
  });
  const { content, finish } = await chatFull(jcfg, [
    { role: 'system', content: DEBATE_SYSTEM },
    { role: 'user', content: payload + '\n\n请独立推导后给出最终答案。若题目带 shared_passage 提示可忽略，本题材料在 passage 字段。' },
  ], 4096);
  const { results } = extractResults(content);
  const r = results.find(x => String(x.number) === String(q.number)) || results[0];
  const ans = r && (r.final_answer ?? r.answer) !== undefined ? String(r.final_answer ?? r.answer).trim() : '';
  if (!ans) throw new Error(finish === 'length' ? '裁决被截断' : '未返回有效裁决');
  return { answer: ans, reason: String(r.reason || r.explanation || '').slice(0, 1200) };
}

/* 三个模型循环讨论：每轮三个模型各自看三方答案与理由后独立裁决（可坚持己见），
   出现 ≥2 个模型一致即收敛；最多 maxRounds 轮（默认且不超过 3 轮）。 */
export async function debateDisputed(questions, cfg, { maxRounds = 3, onStatus } = {}) {
  const roundsCap = Math.max(1, Math.min(3, maxRounds));
  const stats = { debated: 0, consensus: 0, unresolved: 0, roundsUsed: 0 };
  const todo = questions.filter(q => q.third_check === 'disagree' && String(q.answer || '').trim());
  if (!todo.length || !cfg?.thirdModel) return stats;
  const vcfg = { ...cfg, model: cfg.verifyModel || cfg.model };
  const t3 = thirdCfg(cfg);
  const roles = [
    { role: '主模型', model: cfg.model, cfg },
    { role: '校验模型', model: vcfg.model, cfg: vcfg },
    { role: '三号模型', model: t3.model, cfg: t3 },
  ];
  for (let qi = 0; qi < todo.length; qi++) {
    const q = todo[qi];
    stats.debated++;
    let cands = [
      { role: '主模型', model: cfg.model, answer: q.llm_answer || q.answer, explanation: q.llm_explanation || q.explanation || '' },
      { role: '校验模型', model: vcfg.model, answer: q.answer, explanation: q.explanation || q.verify_note || '' },
      { role: '三号模型', model: t3.model, answer: q.third_answer, explanation: q.third_explanation || '' },
    ];
    let settled = false, used = 0;
    const history = [];
    for (let rnd = 1; rnd <= roundsCap && !settled; rnd++) {
      used = rnd;
      onStatus?.(`三模型会诊 第 ${qi + 1}/${todo.length} 题 · 第 ${rnd} 轮（第 ${q.number} 题）`);
      const votes = [];
      for (const rl of roles) {
        try {
          const v = await askJudge(rl.cfg, q, cands, rnd);
          votes.push({ role: rl.role, model: rl.model, ...v });
        } catch (e) {
          votes.push({ role: rl.role, model: rl.model, answer: '', reason: '（本轮该模型未返回：' + e.message + '）' });
        }
      }
      /* 统计票数（按归一化答案归并） */
      const groups = [];
      for (const v of votes) {
        if (!v.answer) continue;
        const g = groups.find(g => sameAnswer(g.answer, v.answer));
        if (g) { g.votes.push(v); } else groups.push({ answer: v.answer, votes: [v] });
      }
      groups.sort((a, b) => b.votes.length - a.votes.length);
      history.push(`第${rnd}轮：` + votes.map(v => `${v.role}=${v.answer || '无'}`).join('；'));
      const top = groups[0];
      if (top && top.votes.length >= 2) {
        const finalAns = top.answer;
        const changed = !sameAnswer(finalAns, q.answer);
        q.answer = finalAns;
        q.answer_source = 'llm';
        q.verified = 'debate_consensus';
        q.debate_rounds = rnd;
        q.verify_note = (q.verify_note ? q.verify_note + '\n' : '')
          + `【三模型会诊·第 ${rnd} 轮达成一致（${top.votes.length}/3）】最终答案：${finalAns}`
          + (changed ? '（已改动校验模型原修正答案）' : '（维持校验模型修正答案）')
          + '\n裁决理由：' + top.votes.map(v => `[${v.role}] ${v.reason}`).join(' ｜ ');
        settled = true;
      } else if (groups.length > 1) {
        /* 本轮三方仍各执一词：把各自最终立场带进下一轮 */
        cands = votes.filter(v => v.answer).map(v => ({
          role: v.role, model: v.model, answer: v.answer, explanation: v.reason,
        }));
      }
      /* 三方都给出同一个答案时 top.votes.length === 3 已覆盖在上面的 >=2 分支 */
    }
    if (settled) {
      stats.consensus++;
      stats.roundsUsed += used;
    } else {
      /* 3 轮仍无多数：保留票数最多者（并列时保留校验模型修正答案），并标明分歧 */
      q.verified = 'disputed';
      q.debate_rounds = used;
      q.verify_note = (q.verify_note ? q.verify_note + '\n' : '')
        + `【三模型会诊：已讨论 ${used} 轮仍未取得多数一致，暂保留校验模型修正答案】\n`
        + history.join('\n');
      stats.unresolved++;
      stats.roundsUsed += used;
    }
  }
  return stats;
}
