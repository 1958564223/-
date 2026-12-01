/**
 * 云中漫步 · Mapillary 360 全景代理 —— Vercel 版薄壳
 * 路径：/api/mapillary-proxy
 * 实际逻辑在 api/mapillary-proxy-core.js，Netlify 版共用同一份。
 */

const { handleMapillaryProxy } = require('./mapillary-proxy-core');

function getQuery(req) {
  if (req && req.query && typeof req.query === 'object') return req.query;
  if (req && req.queryStringParameters && typeof req.queryStringParameters === 'object') {
    return req.queryStringParameters;
  }
  const raw = (req && req.url) || '';
  const idx = raw.indexOf('?');
  const out = {};
  if (idx >= 0) {
    for (const [k, v] of new URLSearchParams(raw.slice(idx + 1))) out[k] = v;
  }
  return out;
}

module.exports = async function handler(req, res) {
  const result = await handleMapillaryProxy({
    method: req.method,
    query: getQuery(req)
  });
  res.statusCode = result.statusCode;
  Object.entries(result.headers || {}).forEach(([key, value]) => {
    res.setHeader(key, value);
  });
  res.end(result.body);
};
