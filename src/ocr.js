/* ocr.js — 浏览器端文档摄取与 OCR
 *
 * 两条 Python 版实测得来的经验，这里必须照搬，否则识别质量会明显倒退：
 *   1. **不做锐化**。UnsharpMask 会破坏 tesseract 的英文分词
 *      （"What is the woman" → "What isthe woman"），对照实验已证明
 *      原图与纯 autocontrast 都正常，所以只做灰度 + 对比度拉伸 + 小图放大。
 *   2. **有文字层的 PDF 优先取矢量坐标**，不退回 OCR。判据不能太严：
 *      数学卷含 √ ≤ ∩ ₂ ° 等符号，用「中日韩或字母占比 > 0.5」会误判成
 *      文字层不可用而退回 OCR，结果识别成乱码。改为只统计
 *      控制字符 / 私用区 / 替换符占比 < 0.12 即可信。
 */

const CDN = 'https://cdn.jsdelivr.net/npm';
const PDFJS_VER = '4.8.69';
const TESS_VER = '5';

/* 目标页宽：够 OCR 用即可，太大会让手机内存吃紧 */
const TARGET_WIDTH = 2000;
const MIN_PAGE_WIDTH = 1400;

let _tessLib = null, _pdfLib = null;

export async function loadTesseract(onStatus) {
  if (_tessLib) return _tessLib;
  onStatus?.('加载 OCR 引擎…');
  /* 用 script 标签加载 UMD 版，拿到全局 Tesseract（比 ESM 兼容性好） */
  await loadScript(`${CDN}/tesseract.js@${TESS_VER}/dist/tesseract.min.js`);
  if (!globalThis.Tesseract) throw new Error('tesseract.js 加载失败，请检查网络');
  _tessLib = globalThis.Tesseract;
  return _tessLib;
}

export async function loadPdfJs(onStatus) {
  if (_pdfLib) return _pdfLib;
  onStatus?.('加载 PDF 引擎…');
  const mod = await import(`${CDN}/pdfjs-dist@${PDFJS_VER}/build/pdf.min.mjs`);
  mod.GlobalWorkerOptions.workerSrc = `${CDN}/pdfjs-dist@${PDFJS_VER}/build/pdf.worker.min.mjs`;
  _pdfLib = mod;
  return mod;
}

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.async = true;
    s.onload = () => res(s);
    s.onerror = () => rej(new Error('脚本加载失败：' + src));
    document.head.appendChild(s);
  });
}

/* ------------------------------------------------------------ 文本清洗 */
/* 常见乱码修复：PDF 字体编码/OCR 产生的连字、错乱重音符号（UTF-8 当 Latin-1 读过的那种）、
   零宽字符、不换行空格等，统一清洗掉，避免「乱码」混进题目里。 */
const LIGATURES = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
const MOJIBAKE = [
  ['â€™', '’'], ['â€˜', '‘'], ['â€œ', '“'], ['â€\u009d', '”'], ['â€”', '—'], ['â€“', '–'],
  ['â€¦', '…'], ['â€¢', '•'], ['Ã©', 'é'], ['Ã¨', 'è'], ['Ã ', 'à'], ['Ãª', 'ê'], ['Ã®', 'î'],
  ['Ã´', 'ô'], ['Ã»', 'û'], ['Ã§', 'ç'], ['Ã±', 'ñ'], ['Ã¡', 'á'], ['Ã³', 'ó'], ['Ã­', 'í'],
  ['ï¼Œ', '，'], ['ï¼ˆ', '（'], ['ï¼‰', '）'], ['ï¼š', '：'], ['ï¼›', '；'], ['ï¼Ÿ', '？'],
  ['ï¼', '！'], ['ã€‚', '。'], ['ã€€', '　'], ['ã€', ''],
];
export function cleanText(s) {
  let t = String(s ?? '');
  if (!t) return t;
  for (const [a, b] of MOJIBAKE) if (t.includes(a)) t = t.split(a).join(b);
  t = t.replace(/[ﬁﬂﬀﬃﬄﬅﬆ]/g, c => LIGATURES[c] || c);
  /* 控制字符、零宽字符、私用区 → 去掉 */
  t = t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u2028\u2029\uFEFF\uE000-\uF8FF]/g, '');
  t = t.replace(/\uFFFD/g, '');
  t = t.replace(/[\u00A0\u3000]/g, ' ');
  t = t.replace(/[ \t]{2,}/g, ' ');
  return t.replace(/\s+$/, '');
}
function cleanLines(lines) {
  for (const l of lines || []) l.text = cleanText(l.text);
  return lines;
}

