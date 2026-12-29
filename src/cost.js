/* cost.js — 小工具：根据接口返回的 usage token 数估算大模型调用费用（单位：元）
 *
 * 说明：单价是火山方舟官方文档的刊例参考价（元 / 百万 tokens），仅用于估算，
 * 实际扣费以官方账单为准。模型不在表里、且没填自定义单价时，只统计 token 不计钱。
 * 设置抽屉里可填「自定义输入/输出单价」覆盖内置参考价。
 */

/* 参考价（元/百万 tokens）：in 文本输入，out 输出，cached 缓存命中输入，audioIn 音频输入 */
export const PRICE_TABLE = [
  { re: /seed-2[._-]?1[._-]?pro|seed-2\.1-pro/i, name: 'Doubao-Seed-2.1-pro', in: 6, out: 30, cached: 1.2 },
  { re: /seed-2[._-]?2[._-]?turbo|2\.2-turbo/i,   name: 'Doubao-Seed-2.2-turbo', in: 3, out: 15, cached: 0.15, audioIn: 45 },
  { re: /seed-2[._-]?1[._-]?turbo/i,               name: 'Doubao-Seed-2.1-turbo', in: 3, out: 15, cached: 0.15 },
  { re: /seed-2[._-]?0[._-]?pro/i,                 name: 'Doubao-Seed-2.0-pro', in: 1.6, out: 8, cached: 0.64 },
  { re: /seed-2[._-]?0[._-]?lite/i,                name: 'Doubao-Seed-2.0-lite', in: 0.3, out: 1.8, cached: 0.12 },
  { re: /seed-1[._-]?6|doubao-1[._-]?6/i,          name: 'Doubao-Seed-1.6', in: 0.8, out: 8, cached: 0.16 },
  { re: /deepseek/i,                                name: 'DeepSeek', in: 2, out: 3, cached: 0.5 },
  { re: /gpt-4o-mini/i,                             name: 'gpt-4o-mini', in: 1.1, out: 4.4, cached: 0.55 },
  { re: /glm-4-flash/i,                             name: 'GLM-4-Flash', in: 0, out: 0, cached: 0 },
];
const FALLBACK = { name: '未知模型', in: 0, out: 0, cached: 0, unknown: true };

export function priceOf(model, custom) {
  const m = String(model || '');
  const ci = Number(custom?.priceIn), co = Number(custom?.priceOut);
  const hasCustom = custom && custom.priceIn !== '' && custom.priceIn !== undefined && isFinite(ci) && ci >= 0
    && custom.priceOut !== '' && custom.priceOut !== undefined && isFinite(co) && co >= 0;
  const preset = PRICE_TABLE.find(p => p.re.test(m));
  if (hasCustom) return { ...(preset || FALLBACK), in: ci, out: co, cached: preset?.cached ?? ci * 0.2, unknown: false };
  return preset || FALLBACK;
}

/* 全局累计用量：每次解析开始前调用 resetUsage() */
export const USAGE = { calls: 0, prompt: 0, completion: 0, cached: 0, cost: 0, unknownModels: [], byModel: {} };

export function resetUsage() {
  USAGE.calls = 0; USAGE.prompt = 0; USAGE.completion = 0; USAGE.cached = 0; USAGE.cost = 0;
  USAGE.unknownModels = []; USAGE.byModel = {};
}

/* 一次模型调用结束后，把接口返回的 usage 记进累计表 */
export function recordUsage(model, usage, custom) {
  if (!usage) return;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  if (!prompt && !completion) return;
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0) || 0;
  const p = priceOf(model, custom);
  const billableIn = Math.max(0, prompt - cached);
  let cost = (billableIn * p.in + cached * (p.cached ?? p.in * 0.2) + completion * p.out) / 1e6;
  if (p.unknown) {
    if (!USAGE.unknownModels.includes(String(model))) USAGE.unknownModels.push(String(model));
    cost = 0;
  }
  USAGE.calls++;
  USAGE.prompt += prompt;
  USAGE.completion += completion;
  USAGE.cached += cached;
  USAGE.cost += cost;
  const k = String(model || p.name);
  const bm = USAGE.byModel[k] || (USAGE.byModel[k] = { calls: 0, prompt: 0, completion: 0, cost: 0 });
  bm.calls++; bm.prompt += prompt; bm.completion += completion; bm.cost += cost;
}

/* 一行中文摘要，给结果页显示 */
export function usageLine() {
  const u = USAGE;
  if (!u.calls) return '';
  const fmt = n => n >= 10000 ? (n / 10000).toFixed(2) + ' 万' : String(Math.round(n));
  const money = u.cost >= 0.01 ? u.cost.toFixed(3) : u.cost.toFixed(4);
  let s = `本次大模型：调用 ${u.calls} 次，输入 ${fmt(u.prompt)} / 输出 ${fmt(u.completion)} tokens，` +
          `估算费用约 ¥${money}`;
  if (u.unknownModels.length) s += `（${u.unknownModels.join('、')} 未匹配到单价，未计费；可在设置里填自定义单价）`;
  return s + ' · 按官方刊例价估算，以账单为准';
}