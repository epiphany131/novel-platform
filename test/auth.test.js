'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTestContext, loginAsAdmin, createUser, randomUsername, randomPassword,
  ADMIN_USERNAME, ADMIN_PASSWORD, assertStatus
} = require('./helpers');

test('注册成功后立即建立会话并下发 CSRF 令牌', async (t) => {
  const ctx = await createTestContext(t);
  const username = randomUsername('reg');
  const password = randomPassword();

  const { response } = await ctx.client.register({ username, password, email: 'a@example.com', displayName: '新作者' });
  assertStatus(response, 201);
  assert.equal(response.json.user.username, username);
  assert.equal(response.json.user.role, 'author', 'autoGrantAuthor 默认开启');
  assert.equal(typeof response.json.csrfToken, 'string');
  assert.ok(response.json.csrfToken.length >= 20);
  assert.equal(response.json.user.password_hash, undefined, '不得回传散列');

  const cookies = response.setCookies.join('\n');
  assert.match(cookies, /HttpOnly/, '会话 Cookie 必须是 HttpOnly');
  assert.match(cookies, /SameSite=Lax/);

  const me = await ctx.client.request('/api/auth/me');
  assertStatus(me, 200);
  assert.equal(me.json.user.username, username);
});

test('注册拒绝弱密码、重名与非法用户名', async (t) => {
  const ctx = await createTestContext(t);
  const taken = randomUsername('dup');
  assertStatus((await ctx.client.register({ username: taken })).response, 201);

  const weak = await ctx.newClient().register({ username: randomUsername(), password: 'password123' });
  assertStatus(weak.response, 400);
  assert.match(weak.response.json.error, /常见|至少/);

  const duplicate = await ctx.newClient().register({ username: taken });
  assertStatus(duplicate.response, 409);
  assert.equal(duplicate.response.json.code, 'USERNAME_TAKEN');

  const invalid = await ctx.newClient().register({ username: '<script>' });
  assertStatus(invalid.response, 400);
});

test('缺少登录 CSRF 令牌的注册与登录被拒绝', async (t) => {
  const ctx = await createTestContext(t);
  const noToken = await ctx.client.request('/api/auth/register', {
    method: 'POST',
    body: { username: randomUsername(), password: randomPassword() }
  });
  assertStatus(noToken, 403);

  await ctx.client.challenge();
  const wrongToken = await ctx.client.request('/api/auth/login', {
    method: 'POST',
    headers: { 'x-login-csrf-token': 'forged.token.value' },
    body: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD }
  });
  assertStatus(wrongToken, 403);
});

test('登录错误不区分用户名是否存在，且失败不建立会话', async (t) => {
  const ctx = await createTestContext(t);

  const unknown = await ctx.newClient().login('definitely_missing_user', 'Whatever-Pass-9!');
  assertStatus(unknown, 401);
  const wrongPassword = await ctx.newClient().login(ADMIN_USERNAME, `${ADMIN_PASSWORD}x`);
  assertStatus(wrongPassword, 401);
  assert.equal(unknown.json.error, wrongPassword.json.error, '错误信息不能泄露用户名是否存在');
  assert.equal(unknown.json.code, 'INVALID_CREDENTIALS');

  const client = ctx.newClient();
  await client.login(ADMIN_USERNAME, 'wrong-Password-1!');
  const me = await client.request('/api/auth/me');
  assert.equal(me.json.user, null);
});

test('内置管理员可登录，凭据来自环境变量', async (t) => {
  const ctx = await createTestContext(t);
  const user = await loginAsAdmin(ctx.client);
  assert.equal(user.role, 'admin');
  const overview = await ctx.client.request('/api/admin/overview');
  assertStatus(overview, 200);
  assert.equal(typeof overview.json.overview.users, 'number');
});

test('写操作必须携带 CSRF 头，双提交不匹配则拒绝', async (t) => {
  const ctx = await createTestContext(t);
  await ctx.client.register({});

  const missing = await ctx.client.request('/api/studio/novels', {
    method: 'POST',
    body: { title: '无令牌作品', synopsis: '这段简介足够长以通过校验。' }
  });
  assertStatus(missing, 403);
  assert.match(missing.json.error, /CSRF|令牌|校验/);

  const forged = await ctx.client.request('/api/studio/novels', {
    method: 'POST',
    csrf: true,
    csrfToken: 'forged-csrf-token-value',
    body: { title: '伪造令牌作品', synopsis: '这段简介足够长以通过校验。' }
  });
  assertStatus(forged, 403);

  const ok = await ctx.client.request('/api/studio/novels', {
    method: 'POST',
    csrf: true,
    body: { title: '正常作品', synopsis: '这段简介足够长以通过校验。' }
  });
  assertStatus(ok, 201);
});

