'use strict';

/**
 * 外部书源的安全取数层。
 *
 * 这是整个书源功能里唯一发起出站请求的地方，因此所有防护都集中在这里：
 *
 *  1. 域名白名单：只有注册过的书源主机可以被访问。调用方传的 URL 必须落在
 *     该书源声明的 hosts 里，杜绝「把 URL 参数换成内网地址」这类 SSRF。
 *  2. 仅 HTTPS：明文 HTTP 既不安全也没必要。
 *  3. DNS 解析后校验 IP：白名单域名也可能被解析到私有网段（DNS rebinding），
 *     因此解析结果里出现回环、私有、链路本地、保留地址时直接拒绝。
 *  4. 不跟随跳转：redirect: 'manual'。跳转目标要由调用方重新走一遍校验，
 *     否则 302 到 169.254.169.254 就绕过了前面所有检查。
 *  5. 超时与体积上限：避免慢响应和超大响应把进程拖死。
 *  6. 不带任何凭据：credentials 省略，也不转发用户的 Cookie 或 IP。
 */

const dns = require('node:dns').promises;
const net = require('node:net');

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const USER_AGENT = 'MoyueNovelPlatform/1.0 (+self-hosted; public-domain reader)';
const CHARSET_SNIFF_BYTES = 4096;

class SourceFetchError extends Error {
  constructor(message, { code = 'SOURCE_FETCH_FAILED', status = 502 } = {}) {
    super(message);
    this.name = 'SourceFetchError';
    this.code = code;
    this.status = status;
  }
}

/**
 * 判断一个 IP 是否属于不该被服务端主动访问的网段。
 * 覆盖回环、私有、链路本地、CGNAT、保留段与 IPv6 对应区间。
 */
function isBlockedAddress(address) {
  const type = net.isIP(address);
  if (type === 4) {
    const parts = address.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true;                          // 0.0.0.0/8
    if (a === 10) return true;                         // 私有
    if (a === 127) return true;                        // 回环
    if (a === 169 && b === 254) return true;           // 链路本地（含云元数据 169.254.169.254）
    if (a === 172 && b >= 16 && b <= 31) return true;  // 私有
    if (a === 192 && b === 168) return true;           // 私有
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 192 && b === 0) return true;             // 192.0.0.0/24 与 192.0.2.0/24
    if (a >= 224) return true;                         // 多播与保留
    return false;
  }
  if (type === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fe80')) return true;              // 链路本地
    if (/^f[cd]/.test(lower)) return true;                  // 唯一本地地址
    if (lower.startsWith('::ffff:')) {
      // IPv4 映射地址，按 IPv4 规则再判一次。
      return isBlockedAddress(lower.slice('::ffff:'.length));
    }
    return false;
  }
  return true;
}

/** 解析主机名并确认所有解析结果都是公网地址。 */
async function assertPublicHost(hostname) {
  if (net.isIP(hostname)) {
    if (isBlockedAddress(hostname)) {
      throw new SourceFetchError('目标地址不可访问', { code: 'SOURCE_BLOCKED_ADDRESS', status: 400 });
    }
    return;
  }
  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new SourceFetchError('无法解析书源域名', { code: 'SOURCE_DNS_FAILED' });
  }
  if (!records.length) {
    throw new SourceFetchError('无法解析书源域名', { code: 'SOURCE_DNS_FAILED' });
  }
  for (const record of records) {
    if (isBlockedAddress(record.address)) {
      throw new SourceFetchError('书源域名指向内网地址，已拒绝', {
        code: 'SOURCE_BLOCKED_ADDRESS', status: 400
      });
    }
  }
}

/**
 * 校验 URL 是否落在允许的主机集合内。
 * @param {string} rawUrl
 * @param {Set<string>|Array<string>} allowedHosts 精确匹配的主机名（小写）
 */
function parseAllowedUrl(rawUrl, allowedHosts) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SourceFetchError('书源地址格式不正确', { code: 'SOURCE_BAD_URL', status: 400 });
  }
  if (url.protocol !== 'https:') {
    throw new SourceFetchError('书源地址必须是 HTTPS', { code: 'SOURCE_INSECURE', status: 400 });
  }
  if (url.username || url.password) {
    throw new SourceFetchError('书源地址不得包含凭据', { code: 'SOURCE_BAD_URL', status: 400 });
  }
  const hosts = allowedHosts instanceof Set ? allowedHosts : new Set(allowedHosts || []);
  if (!hosts.has(url.hostname.toLowerCase())) {
    throw new SourceFetchError('该地址不在书源白名单内', { code: 'SOURCE_HOST_DENIED', status: 400 });
  }
  return url;
}

