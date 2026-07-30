'use strict';

/**
 * 会话令牌与 Cookie 序列化。零依赖，仅使用 node:crypto。
 *
 * 令牌本体只发给客户端，服务端仅存 SHA-256 摘要，
 * 数据库泄露时无法直接复用令牌。
 */

const { createHash, randomBytes } = require('node:crypto');

const DEFAULT_COOKIE_NAME = 'novel_session';
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function generateToken(bytes = 32) {
  if (!Number.isSafeInteger(bytes) || bytes < 16) {
    throw new RangeError('token size must be an integer of at least 16 bytes');
  }
  return randomBytes(bytes).toString('base64url');
}

function hashToken(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new TypeError('token must be a non-empty string');
  }
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function parseCookies(header = '') {
  const cookies = Object.create(null);
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    if (!name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function serializeCookie(name, value, options = {}) {
  if (!COOKIE_NAME_RE.test(name)) throw new TypeError('invalid cookie name');
  const parts = [`${name}=${encodeURIComponent(String(value))}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.expires) parts.push(`Expires=${new Date(options.expires).toUTCString()}`);
  parts.push(`Path=${options.path || '/'}`);
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  if (options.secure) parts.push('Secure');
  parts.push(`SameSite=${options.sameSite || 'Lax'}`);
  return parts.join('; ');
}

function readCookie(cookieHeader, name) {
  const value = parseCookies(cookieHeader)[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

module.exports = {
  DEFAULT_COOKIE_NAME,
  generateToken,
  hashToken,
  parseCookies,
  serializeCookie,
  readCookie
};
