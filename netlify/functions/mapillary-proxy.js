/**
 * 云中漫步 · Mapillary 360 全景代理 —— Netlify 版薄壳
 * 路径：/.netlify/functions/mapillary-proxy
 * 实际逻辑在 api/mapillary-proxy-core.js，Vercel 版共用同一份。
 *
 * 注意：Netlify 的 body 必须是字符串，图片字节要转 base64 并标 isBase64Encoded。
 */

const { handleMapillaryProxy } = require('../../api/mapillary-proxy-core');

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
  const result = await handleMapillaryProxy({
    method: event && event.httpMethod,
    query: getQuery(event)
  });

  const isBinary = Buffer.isBuffer(result.body);
  return {
    statusCode: result.statusCode,
    headers: result.headers || {},
    body: isBinary ? result.body.toString('base64') : result.body,
    isBase64Encoded: isBinary
  };
};
