'use strict';

/**
 * Express 应用装配。
 *
 * 分层：
 *   app.js        —— 中间件、静态资源、路由挂载、错误处理
 *   routes/*.js   —— 按业务域拆分的路由
 *   db/repos/*.js —— 数据访问
 *   lib/*.js      —— 无状态工具
 */

const express = require('express');
const path = require('node:path');
const { createAuth } = require('./lib/auth');
const { createFilter } = require('./lib/moderation');
const { rateLimit } = require('./lib/rate-limit');
const { publicSettings } = require('./lib/settings');

const createAuthRoutes = require('./routes/auth');
const createDiscoverRoutes = require('./routes/discover');
const createNovelRoutes = require('./routes/novels');
const createReadingRoutes = require('./routes/reading');
const createInteractRoutes = require('./routes/interact');
const createStudioRoutes = require('./routes/studio');
const createAdminRoutes = require('./routes/admin');
const createSourceRoutes = require('./routes/sources');
const { createRegistry } = require('./lib/sources');

/**
 * 解析 EXTERNAL_SOURCES 里的自配置书源。
 * 只接受数组，单条配置无效时由 createRegistry 各自跳过。
 */
function parseCustomSources(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      console.error('[sources] EXTERNAL_SOURCES 必须是 JSON 数组，已忽略');
      return [];
    }
    return parsed;
  } catch (error) {
    console.error('[sources] EXTERNAL_SOURCES 解析失败，已忽略：', error.message);
    return [];
  }
}

/**
 * SPA 页面路由：命中这些路径时直接返回 index.html，由前端路由接管。
 * 注意通配符用 Express 4（path-to-regexp 0.x）的 `/*` 写法，
 * 而不是 Express 5 的 `/*splat`——后者在 4.x 上会被当成字面量后缀。
 */
const PAGE_ROUTES = [
  '/', '/library', '/search', '/rank', '/shelf', '/login', '/register',
  '/studio', '/studio/*', '/admin', '/admin/*',
  '/novel/*', '/read/*', '/author/*', '/me', '/notifications', '/about', '/offline',
  '/sources', '/sources/*'
];

