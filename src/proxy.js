/* proxy.js — 后端转发代理配置（绕过浏览器 CORS）
 *
 * 浏览器直连大模型厂商会被同源策略拦截（Load failed）。
 * 这里配一个 Tiana 云函数做中间转发：网页把模型 Key 放到
 * X-Api-Key 头、目标厂商放到 X-Upstream 头，Authorization 放函数入口 Token；
 * 函数再把 X-Api-Key 换成上游真正的 Authorization，按 X-Upstream 转给对应厂商。
 * 支持：deepseek（DeepSeek）、ark（火山方舟豆包）。
 */
export const PROXY = {
  base: 'https://ep-1trh1g6yd8qbc97pkfrqwe19sm.ep.tianacloud.com',
  token: 'tia_1zeEbD0r1IhsU2LtbCzzEH57j6xT-jQXl3YEBwROJ0Fc',
};

/* 当设置里的接口地址正好等于代理地址时，走代理模式 */
export function isProxy(cfg) {
  const b = (cfg.baseUrl || '').replace(/\/$/, '');
  /* 代理地址可以带版本路径后缀（如 /api/v3），同样走代理 */
  return !!PROXY.base && (b === PROXY.base || b.startsWith(PROXY.base + '/'));
}

/* 构造请求头。contentType 传空字符串时表示 FormData（浏览器自动补边界） */
export function apiHeaders(cfg, contentType = 'application/json') {
  const h = {};
  if (contentType) h['Content-Type'] = contentType;
  if (isProxy(cfg)) {
    h['Authorization'] = 'Bearer ' + PROXY.token;
    h['X-Upstream'] = cfg.upstream || 'deepseek';
    if (cfg.apiKey) h['X-Api-Key'] = cfg.apiKey;
  } else {
    h['Authorization'] = 'Bearer ' + (cfg.apiKey || '');
  }
  return h;
}
