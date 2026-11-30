/**
 * 云中漫步 · KartaView 街景代理 —— Netlify 版薄壳
 * 路径：/.netlify/functions/kartaview-proxy
 * 实际逻辑在 api/kartaview-proxy-core.js，Vercel 版共用同一份。
 */

const { handleKartaviewProxy } = require('../../api/kartaview-proxy-core');

function getQuery(event) {
  if (event && event.queryStringParameters && typeof event.queryStringParameters === 'object') {
    return event.queryStringParameters;
  }
  const raw = (event && (event.rawQuery || event.rawUrl)) || '';
  const idx = raw.indexOf('?');
  const out = {};
  if (idx >= 0) {
    for (const [k, v] of new URLSearchParams(raw.slice(idx + 1))) out[k] = v;
  }
  return out;
}

exports.handler = async function handler(event) {
  const result = await handleKartaviewProxy({
    method: event && event.httpMethod,
    query: getQuery(event)
  });
  return {
    statusCode: result.statusCode,
    headers: result.headers || {},
    body: result.body
  };
};
