/*
 * 墨阅书斋 Service Worker
 *
 * 三条缓存策略，按资源性质分开：
 *  1. 前端代码（/static 下的 CSS / JS）—— network-first，成功即回写缓存。
 *     这些文件没有内容指纹，且导航请求永远走网络；若代码走「先给缓存」，
 *     升级后就会出现新 HTML 配旧 JS 的半升级状态。联网时始终取新版，
 *     断网时才回落到上次缓存，离线仍能打开界面。
 *  2. 图标与 manifest —— stale-while-revalidate。内容极少变动，先给缓存最快。
 *  3. 章节正文与目录（/api/read/ 与 /api/novels/ 下的目录接口）—— network-first 且成功即缓存。
 *     联网时永远是最新内容，断网时回落到上次读过的版本，实现「离线续读」。
 *  4. 封面图（/covers/ 下的文件）—— cache-first，文件名是 UUID，内容不会变。
 *
 * 明确不缓存：其余所有 /api 请求。这些响应依赖登录态（书架、通知、创作与管理数据），
 * 缓存它们会造成账号间数据串味，且 Cookie 变化不体现在 URL 上，无法安全区分。
 * 任何非 GET 请求同样直接放行。
 */

const VERSION = 'v2';
const SHELL_CACHE = `moyue-shell-${VERSION}`;
const CONTENT_CACHE = `moyue-content-${VERSION}`;
const COVER_CACHE = `moyue-cover-${VERSION}`;
const KNOWN_CACHES = new Set([SHELL_CACHE, CONTENT_CACHE, COVER_CACHE]);

/** 章节缓存条数上限，避免长期使用后无限增长。 */
const CONTENT_LIMIT = 120;

const SHELL_ASSETS = [
  '/',
  '/offline',
  '/manifest.webmanifest',
  '/static/css/app.css',
  '/static/css/reader.css',
  '/static/js/app.js',
  '/static/js/api.js',
  '/static/js/pwa.js',
  '/static/js/ui.js',
  '/static/js/views/public.js',
  '/static/js/views/reader.js',
  '/static/js/views/account.js',
  '/static/js/views/studio.js',
  '/static/js/views/admin.js',
  '/static/js/views/sources.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/favicon-32.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // 逐个添加：单个资源 404 不应让整次安装失败。
    await Promise.all(SHELL_ASSETS.map(async (url) => {
      try { await cache.add(new Request(url, { cache: 'reload' })); }
      catch { /* 缺失的资源留给运行时补缓存 */ }
    }));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('moyue-') && !KNOWN_CACHES.has(key)) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  // 前端检测到新版本并得到用户确认后，发这条消息立即接管页面。
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

/** 超出上限时按插入顺序淘汰最旧的条目。 */
async function trimCache(cacheName, limit) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - limit; i += 1) await cache.delete(keys[i]);
}

function isShellAsset(url) {
  return url.pathname.startsWith('/static/') || url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest';
}

/** 前端代码：没有内容指纹，必须优先取网络，否则升级后会新旧代码混用。 */
function isCodeAsset(url) {
  return url.pathname.startsWith('/static/');
}

/** 只有章节正文与目录可以离线复用；其余接口都与登录态相关。 */
function isCacheableContent(url) {
  return url.pathname.startsWith('/api/read/') ||
    (url.pathname.startsWith('/api/novels/') && url.pathname.endsWith('/chapters'));
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const network = fetch(request).then((response) => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  }).catch(() => null);
  if (cached) return cached;
  const fresh = await network;
  if (fresh) return fresh;
  throw new Error('offline and not cached');
}

async function networkFirst(request, cacheName, { limit = 0 } = {}) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response.ok) {
      await cache.put(request, response.clone());
      if (limit) trimCache(cacheName, limit);
    }
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

/** 页面导航：优先网络，断网时用缓存的外壳，让前端路由自己渲染。 */
async function handleNavigation(request) {
  try {
    return await fetch(request);
  } catch {
    const cache = await caches.open(SHELL_CACHE);
    // 任何路径都回落到缓存的外壳，由前端路由决定渲染什么（含 /offline 页）。
    return (await cache.match('/')) || (await cache.match('/offline')) ||
      new Response('离线且无可用缓存', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
    return;
  }
  if (isCodeAsset(url)) {
    event.respondWith(networkFirst(request, SHELL_CACHE));
    return;
  }
  if (isShellAsset(url)) {
    event.respondWith(staleWhileRevalidate(request, SHELL_CACHE));
    return;
  }
  if (url.pathname.startsWith('/covers/')) {
    event.respondWith(cacheFirst(request, COVER_CACHE));
    return;
  }
  if (isCacheableContent(url)) {
    event.respondWith(networkFirst(request, CONTENT_CACHE, { limit: CONTENT_LIMIT }));
  }
  // 其余请求（含所有涉及登录态的 API）不拦截，交给浏览器直连。
});
