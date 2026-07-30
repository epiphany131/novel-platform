'use strict';

/**
 * PWA 相关的服务端契约：manifest、Service Worker、图标与离线页。
 * 前端行为（缓存策略、安装提示）在浏览器中人工验收，这里只锁住
 * 一旦回归就会让「安装到手机」直接失效的服务端约定。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTestContext, assertStatus } = require('./helpers');

test('manifest 以 application/manifest+json 提供且字段完整', async (t) => {
  const ctx = await createTestContext(t);
  const response = await ctx.client.request('/manifest.webmanifest');
  assertStatus(response, 200);
  assert.match(response.headers.get('content-type') || '', /application\/manifest\+json/);
  // 不允许长期缓存：改了 manifest 要能马上生效。
  assert.match(response.headers.get('cache-control') || '', /no-cache/);

  const manifest = JSON.parse(response.text);
  assert.equal(manifest.start_url, '/?source=pwa');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.name && manifest.short_name, '安装后的名称不能为空');
  assert.ok(/^#[0-9a-f]{6}$/i.test(manifest.theme_color));
  assert.ok(/^#[0-9a-f]{6}$/i.test(manifest.background_color));

  // Android 要求至少一张 192 与一张 512，且必须有 maskable 图标才不会被套白底。
  const sizes = manifest.icons.map((icon) => icon.sizes);
  assert.ok(sizes.includes('192x192'), '缺少 192×192 图标');
  assert.ok(sizes.includes('512x512'), '缺少 512×512 图标');
  assert.ok(manifest.icons.some((icon) => icon.purpose === 'maskable'), '缺少 maskable 图标');
});

test('manifest 声明的每个图标都真实可访问且是 PNG', async (t) => {
  const ctx = await createTestContext(t);
  const manifest = JSON.parse((await ctx.client.request('/manifest.webmanifest')).text);
  const urls = new Set(manifest.icons.map((icon) => icon.src));
  for (const shortcut of manifest.shortcuts || []) {
    for (const icon of shortcut.icons || []) urls.add(icon.src);
  }
  assert.ok(urls.size >= 4);

  for (const url of urls) {
    const response = await ctx.client.request(url);
    assert.equal(response.status, 200, `${url} 不可访问`);
    assert.match(response.headers.get('content-type') || '', /image\/png/, `${url} 不是 PNG`);
  }
});

test('Service Worker 从根路径提供且禁止缓存脚本本身', async (t) => {
  const ctx = await createTestContext(t);
  const response = await ctx.client.request('/sw.js');
  assertStatus(response, 200);
  assert.match(response.headers.get('content-type') || '', /javascript/);
  // 浏览器靠重新拉取这个文件发现新版本，缓存它会让升级卡住。
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  // 作用域必须是站点根，否则 /read/... 这类页面不会被接管。
  assert.equal(response.headers.get('service-worker-allowed'), '/');
});

test('Service Worker 不缓存任何与登录态相关的接口', async (t) => {
  const ctx = await createTestContext(t);
  const source = (await ctx.client.request('/sw.js')).text;

  // 可离线复用的只有章节正文与目录。
  assert.match(source, /\/api\/read\//);
  assert.match(source, /\/api\/novels\//);

  // 这些接口的响应因人而异，缓存会造成账号间数据串味。
  for (const path of ['/api/shelf', '/api/notifications', '/api/auth/me', '/api/studio', '/api/admin', '/api/progress']) {
    assert.ok(!source.includes(`'${path}`), `sw.js 不应涉及 ${path}`);
  }
  // 非 GET 请求必须直接放行。
  assert.match(source, /request\.method !== 'GET'/);
});

test('前端代码走 network-first，避免升级后新旧代码混用', async (t) => {
  const ctx = await createTestContext(t);
  const source = (await ctx.client.request('/sw.js')).text;

  // /static 下的 ESM 没有内容指纹；若先给缓存，就会出现新 HTML 配旧 JS。
  assert.match(source, /function isCodeAsset/);
  assert.match(source, /isCodeAsset\(url\)[\s\S]{0,80}networkFirst\(request, SHELL_CACHE\)/);

  // pwa.js 属于外壳依赖，漏掉它会导致离线时首屏脚本 import 失败。
  assert.match(source, /'\/static\/js\/pwa\.js'/);
});

test('app.js 静态 import 的每个模块都在 SHELL_ASSETS 里', async (t) => {
  const ctx = await createTestContext(t);
  const sw = (await ctx.client.request('/sw.js')).text;
  const entry = (await ctx.client.request('/static/js/app.js')).text;

  // 首屏入口是同步 import 的模块图；少缓存一个，离线时整个 SPA 就起不来。
  const imports = [...entry.matchAll(/^import[^'"]*['"](\.[^'"]+)['"];?$/gm)].map((m) => m[1]);
  assert.ok(imports.length >= 5, `没解析到 app.js 的 import，实际 ${imports.length} 条`);
  for (const specifier of imports) {
    const resolved = new URL(specifier, 'http://x/static/js/app.js').pathname;
    assert.ok(sw.includes(`'${resolved}'`), `SHELL_ASSETS 缺少 ${resolved}`);
    // 顺带确认文件真的存在，避免把拼错的路径写进缓存清单。
    assertStatus(await ctx.client.request(resolved), 200);
  }
});

test('离线兜底页可直接访问并回落到 SPA 外壳', async (t) => {
  const ctx = await createTestContext(t);
  const response = await ctx.client.request('/offline');
  assertStatus(response, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  assert.match(response.text, /manifest\.webmanifest/);
});

test('index.html 带齐可安装所需的 meta 与 manifest 链接', async (t) => {
  const ctx = await createTestContext(t);
  const html = (await ctx.client.request('/')).text;
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /name="theme-color"/);
  assert.match(html, /viewport-fit=cover/, '没有它 safe-area-inset 不生效');
  // iOS 至今不读 manifest 的 display，缺这几个标签就无法全屏启动。
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="apple-mobile-web-app-title"/);
  assert.match(html, /rel="apple-touch-icon"/);
});

test('CSP 允许 Service Worker 与 manifest 正常加载', async (t) => {
  const ctx = await createTestContext(t);
  const csp = (await ctx.client.request('/')).headers.get('content-security-policy') || '';
  // worker-src 缺省时回落到 script-src，'self' 已覆盖同源 sw.js。
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /default-src 'self'/);
  assert.ok(!/unsafe-eval/.test(csp));
});