function createApp({ db, rootDir = __dirname, env = process.env } = {}) {
  if (!db) throw new TypeError('database is required');

  const app = express();
  const publicDir = path.join(rootDir, 'public');
  const coversDir = path.join(rootDir, 'data', 'covers');

  const auth = createAuth(db, { secure: env.COOKIE_SECURE === 'true' });

  /**
   * 敏感词过滤器是有状态的自动机，构建有成本，
   * 因此缓存实例，后台增删词条时调用 rebuild 重建。
   */
  const moderation = {
    filter: createFilter(db.listSensitiveWords()),
    rebuild() {
      this.filter = createFilter(db.listSensitiveWords());
      return this.filter;
    }
  };

  if (env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.set('etag', 'strong');

  /**
   * 外部书源注册表：内置公版源 + 部署方自配置源。
   * 自配置规则来自环境变量里的一段 JSON，解析失败只记日志不影响启动——
   * 书源是可选功能，不该因为一处配置写错就让整站起不来。
   */
  const sources = createRegistry({ custom: parseCustomSources(env.EXTERNAL_SOURCES) });

  /* ---------- 安全响应头 ---------- */
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
    // 正文由服务端渲染为受控 HTML 子集，无需 unsafe-inline 脚本；
    // 样式内联仅用于阅读器的字号/行距变量，故保留 style 的 unsafe-inline。
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'"
    ].join('; '));
    if (env.COOKIE_SECURE === 'true') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  /* ---------- Host 头校验：阻断 Host 注入导致的缓存投毒 ---------- */
  app.use((req, res, next) => {
    const host = req.get('host');
    if (!host || host.length > 300 || /[\s,\\/?#@]/.test(host)) {
      return res.status(400).json({ error: '非法的 Host 请求头' });
    }
    return next();
  });

  app.use(express.json({ limit: '256kb' }));
  app.use(express.urlencoded({ extended: false, limit: '256kb' }));

  /* ---------- 限流 ---------- */
  const limiters = {
    login: rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: '登录尝试过于频繁，请稍后再试' }),
    register: rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: '注册过于频繁，请稍后再试' }),
    write: rateLimit({ windowMs: 60 * 1000, max: 30, message: '操作过于频繁，请稍后再试' }),
    comment: rateLimit({ windowMs: 60 * 1000, max: 8, message: '评论发送过快，请稍后再试' }),
    search: rateLimit({ windowMs: 60 * 1000, max: 60, message: '搜索过于频繁，请稍后再试' }),
    read: rateLimit({ windowMs: 60 * 1000, max: 300, message: '请求过于频繁，请稍后再试' })
  };

  const ctx = { db, auth, moderation, limiters, coversDir, rootDir, env, sources };

  /* ---------- 静态资源 ---------- */
  app.use('/covers', express.static(coversDir, {
    maxAge: '30d',
    immutable: true,
    fallthrough: true,
    setHeaders(res) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'");
    }
  }));
  /**
   * 前端资源没有内容指纹（ESM 之间用相对路径互相 import，无法给每个依赖加版本号），
   * 因此这里用 no-cache + ETag：浏览器每次带 If-None-Match 回来，命中就是 304，
   * 升级镜像后立即拿到新代码，不会出现旧 JS 配新 API 的半升级状态。
   */
  app.use('/static', express.static(path.join(publicDir, 'static'), {
    etag: true,
    lastModified: true,
    setHeaders(res) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }));
  app.use('/icons', express.static(path.join(publicDir, 'icons'), {
    maxAge: '30d',
    fallthrough: true
  }));

  /* ---------- PWA ---------- */
  app.get('/manifest.webmanifest', (req, res) => {
    res.type('application/manifest+json').set('Cache-Control', 'no-cache')
      .sendFile(path.join(publicDir, 'manifest.webmanifest'));
  });
  /**
   * Service Worker 必须从根路径提供，否则它的作用域会被限制在子目录下。
   * 同时禁止缓存脚本本身：浏览器靠重新拉取这个文件来发现新版本。
   */
  app.get('/sw.js', (req, res) => {
    res.type('text/javascript').set({
      'Cache-Control': 'no-store',
      'Service-Worker-Allowed': '/'
    }).sendFile(path.join(publicDir, 'sw.js'));
  });

  /* ---------- 健康检查 ---------- */
  app.get('/health', (req, res) => {
    try {
      db.db.prepare('SELECT 1').get();
      res.set('Cache-Control', 'no-store').json({ status: 'ok', time: new Date().toISOString() });
    } catch (error) {
      res.status(503).json({ status: 'error', error: 'database unavailable' });
    }
  });

  /* ---------- 站点级配置（前端启动时拉取一次） ---------- */
  app.get('/api/site', auth.optional, (req, res) => {
    const settings = db.getSettings();
    res.set('Cache-Control', 'no-store').json({
      site: publicSettings(settings, {
        categories: db.categories.list().map((row) => ({
          id: row.id, name: row.name, slug: row.slug, novelCount: Number(row.novel_count || 0)
        }))
      }),
      user: req.auth ? {
        id: req.auth.user.id,
        username: req.auth.user.username,
        displayName: req.auth.user.displayName,
        role: req.auth.user.role,
        mustChangePassword: req.auth.user.mustChangePassword,
        unreadCount: db.notifications.countUnread(req.auth.user.id)
      } : null
    });
  });

  /* ---------- API 路由 ---------- */
  app.use('/api/auth', createAuthRoutes(ctx));
  app.use('/api', createDiscoverRoutes(ctx));
  app.use('/api/novels', createNovelRoutes(ctx));
  app.use('/api', createReadingRoutes(ctx));
  app.use('/api', createInteractRoutes(ctx));
  app.use('/api/studio', createStudioRoutes(ctx));
  app.use('/api/admin', createAdminRoutes(ctx));
  app.use('/api', createSourceRoutes(ctx));

  app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

  /* ---------- 前端页面：单页应用，所有已知路径回落到 index.html ---------- */
  app.use(express.static(publicDir, { index: false, etag: true, setHeaders(res) { res.setHeader('Cache-Control', 'no-cache'); } }));
  for (const route of PAGE_ROUTES) {
    app.get(route, (req, res) => {
      res.set('Cache-Control', 'no-store').sendFile(path.join(publicDir, 'index.html'));
    });
  }
  app.use((req, res) => {
    res.status(404).set('Cache-Control', 'no-store').sendFile(path.join(publicDir, 'index.html'));
  });

  /* ---------- 统一错误处理 ---------- */
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = Number.isSafeInteger(error?.status) && error.status >= 400 && error.status < 600
      ? error.status
      : 500;
    if (status >= 500) console.error('[error]', req.method, req.originalUrl, error);
    const message = status >= 500 ? '服务器内部错误' : (error.message || '请求处理失败');
    return res.status(status).json({ error: message, code: error?.code });
  });

  app.locals.moderation = moderation;
  return app;
}

module.exports = { createApp };