/* ------------------------------------------------------------ 图像预处理 */
export function preprocessCanvas(src) {
  let { width: w, height: h } = src;
  /* 小图放大到 MIN_PAGE_WIDTH，否则 tesseract 对低分辨率拍照卷识别率很差 */
  const scale = w < MIN_PAGE_WIDTH ? MIN_PAGE_WIDTH / w : 1;
  const cw = Math.round(w * scale), ch = Math.round(h * scale);

  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, cw, ch);

  const img = ctx.getImageData(0, 0, cw, ch);
  const d = img.data;
  /* 灰度 + autocontrast：按 1%/99% 分位拉伸，比固定阈值抗光照不均 */
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    d[i] = d[i + 1] = d[i + 2] = g;
    hist[g | 0]++;
  }
  const total = cw * ch;
  let lo = 0, hi = 255, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * 0.01) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= total * 0.01) { hi = v; break; } }
  if (hi - lo < 20) { lo = 0; hi = 255; }           // 已经是高对比图，别过度拉伸
  const k = 255 / (hi - lo);
  for (let i = 0; i < d.length; i += 4) {
    const v = Math.max(0, Math.min(255, (d[i] - lo) * k));
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(img, 0, 0);
  /* 刻意不做锐化，见文件头注释 */
  return c;
}

/* ------------------------------------------------------------ tesseract */
let _worker = null, _workerLangs = '';

async function getWorker(langs, onStatus) {
  const T = await loadTesseract(onStatus);
  if (_worker && _workerLangs === langs) return _worker;
  if (_worker) { try { await _worker.terminate(); } catch { /* ignore */ } _worker = null; }
  onStatus?.(`初始化 OCR（${langs}，首次需下载语言包）…`);
  _worker = await T.createWorker(langs, 1, {
    logger: m => { if (m?.status === 'loading language traineddata') onStatus?.(`下载语言包 ${langs} ${Math.round((m.progress || 0) * 100)}%`); },
  });
  /* PSM 4 = 单列可变大小文本，最贴合试卷版面 */
  await _worker.setParameters({ psm: '4', preserve_interword_spaces: '1' });
  _workerLangs = langs;
  return _worker;
}

/* 从 tesseract.js v5 的 blocks 结构里抽出行级坐标；兼容 v4 的 data.lines */
function extractLines(data) {
  const out = [];
  const push = (l) => {
    const b = l.bbox || {};
    const t = (l.text || '').replace(/\n+$/, '');
    if (!t.trim()) return;
    out.push({
      text: t, conf: Number(l.confidence ?? -1),
      left: Math.round(b.x0 ?? 0), top: Math.round(b.y0 ?? 0),
      right: Math.round(b.x1 ?? 0), bottom: Math.round(b.y1 ?? 0),
    });
  };
  if (Array.isArray(data.blocks)) {
    for (const bl of data.blocks) {
      for (const pa of bl.paragraphs || []) for (const ln of pa.lines || []) push(ln);
      for (const ln of bl.lines || []) push(ln);
    }
  } else if (Array.isArray(data.lines)) {
    for (const ln of data.lines) push(ln);
  }
  return out;
}

async function recognizeCanvas(canvas, langs, onStatus) {
  const w = await getWorker(langs, onStatus);
  const { data } = await w.recognize(canvas);
  return extractLines(data);
}

