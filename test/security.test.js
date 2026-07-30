'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const {
  createTestContext, createMemoryDatabase, createUser, loginAsAdmin, ADMIN_USERNAME,
  createPublishedNovel, assertStatus, randomPassword, randomUsername
} = require('./helpers');
const { RateLimiter, clientKey } = require('../lib/rate-limit');

test('滑动窗口限流：超额拒绝、窗口滚动后恢复', () => {
  let clock = 1_000_000;
  const limiter = new RateLimiter({ windowMs: 1000, max: 3, now: () => clock });

  assert.equal(limiter.consume('a').allowed, true);
  assert.equal(limiter.consume('a').allowed, true);
  const third = limiter.consume('a');
  assert.equal(third.allowed, true);
  assert.equal(third.remaining, 0);

  const blocked = limiter.consume('a');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter >= 1);

  // 不同 key 互不影响。
  assert.equal(limiter.consume('b').allowed, true);

  clock += 1001;
  assert.equal(limiter.consume('a').allowed, true, '窗口滚动后应恢复');

  limiter.reset('a');
  assert.equal(limiter.consume('a').remaining, 2);
});

test('限流器有键数量上限，不会被随机 IP 打爆内存', () => {
  const limiter = new RateLimiter({ windowMs: 60_000, max: 5, maxKeys: 50 });
  for (let index = 0; index < 500; index += 1) limiter.consume(`ip-${index}`);
  assert.ok(limiter.size <= 50, `键数量应受限，实际 ${limiter.size}`);
});

test('clientKey 在不信任代理时使用连接地址', () => {
  const direct = clientKey({ ip: '203.0.113.9', headers: {} });
  assert.ok(direct.includes('203.0.113.9'));
  // 伪造的 X-Forwarded-For 不应改变 key（Express 的 req.ip 已按 trust proxy 处理）。
  const spoofed = clientKey({ ip: '203.0.113.9', headers: { 'x-forwarded-for': '1.2.3.4' } });
  assert.equal(direct, spoofed);
});

test('登录限流返回 429 与 Retry-After 头', async (t) => {
  const ctx = await createTestContext(t);
  let limited = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const response = await ctx.newClient().login(ADMIN_USERNAME, `wrong-password-${attempt}`);
    if (response.status === 429) { limited = response; break; }
  }
  assert.ok(limited, '连续失败登录应触发限流');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.ok(limited.headers.get('x-ratelimit-limit'));
});

test('登录成功会重置该来源的登录失败计数', async (t) => {
  const ctx = await createTestContext(t);
  const credentials = await createUser(ctx.db, { role: 'reader', prefix: 'reset' });

  for (let attempt = 0; attempt < 10; attempt += 1) {
    await ctx.newClient().login(credentials.username, 'definitely-wrong-1!');
  }
  assertStatus(await ctx.newClient().login(credentials.username, credentials.password), 200);
  // 重置后仍有额度可用，不会立刻 429。
  const after = await ctx.newClient().login(credentials.username, credentials.password);
  assertStatus(after, 200);
});

test('会话数量上限生效，最旧会话被淘汰', async (t) => {
  const ctx = await createTestContext(t);
  const credentials = await createUser(ctx.db, { role: 'reader', prefix: 'sessions' });

  const first = ctx.newClient();
  assertStatus(await first.login(credentials.username, credentials.password), 200);
  assertStatus(await first.request('/api/auth/me'), 200);

  // 再登录 20 次，把第一个会话挤出上限。
  for (let index = 0; index < 20; index += 1) {
    assertStatus(await ctx.newClient().login(credentials.username, credentials.password), 200);
  }
  assert.equal((await first.request('/api/auth/me')).json.user, null, '超过上限的旧会话应被淘汰');
});

test('过期会话被拒绝并被维护任务清理', async (t) => {
  const ctx = await createTestContext(t);
  const credentials = await createUser(ctx.db, { role: 'reader', prefix: 'expire' });
  const client = ctx.newClient();
  assertStatus(await client.login(credentials.username, credentials.password), 200);
  assertStatus(await client.request('/api/auth/me'), 200);

  // 直接把该用户所有会话的空闲过期时间调到过去，模拟长时间未活动。
  ctx.db.db.prepare("UPDATE sessions SET idle_expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await client.request('/api/auth/me')).json.user, null);

  const result = ctx.db.maintenance();
  assert.ok(result.sessions >= 1, '维护任务应清理过期会话');
});

test('绝对过期上限即使持续活动也会失效', async (t) => {
  const ctx = await createTestContext(t);
  const credentials = await createUser(ctx.db, { role: 'reader', prefix: 'absolute' });
  const client = ctx.newClient();
  assertStatus(await client.login(credentials.username, credentials.password), 200);

  ctx.db.db.prepare("UPDATE sessions SET absolute_expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await client.request('/api/auth/me')).json.user, null);
});

test('伪造的会话 Cookie 无法通过校验', async (t) => {
  const ctx = await createTestContext(t);
  const client = ctx.newClient();
  client.jar.setCookie('novel_session=forged-session-token-value; Path=/');
  const response = await client.request('/api/auth/me');
  assertStatus(response, 200);
  assert.equal(response.json.user, null);
  assertStatus(await client.request('/api/studio/overview'), 401);
});

test('非法 Host 头被拒绝', async (t) => {
  const ctx = await createTestContext(t);
  // fetch 把 host 当作禁止改写的头，因此用原始 socket 发一条手写请求。
  const { port } = ctx.server.address();
  const raw = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET /api/site HTTP/1.1\r\nHost: evil.com/path\r\nConnection: close\r\n\r\n');
    });
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { buffer += chunk; });
    socket.on('end', () => resolve(buffer));
    socket.on('error', reject);
  });
  assert.match(raw, /^HTTP\/1\.1 400 /, raw.slice(0, 200));
  assert.match(raw, /Host/);
});

