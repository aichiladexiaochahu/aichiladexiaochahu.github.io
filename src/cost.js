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

/* 找这个模型对应的自定义单价：按 主模型 / 校验模型 / 三号模型 三个角色分别匹配 */
function customPrices(model, cfg) {
  if (!cfg) return null;
  const m = String(model || '').trim().toLowerCase();
  const eq = v => v && String(v).trim().toLowerCase() === m;
  const pick = (pin, pout) => {
    const ci = Number(pin), co = Number(pout);
    const hasIn = pin !== '' && pin !== undefined && isFinite(ci) && ci >= 0;
    const hasOut = pout !== '' && pout !== undefined && isFinite(co) && co >= 0;
    /* 只填了一边时，另一边沿用内置参考价（没有参考价则按 0） */
    return (hasIn || hasOut) ? { in: hasIn ? ci : undefined, out: hasOut ? co : undefined } : null;
  };
  /* 先找出这个模型在配置里担任哪些角色（三号 / 校验 / 主模型，可能同一模型兼两职） */
  const roles = [];
  if (cfg.thirdModel && eq(cfg.thirdModel)) roles.push(['thirdPriceIn', 'thirdPriceOut']);
  if (cfg.verifyModel && eq(cfg.verifyModel)) roles.push(['verifyPriceIn', 'verifyPriceOut']);
  if (cfg.model && eq(cfg.model)) roles.push(['priceIn', 'priceOut']);
  if (roles.length) {
    for (const [a, b] of roles) {
      const c = pick(cfg[a], cfg[b]);
      if (c) return c;
    }
    /* 命中了角色但该角色单价留空 → 用内置参考价，绝不套用别的模型单价 */
    return null;
  }
  /* 没按角色匹配上（例如识图用了别的模型）：退回主模型单价 */
  return pick(cfg.priceIn, cfg.priceOut);
}

export function priceOf(model, cfg) {
  const m = String(model || '');
  const preset = PRICE_TABLE.find(p => p.re.test(m)) || FALLBACK;
  const c = customPrices(model, cfg);
  if (!c) return preset;
  const cin = c.in !== undefined ? c.in : preset.in;
  const cout = c.out !== undefined ? c.out : preset.out;
  return { ...preset, in: cin, out: cout, cached: preset.unknown ? cin * 0.2 : (preset.cached !== undefined ? Math.min(preset.cached, cin) : cin * 0.2), unknown: false };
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