/* ------------------------------------------------------------ 英文空格增强 */
function cjkCount(s) { let n = 0; for (const c of s) if (c >= '\u4e00' && c <= '\u9fff') n++; return n; }
function alphaCount(s) { let n = 0; for (const c of s) if (/[A-Za-z]/.test(c)) n++; return n; }
function spaceCount(s) { let n = 0; for (const c of s) if (c === ' ') n++; return n; }

/* 逐行择优：不含中文的行，若 eng 单引擎版本词间空格更完整就用它。
   chi_sim+eng 混排引擎在英文上经常不插空格（"In a library" → "Inalibrary"），
   但中文必须靠 chi_sim，所以两个引擎都跑一遍按行取更好的那个。 */
export function mergeEnglishLines(mixed, eng) {
  if (!mixed?.length || !eng?.length) return mixed;
  const out = [];
  const used = new Set();
  for (const lm of mixed) {
    const text = lm.text || '';
    if (cjkCount(text)) { out.push(lm); continue; }
    const h = Math.max(8, Math.round((lm.bottom - lm.top) || 20));
    let best = null, bestD = Infinity;
    eng.forEach((le, i) => {
      if (used.has(i) || cjkCount(le.text || '')) return;
      const dy = Math.abs((le.top || 0) - (lm.top || 0));
      if (dy > h * 1.1) return;
      const dx = Math.min(Math.abs((le.left || 0) - (lm.left || 0)),
                          Math.abs((le.right || 0) - (lm.right || 0)));
      const d = dy + dx * 0.05;
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best === null) { out.push(lm); continue; }
    const te = eng[best].text || '';
    const am = alphaCount(text), ae = alphaCount(te);
    /* 字母量不能掉太多，且空格必须明显变多，才认定 eng 版更好 */
    if (ae >= am * 0.85 && spaceCount(te) >= spaceCount(text) + 1) {
      used.add(best);
      out.push({ ...lm, text: te, conf: Math.max(lm.conf ?? -1, eng[best].conf ?? -1), eng_boost: true });
    } else out.push(lm);
  }
  return out;
}

/* ------------------------------------------------------------ PDF 文字层 */
/* 判据只看控制字符 / 私用区 / 替换符占比。数学卷含 √ ≤ ∩ ₂ ° 等符号，
   用「中日韩或字母占比」会把它误判成不可用而退回 OCR，结果识别成乱码。 */
export function textLayerUsable(text) {
  if (!text || text.trim().length < 40) return false;
  let bad = 0, n = 0;
  for (const c of text) {
    n++;
    const cp = c.codePointAt(0);
    const isCtrl = (cp < 32 && cp !== 9 && cp !== 10 && cp !== 13) || cp === 127;
    const isPrivate = cp >= 0xE000 && cp <= 0xF8FF;
    const isRepl = cp === 0xFFFD;
    if (isCtrl || isPrivate || isRepl) bad++;
  }
  return n > 0 && bad / n < 0.12;
}

/* 把 pdf.js 的 textContent 拼成带坐标的行（等价于 Python 版的矢量文字层路径） */
function textContentToLines(tc, viewport) {
  const items = (tc.items || []).filter(it => it.str !== undefined);
  if (!items.length) return { lines: [], text: '' };
  const s = viewport.scale;
  const rows = [];
  for (const it of items) {
    const tr = it.transform;
    const x = tr[4] * s;
    const yTop = viewport.height - tr[5] * s - (it.height || 10) * s;
    const w = (it.width || 0) * s;
    const h = (it.height || 10) * s;
    rows.push({ str: it.str, x, yTop, w, h });
  }
  /* 按 y 聚成行（容差 = 行高的一半），行内按 x 排序，间隙大则补空格 */
  rows.sort((a, b) => a.yTop - b.yTop || a.x - b.x);
  const lines = [];
  let cur = null;
  for (const r of rows) {
    const tol = Math.max(3, r.h * 0.6);
    if (cur && Math.abs(r.yTop - cur.y) <= tol) {
      const gap = r.x - (cur.x + cur.w);
      /* 阈值 0.15：这份 PDF 的词间缝约 0.23~0.24 个行高，用 0.25 会把词粘在一起
         （debateconcerning / TVprograms / tomake）。标点前、开括号后不补空格。 */
      const nextIsPunct = /^[.,;:!?)\]}%”’…]/.test(r.str);
      const prevIsOpen = /[([{“‘]$/.test(cur.str);
      if (gap > r.h * 0.15 && !nextIsPunct && !prevIsOpen && !/\s$/.test(cur.str)) cur.str += ' ';
      cur.str += r.str;
      cur.w = (r.x + r.w) - cur.x;
      cur.conf = 100;
    } else {
      if (cur) lines.push(cur);
      cur = { str: r.str, x: r.x, y: r.yTop, w: r.w, h: r.h, conf: 100 };
    }
  }
  if (cur) lines.push(cur);

  const out = lines
    .filter(l => l.str.trim())
    .map(l => ({
      text: l.str.replace(/\s+$/, ''),
      conf: 100,
      left: Math.round(Math.max(0, l.x)),
      top: Math.round(Math.max(0, l.y)),
      right: Math.round(Math.max(0, l.x + l.w)),
      bottom: Math.round(Math.max(0, l.y + l.h)),
    }));
  return { lines: out, text: out.map(l => l.text).join('\n') };
}

/* ------------------------------------------------------------ 文件 → 页面 */
async function fileToCanvas(file) {
  if (file.type?.startsWith('image/') || /\.(jpe?g|png|webp|bmp|gif|avif|heic)$/i.test(file.name || '')) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = 'sync';
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('图片解码失败（iOS 拍的 HEIC 建议先转成 JPG）')); img.src = url; });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return { canvas: c, isPdf: false };
    } finally { setTimeout(() => URL.revokeObjectURL(url), 4000); }
  }
  throw new Error(`不支持的文件类型：${file.name}`);
}