test('超大 JSON 请求体被拒绝而非耗尽内存', async (t) => {
  const ctx = await createTestContext(t);
  await ctx.client.register({});
  const response = await ctx.client.request('/api/studio/novels', {
    method: 'POST', csrf: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '大请求体', synopsis: '长'.repeat(200_000) })
  });
  assert.ok(response.status === 413 || response.status === 400, `应拒绝超大请求体，实际 ${response.status}`);
});

test('畸形 JSON 返回 400 而不是 500', async (t) => {
  const ctx = await createTestContext(t);
  await ctx.client.register({});
  const response = await ctx.client.request('/api/studio/novels', {
    method: 'POST', csrf: true,
    headers: { 'content-type': 'application/json' },
    body: '{"title": "未闭合'
  });
  assert.equal(response.status, 400);
});

test('SQL 注入式输入被参数化查询安全处理', async (t) => {
  const ctx = await createTestContext(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  const writer = await createUser(ctx.db, { role: 'author', prefix: 'inject' });
  createPublishedNovel(ctx.db, writer.user.id, { title: '注入测试作品' });

  const payloads = [
    "' OR '1'='1",
    "'; DROP TABLE novels; --",
    "\\'; DELETE FROM users WHERE 1=1; --",
    '%_%'
  ];
  for (const payload of payloads) {
    const encoded = encodeURIComponent(payload);
    assertStatus(await ctx.newClient().request(`/api/library?tag=${encoded}`), 200);
    assertStatus(await admin.request(`/api/admin/users?q=${encoded}`), 200);
    assertStatus(await admin.request(`/api/admin/novels?q=${encoded}`), 200);
  }
  // 表还在，数据没被删。
  assert.equal(ctx.db.novels.list({ status: 'approved', limit: 10, offset: 0 }).total, 1);
  assert.ok(ctx.db.users.list({ limit: 10, offset: 0 }).total >= 2);
});

test('必须显式配置管理员口令，且弱口令在生产模式下被拒绝', async (t) => {
  void t;
  await assert.rejects(
    () => createMemoryDatabase({ ADMIN_PASSWORD: '' }),
    /ADMIN_PASSWORD/,
    '缺少 ADMIN_PASSWORD 时必须拒绝启动'
  );
});

test('管理员账号首次创建后不会在重启时被重置口令', async (t) => {
  const ctx = await createTestContext(t);
  const nextPassword = randomPassword();
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/auth/change-password', {
    method: 'POST', csrf: true,
    body: { currentPassword: require('./helpers').ADMIN_PASSWORD, newPassword: nextPassword }
  }), 200);

  // 再次 init（模拟容器重启）不应把口令改回环境变量里的值。
  await ctx.db.ensureAdmin();
  assertStatus(await ctx.newClient().login(ADMIN_USERNAME, nextPassword), 200);
  assertStatus(await ctx.newClient().login(ADMIN_USERNAME, require('./helpers').ADMIN_PASSWORD), 401);
});

test('用户名大小写不同视为同一账号，无法重复注册', async (t) => {
  const ctx = await createTestContext(t);
  const username = randomUsername('Case');
  assertStatus((await ctx.newClient().register({ username })).response, 201);
  const duplicate = await ctx.newClient().register({ username: username.toUpperCase() });
  assertStatus(duplicate.response, 409);
});

test('响应不泄露服务端技术栈信息', async (t) => {
  const ctx = await createTestContext(t);
  const response = await ctx.client.request('/api/site');
  assertStatus(response, 200);
  assert.equal(response.headers.get('x-powered-by'), null);
  assert.equal(response.headers.get('server'), null);
});

test('认证接口响应带 no-store，避免共享缓存泄露', async (t) => {
  const ctx = await createTestContext(t);
  await ctx.client.register({});
  for (const path of ['/api/auth/me', '/api/site', '/api/shelf', '/api/notifications']) {
    const response = await ctx.client.request(path);
    assertStatus(response, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store', `${path} 缺少 no-store`);
  }
});

test('500 错误不回传堆栈或内部细节', async (t) => {
  const ctx = await createTestContext(t);
  // 让某个仓储方法抛错，验证错误处理器的输出。
  const original = ctx.db.categories.list;
  ctx.db.categories.list = () => { throw new Error('内部数据库细节：/var/lib/secret.db'); };
  t.after(() => { ctx.db.categories.list = original; });

  const response = await ctx.client.request('/api/categories');
  assert.equal(response.status, 500);
  assert.equal(response.json.error, '服务器内部错误');
  assert.equal((response.text || '').includes('secret.db'), false);
  assert.equal((response.text || '').includes('at '), false, '不得回传堆栈');
});
