/**
 * 330 旅行社 · 景点图片服务 —— Netlify 版薄壳
 * 路径：/.netlify/functions/sight-proxy
 * 实际逻辑在 api/sight-proxy-core.js，Vercel 版共用同一份。
 *
 * ⚠️ 图片转发回来的是二进制（Buffer），Netlify 的返回值只收字符串 ——
 *    所以这里转 base64 并带上 isBase64Encoded，不然浏览器拿到的是乱码。
 */

const { handleSightProxy } = require('../../api/sight-proxy-core');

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
  const result = await handleSightProxy({
    method: event && event.httpMethod,
    query: getQuery(event)
  });
  const isBuffer = Buffer.isBuffer(result.body);
  const headers = Object.assign({}, result.headers || {});
  if (isBuffer) {
    // ⚠️ base64 之后长度变了 —— 原来的 Content-Length 是【原始字节数】,
    //   照抄过去平台会按它截断, base64 字符串被砍一截 → 图片解不出来。
    delete headers['Content-Length'];
  }
  return {
    statusCode: result.statusCode,
    headers: headers,
    body: isBuffer ? result.body.toString('base64') : result.body,
    isBase64Encoded: isBuffer
  };
};
