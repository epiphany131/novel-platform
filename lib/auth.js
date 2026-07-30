'use strict';

/**
 * 会话鉴权中间件。
 *
 * 设计要点：
 * - 会话令牌只存摘要；Cookie 为 HttpOnly + SameSite=Lax，HTTPS 下加 Secure 并使用 __Host- 前缀。
 * - CSRF 采用双提交：一个可读 Cookie 带明文令牌，服务端存摘要，写操作必须带 X-CSRF-Token 头。
 * - 登录页用 HMAC 签名的一次性 CSRF 令牌，无需先建会话即可防跨站提交。
 * - 会话有空闲过期（12h）与绝对过期（7d）双上限；改密后 session_version 递增，旧会话立即失效。
 */

const crypto = require('node:crypto');
const { generateToken, hashToken, parseCookies, serializeCookie, readCookie } = require('./session');

const IDLE_MS = 12 * 60 * 60 * 1000;
const ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_CSRF_MS = 10 * 60 * 1000;
const LOGIN_CSRF_COOKIE = 'novel_login_csrf';
const CSRF_COOKIE = 'novel_csrf';
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = crypto.createHash('sha256').update(left, 'utf8').digest();
  const b = crypto.createHash('sha256').update(right, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function createAuth(db, options = {}) {
  const secure = options.secure ?? process.env.COOKIE_SECURE === 'true';
  const cookieName = secure ? '__Host-novel_session' : 'novel_session';
  const loginCsrfSecret = options.loginCsrfSecret || crypto.randomBytes(32);
  const now = options.now || Date.now;

  function sessionCookieOptions(maxAge = Math.floor(ABSOLUTE_MS / 1000)) {
    return { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge };
  }

  function readableCookieOptions(maxAge) {
    return { httpOnly: false, secure, sameSite: 'Lax', path: '/', maxAge };
  }

  /** 查会话并顺带刷新空闲过期时间。 */
  function currentSession(req) {
    const raw = readCookie(req.headers.cookie, cookieName);
    if (!raw) return null;
    const hash = hashToken(raw);
    const session = db.sessions.findByHash(hash, new Date(now()).toISOString());
    if (!session) return null;
    // 最多每小时刷新一次空闲过期时间，避免每个已登录读请求都产生 SQLite 写入。
    const refreshThreshold = now() + IDLE_MS - 60 * 60 * 1000;
    if (Date.parse(session.idle_expires_at) < refreshThreshold) {
      db.sessions.touch(hash, new Date(now() + IDLE_MS).toISOString());
    }
    return { raw, hash, session };
  }

  function attach(req) {
    const found = currentSession(req);
    if (!found) return false;
    req.auth = {
      sessionHash: found.hash,
      csrfHash: found.session.csrf_hash,
      user: {
        id: found.session.user_id,
        username: found.session.username,
        displayName: found.session.display_name,
        role: found.session.role,
        status: found.session.status,
        mustChangePassword: Boolean(found.session.must_change_password)
      }
    };
    return true;
  }

  function optional(req, res, next) {
    attach(req);
    next();
  }

  function required(req, res, next) {
    if (!attach(req)) return res.status(401).json({ error: '请先登录', code: 'UNAUTHENTICATED' });
    if (req.auth.user.status === 'banned') {
      return res.status(403).json({ error: '账号已被封禁', code: 'ACCOUNT_BANNED' });
    }
    return next();
  }

  /** 要求指定角色之一。角色层级：reader < author < moderator < admin。 */
  function requireRole(...roles) {
    const allowed = new Set(roles);
    return (req, res, next) => required(req, res, () => {
      if (!allowed.has(req.auth.user.role)) {
        return res.status(403).json({ error: '没有执行该操作的权限', code: 'FORBIDDEN' });
      }
      return next();
    });
  }

  const author = requireRole('author', 'moderator', 'admin');
  const moderator = requireRole('moderator', 'admin');
  const admin = requireRole('admin');

  function issue(user) {
    const token = generateToken();
    const csrfToken = generateToken();
    const timestamp = now();
    db.sessions.create({
      tokenHash: hashToken(token),
      userId: user.id,
      csrfHash: hashToken(csrfToken),
      sessionVersion: user.session_version,
      idleExpiresAt: new Date(timestamp + IDLE_MS).toISOString(),
      absoluteExpiresAt: new Date(timestamp + ABSOLUTE_MS).toISOString()
    });
    return {
      token,
      csrfToken,
      cookies: [
        serializeCookie(cookieName, token, sessionCookieOptions()),
        serializeCookie(CSRF_COOKIE, csrfToken, readableCookieOptions(Math.floor(ABSOLUTE_MS / 1000)))
      ]
    };
  }

  function clearCookies() {
    return [
      serializeCookie(cookieName, '', { ...sessionCookieOptions(0), expires: new Date(0) }),
      serializeCookie(CSRF_COOKIE, '', { ...readableCookieOptions(0), expires: new Date(0) })
    ];
  }

  function issueLoginCsrf() {
    const issuedAt = now();
    const nonce = generateToken(16);
    const payload = `${issuedAt}.${nonce}`;
    const signature = crypto.createHmac('sha256', loginCsrfSecret).update(payload).digest('base64url');
    const token = `${payload}.${signature}`;
    return {
      token,
      cookie: serializeCookie(LOGIN_CSRF_COOKIE, token, readableCookieOptions(Math.floor(LOGIN_CSRF_MS / 1000)))
    };
  }

  function clearLoginCsrfCookie() {
    return serializeCookie(LOGIN_CSRF_COOKIE, '', { ...readableCookieOptions(0), expires: new Date(0) });
  }

  function loginCsrf(req, res, next) {
    const cookieToken = parseCookies(req.headers.cookie)[LOGIN_CSRF_COOKIE];
    const headerToken = req.get('x-login-csrf-token');
    const parts = typeof cookieToken === 'string' ? cookieToken.split('.') : [];
    if (parts.length !== 3) {
      return res.status(403).json({ error: '安全校验失败，请刷新页面后重试', code: 'CSRF_FAILED' });
    }
    const issuedAt = Number(parts[0]);
    const payload = `${parts[0]}.${parts[1]}`;
    const expected = crypto.createHmac('sha256', loginCsrfSecret).update(payload).digest('base64url');
    const age = now() - issuedAt;
    const valid = safeEqual(cookieToken, headerToken || '') &&
      safeEqual(parts[2], expected) &&
      Number.isSafeInteger(issuedAt) && age >= 0 && age <= LOGIN_CSRF_MS;
    if (!valid) {
      return res.status(403).json({ error: '安全校验失败，请刷新页面后重试', code: 'CSRF_FAILED' });
    }
    return next();
  }

  /** 已登录用户的写操作 CSRF 校验。 */
  function csrf(req, res, next) {
    if (!WRITE_METHODS.has(req.method)) return next();
    return required(req, res, () => {
      const token = req.get('x-csrf-token');
      if (!token || !safeEqual(hashToken(token), req.auth.csrfHash)) {
        return res.status(403).json({ error: '安全校验失败，请刷新页面后重试', code: 'CSRF_FAILED' });
      }
      return next();
    });
  }

  function revoke(req) {
    if (req.auth?.sessionHash) db.sessions.delete(req.auth.sessionHash);
  }

  return {
    optional, required, requireRole, author, moderator, admin,
    csrf, loginCsrf, issue, issueLoginCsrf, clearCookies, clearLoginCsrfCookie,
    currentSession, revoke,
    cookieName, csrfCookieName: CSRF_COOKIE, loginCsrfCookieName: LOGIN_CSRF_COOKIE
  };
}

module.exports = { createAuth, safeEqual, IDLE_MS, ABSOLUTE_MS, LOGIN_CSRF_MS };