test('登出后会话立即失效，Cookie 被清除', async (t) => {
  const ctx = await createTestContext(t);
  await ctx.client.register({});

  const logout = await ctx.client.request('/api/auth/logout', { method: 'POST', csrf: true, body: {} });
  assertStatus(logout, 200);
  assert.equal(ctx.client.jar.has('novel_session'), false, '登出必须删除会话 Cookie');

  const me = await ctx.client.request('/api/auth/me');
  assert.equal(me.json.user, null);
  const guarded = await ctx.client.request('/api/studio/overview');
  assertStatus(guarded, 401);
});

test('改密使所有其它会话失效（session_version 递增）', async (t) => {
  const ctx = await createTestContext(t);
  const username = randomUsername('pw');
  const password = randomPassword();
  await ctx.client.register({ username, password });

  const other = ctx.newClient();
  assertStatus(await other.login(username, password), 200);
  assertStatus(await other.request('/api/auth/me'), 200);

  const nextPassword = randomPassword();
  const changed = await ctx.client.request('/api/auth/change-password', {
    method: 'POST', csrf: true,
    body: { currentPassword: password, newPassword: nextPassword }
  });
  assertStatus(changed, 200);

  const stale = await other.request('/api/auth/me');
  assert.equal(stale.json.user, null, '旧会话必须被 session_version 失效');
  assertStatus(await ctx.newClient().login(username, nextPassword), 200);
  assertStatus(await ctx.newClient().login(username, password), 401);
});

test('改密拒绝错误的当前密码与过弱的新密码', async (t) => {
  const ctx = await createTestContext(t);
  const username = randomUsername('pw2');
  const password = randomPassword();
  await ctx.client.register({ username, password });

  const wrong = await ctx.client.request('/api/auth/change-password', {
    method: 'POST', csrf: true, body: { currentPassword: 'not-the-password', newPassword: randomPassword() }
  });
  assertStatus(wrong, 400);

  const weak = await ctx.client.request('/api/auth/change-password', {
    method: 'POST', csrf: true, body: { currentPassword: password, newPassword: 'password123' }
  });
  assertStatus(weak, 400);
});

test('logout-others 保留当前会话并踢掉其它设备', async (t) => {
  const ctx = await createTestContext(t);
  const username = randomUsername('multi');
  const password = randomPassword();
  await ctx.client.register({ username, password });

  const other = ctx.newClient();
  assertStatus(await other.login(username, password), 200);

  const result = await ctx.client.request('/api/auth/logout-others', { method: 'POST', csrf: true, body: {} });
  assertStatus(result, 200);
  assertStatus(await ctx.client.request('/api/auth/me'), 200);
  assert.equal((await other.request('/api/auth/me')).json.user, null);
});

test('封禁用户无法登录，已有会话也被拒绝', async (t) => {
  const ctx = await createTestContext(t);
  const username = randomUsername('ban');
  const password = randomPassword();
  const registered = await ctx.client.register({ username, password });
  const userId = registered.user.id;

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  const banned = await admin.request(`/api/admin/users/${userId}/status`, {
    method: 'POST', csrf: true, body: { status: 'banned', reason: '测试封禁' }
  });
  assertStatus(banned, 200);

  const login = await ctx.newClient().login(username, password);
  assertStatus(login, 403);
  assert.equal(login.json.code, 'ACCOUNT_BANNED');
  const stale = await ctx.client.request('/api/studio/overview');
  assert.ok(stale.status === 401 || stale.status === 403, `封禁后旧会话应被拒绝，实际 ${stale.status}`);
});

test('关闭注册后新注册被拒绝，已有账号仍可登录', async (t) => {
  const ctx = await createTestContext(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { allowRegistration: false }
  }), 200);

  const attempt = await ctx.newClient().register({});
  assertStatus(attempt.response, 403);
  assert.equal(attempt.response.json.code, 'REGISTRATION_CLOSED');
  assertStatus(await ctx.newClient().login(ADMIN_USERNAME, ADMIN_PASSWORD), 200);

  const site = await ctx.client.request('/api/site');
  assert.equal(site.json.site.allowRegistration, false);
});