/**
 * 受控的出站 GET。
 * @param {string} rawUrl
 * @param {object} options
 * @param {Set<string>|Array<string>} options.allowedHosts 必填，白名单主机
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxBytes]
 * @param {string} [options.accept]
 * @param {string} [options.charset] 强制响应编码，例如 utf-8 / gb18030
 * @returns {Promise<{ url: string, status: number, contentType: string, charset: string, text: string }>}
 */
async function fetchText(rawUrl, options = {}) {
  const {
    allowedHosts,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    accept = 'text/html,application/json;q=0.9,*/*;q=0.5',
    charset: forcedCharset = ''
  } = options;

  if (!allowedHosts) throw new TypeError('allowedHosts is required');

  const url = parseAllowedUrl(rawUrl, allowedHosts);
  await assertPublicHost(url.hostname);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        accept,
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6',
        'user-agent': USER_AGENT
      }
    });
  } catch (error) {
    clearTimeout(timer);
    if (error?.name === 'AbortError') {
      throw new SourceFetchError('书源响应超时', { code: 'SOURCE_TIMEOUT', status: 504 });
    }
    throw new SourceFetchError('无法连接书源', { code: 'SOURCE_UNREACHABLE' });
  }

  try {
    // 跳转不自动跟随：目标地址必须重新过一遍白名单与 IP 校验。
    if (response.status >= 300 && response.status < 400) {
      throw new SourceFetchError('书源返回了跳转，已拒绝', { code: 'SOURCE_REDIRECTED' });
    }
    if (!response.ok) {
      throw new SourceFetchError(`书源返回 ${response.status}`, { code: 'SOURCE_BAD_STATUS' });
    }

    const declared = Number(response.headers.get('content-length') || 0);
    if (declared && declared > maxBytes) {
      throw new SourceFetchError('书源响应过大', { code: 'SOURCE_TOO_LARGE', status: 502 });
    }

    // 即使没有 content-length，也要边读边计数，防止分块传输绕过上限。
    const reader = response.body?.getReader();
    if (!reader) throw new SourceFetchError('书源响应为空', { code: 'SOURCE_EMPTY' });
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SourceFetchError('书源响应过大', { code: 'SOURCE_TOO_LARGE', status: 502 });
      }
      chunks.push(value);
    }

    const contentType = response.headers.get('content-type') || '';
    const bytes = Buffer.concat(chunks);
    const charset = normalizeCharset(forcedCharset || detectCharset(contentType, bytes));
    let text;
    try {
      text = new TextDecoder(charset).decode(bytes);
    } catch {
      throw new SourceFetchError('书源返回了不支持的字符编码', { code: 'SOURCE_BAD_CHARSET' });
    }

    return {
      url: url.href,
      status: response.status,
      contentType,
      charset,
      text
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 从响应头或 HTML meta 标签里识别常见中文站点编码。 */
function detectCharset(contentType, bytes) {
  const header = String(contentType || '').match(/charset\s*=\s*['"]?([^\s;'"]+)/i);
  if (header) return header[1];

  // meta charset 本身基本落在 ASCII 范围，用 latin1 预览前几 KB 足够发现声明。
  const preview = Buffer.from(bytes).subarray(0, CHARSET_SNIFF_BYTES).toString('latin1');
  const meta = preview.match(/<meta\b[^>]*charset\s*=\s*['"]?([^\s;"'>]+)/i) ||
    preview.match(/<meta\b[^>]*content\s*=\s*['"][^'"]*charset\s*=\s*([^\s;"'>]+)/i);
  return meta?.[1] || 'utf-8';
}

function normalizeCharset(charset) {
  const value = String(charset || 'utf-8').trim().toLowerCase().replace(/^['"]|['"]$/g, '');
  if (!value) return 'utf-8';
  if (value === 'utf8') return 'utf-8';
  if (value === 'gb2312' || value === 'gbk') return 'gb18030';
  if (value === 'big5' || value === 'big-5') return 'big5';
  return value;
}

/** 取 JSON，附带解析失败的友好报错。 */
async function fetchJson(rawUrl, options = {}) {
  const result = await fetchText(rawUrl, { accept: 'application/json', ...options });
  try {
    return JSON.parse(result.text);
  } catch {
    throw new SourceFetchError('书源返回了无法解析的数据', { code: 'SOURCE_BAD_JSON' });
  }
}

module.exports = {
  fetchText,
  fetchJson,
  parseAllowedUrl,
  assertPublicHost,
  isBlockedAddress,
  SourceFetchError,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  detectCharset,
  normalizeCharset
};