/* 单个文件的完整摄取。返回 {index, lines, text, canvas, width, height, source}
   source: 'pdf_layer' | 'tesseract' | 'tesseract+boost' */

/* ---- AI 识图（大模型视觉 OCR）：用于手写体 / tesseract 识别不出的拍照卷 ---- */
function canvasToDataUrl(cv, maxW = 1400) {
  const k = Math.min(1, maxW / cv.width);
  const c = document.createElement('canvas');
  c.width = Math.round(cv.width * k);
  c.height = Math.round(cv.height * k);
  c.getContext('2d').drawImage(cv, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82);
}

/* 大模型返回的纯文本 → 伪行对象。
   w=0 是故意的：算 bbox 时会跳过这些行，不裁原题截图（没有真实坐标，裁了也是错的），
   但切题、作答、导出文字全部照常工作。 */
function visionLines(text) {
  const rows = String(text || '').replace(/^```[a-z]*\s*$/gim, '').split('\n')
    .map(s => s.trim()).filter(Boolean);
  return rows.map((t, i) => ({ text: t, left: 0, top: i * 36, right: 0, bottom: i * 36 + 28, w: 0, h: 28, conf: 99 }));
}

export async function ingestFile(file, opts = {}, onStatus) {
  const { langs = 'chi_sim+eng', englishBoost = true, pageRange } = opts;
  const isPdf = /\.pdf$/i.test(file.name || '') || file.type === 'application/pdf';
  const out = [];

  if (isPdf) {
    const pdfjs = await loadPdfJs(onStatus);
    const buf = await file.arrayBuffer();
    const doc = await pdfjs.getDocument({ data: buf }).promise;
    const n = doc.numPages;
    const from = pageRange?.from ?? 1, to = pageRange?.to ?? n;
    for (let p = from; p <= to; p++) {
      onStatus?.(`PDF 第 ${p}/${n} 页`);
      const page = await doc.getPage(p);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(4.2, Math.max(1.2, TARGET_WIDTH / base.width));
      const viewport = page.getViewport({ scale });

      /* 先试矢量文字层：命中就完全不用 OCR，手机上又快又准 */
      let tc = null;
      try { tc = await page.getTextContent(); } catch { tc = null; }
      const layer = tc ? textContentToLines(tc, viewport) : { lines: [], text: '' };
      if (textLayerUsable(layer.text)) {
        const canvas = await renderPdfPage(page, viewport);
        cleanLines(layer.lines);
        out.push({ index: p, lines: layer.lines, text: layer.lines.map(l => l.text).join('\n'), canvas,
                   width: canvas.width, height: canvas.height, source: 'pdf_layer' });
        continue;
      }

      /* 文字层不可用 → 渲染成图走 OCR */
      const canvas = await renderPdfPage(page, viewport);
      const pre = preprocessCanvas(canvas);
      if (opts.visionOcr) {
        onStatus?.(`AI 识图（大模型视觉）第 ${p}/${n} 页…`);
        const txt = await opts.visionOcr(canvasToDataUrl(pre));
        const vlines = visionLines(txt);
        cleanLines(vlines);
        out.push({ index: p, lines: vlines, text: vlines.map(l => l.text).join('\n'),
                   canvas: pre, width: pre.width, height: pre.height, source: 'vision' });
        continue;
      }
      let lines = await recognizeCanvas(pre, langs, onStatus);
      let source = 'tesseract';
      if (englishBoost) {
        const engLines = await recognizeCanvas(pre, 'eng', onStatus);
        lines = mergeEnglishLines(lines, engLines);
        source = 'tesseract+boost';
      }
      cleanLines(lines);
      out.push({ index: p, lines, text: lines.map(l => l.text).join('\n'),
                 canvas: pre, width: pre.width, height: pre.height, source });
    }
    return out;
  }

  /* 图片（含手机拍照） */
  const { canvas } = await fileToCanvas(file);
  onStatus?.('预处理图像…');
  const pre = preprocessCanvas(canvas);
  if (opts.visionOcr) {
    onStatus?.('AI 识图（大模型视觉）…');
    const txt = await opts.visionOcr(canvasToDataUrl(pre));
    const vlines = visionLines(txt);
    cleanLines(vlines);
    out.push({ index: 1, lines: vlines, text: vlines.map(l => l.text).join('\n'),
               canvas: pre, width: pre.width, height: pre.height, source: 'vision' });
    return out;
  }
  onStatus?.('OCR 识别中…');
  let lines = await recognizeCanvas(pre, langs, onStatus);
  let source = 'tesseract';
  if (englishBoost) {
    onStatus?.('英文空格增强（第二遍 eng 识别）…');
    const engLines = await recognizeCanvas(pre, 'eng', onStatus);
    lines = mergeEnglishLines(lines, engLines);
    source = 'tesseract+boost';
  }
  cleanLines(lines);
  out.push({ index: 1, lines, text: lines.map(l => l.text).join('\n'),
             canvas: pre, width: pre.width, height: pre.height, source });
  return out;
}

async function renderPdfPage(page, viewport) {
  const c = document.createElement('canvas');
  c.width = Math.round(viewport.width);
  c.height = Math.round(viewport.height);
  await page.render({ canvasContext: c.getContext('2d'), viewport }).promise;
  return c;
}

/* 按 bbox 裁原题截图，导出 dataURL（对应 Python 版的 _crop） */
export function cropBBox(canvas, bbox, maxW = 900) {
  if (!bbox || !canvas) return '';
  const [x0, y0, x1, y1] = bbox;
  const w = Math.max(1, Math.min(x1, canvas.width) - Math.max(0, x0));
  const h = Math.max(1, Math.min(y1, canvas.height) - Math.max(0, y0));
  const sx = Math.max(0, x0), sy = Math.max(0, y0);
  const scale = Math.min(1, maxW / w);
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale); c.height = Math.round(h * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(canvas, sx, sy, w, h, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82);
}

/* 预热：提前把 worker 和语言包拉下来，避免用户点「开始」才等下载 */
export async function warmUp(langs = 'chi_sim+eng', onStatus) {
  await getWorker(langs, onStatus);
  return true;
}