test('关闭 autoGrantAuthor 后新用户只是读者，无法进入创作中心', async (t) => {
  const ctx = await createTestContext(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { autoGrantAuthor: false }
  }), 200);

  const reader = ctx.newClient();
  const registered = await reader.register({});
  assertStatus(registered.response, 201);
  assert.equal(registered.response.json.user.role, 'reader');
  assertStatus(await reader.request('/api/studio/overview'), 403);
});

test('资料更新校验输入并同步搜索索引里的作者名', async (t) => {
  const ctx = await createTestContext(t);
  await ctx.client.register({ displayName: '旧笔名' });

  const created = await ctx.client.request('/api/studio/novels', {
    method: 'POST', csrf: true,
    body: { title: '索引同步验证作品', synopsis: '用于验证作者改名后搜索索引同步。' }
  });
  assertStatus(created, 201);
  const novelId = created.json.novel.id;
  assertStatus(await ctx.client.request(`/api/studio/novels/${novelId}/submit`, { method: 'POST', csrf: true, body: {} }), 200);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request(`/api/admin/novels/${novelId}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved' }
  }), 200);

  const updated = await ctx.client.request('/api/auth/profile', {
    method: 'PATCH', csrf: true, body: { displayName: '新落款人' }
  });
  assertStatus(updated, 200);
  assert.equal(updated.json.user.displayName, '新落款人');

  const search = await ctx.client.request('/api/search?q=新落款人&scope=novel');
  assertStatus(search, 200);
  assert.ok(
    search.json.novels.items.some((item) => item.id === novelId),
    '改名后应能按新昵称搜到作品'
  );

  const tooLong = await ctx.client.request('/api/auth/profile', {
    method: 'PATCH', csrf: true, body: { displayName: '长'.repeat(31) }
  });
  assertStatus(tooLong, 400);
});

test('修改用户名时昵称自动同步，且用户名保持唯一', async (t) => {
  const ctx = await createTestContext(t);
  const oldName = randomUsername('sync');
  await ctx.client.register({ displayName: `${oldName}的昵称` });

  // 占位一个与目标冲突的用户名。
  const taken = randomUsername('sync2');
  const other = ctx.newClient();
  assertStatus((await other.register({ username: taken })).response, 201);

  // 改用户名 → 昵称同步为新用户名（忽略表单里同时提交的旧昵称）。
  const updated = await ctx.client.request('/api/auth/profile', {
    method: 'PATCH', csrf: true,
    body: { username: randomUsername('renamed'), displayName: '想保留的旧昵称' }
  });
  assertStatus(updated, 200);
  assert.equal(updated.json.user.username, updated.json.user.displayName, '昵称必须跟随用户名');

  // 冲突的用户名返回 409，且不产生任何变更。
  const conflict = await ctx.client.request('/api/auth/profile', {
    method: 'PATCH', csrf: true, body: { username: taken }
  });
  assertStatus(conflict, 409);
  assert.equal(conflict.json.code, 'USERNAME_TAKEN');

  const me = await ctx.client.request('/api/auth/me');
  assertStatus(me, 200);
  assert.equal(me.json.user.username, updated.json.user.username, '冲突后用户名不应被改动');

  // 只改昵称（不带 username）仍可独立设置显示名。
  const nickOnly = await ctx.client.request('/api/auth/profile', {
    method: 'PATCH', csrf: true, body: { displayName: '独立昵称' }
  });
  assertStatus(nickOnly, 200);
  assert.equal(nickOnly.json.user.displayName, '独立昵称');
  assert.equal(nickOnly.json.user.username, updated.json.user.username, '改昵称不应影响用户名');

  // 非法用户名格式被拒。
  const invalid = await ctx.client.request('/api/auth/profile', {
    method: 'PATCH', csrf: true, body: { username: '<bad>' }
  });
  assertStatus(invalid, 400);
});

test('未认证访问受保护接口返回 401 而不是 500', async (t) => {
  const ctx = await createTestContext(t);
  for (const path of ['/api/studio/overview', '/api/shelf', '/api/notifications', '/api/admin/overview']) {
    assertStatus(await ctx.client.request(path), 401);
  }
});

test('读者角色无法访问创作中心与管理后台', async (t) => {
  const ctx = await createTestContext(t);
  const credentials = await createUser(ctx.db, { role: 'reader', prefix: 'plain' });
  const client = ctx.newClient();
  assertStatus(await client.login(credentials.username, credentials.password), 200);
  assertStatus(await client.request('/api/studio/overview'), 403);
  assertStatus(await client.request('/api/admin/overview'), 403);
  assertStatus(await client.request('/api/shelf'), 200);
});
