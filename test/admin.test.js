'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTestContext, createUser, loginAsAdmin, ADMIN_USERNAME,
  createPublishedNovel, createPublishedChapter, assertStatus
} = require('./helpers');

/** 一个已登录管理员、一个已登录版主，以及一本已发布作品。 */
async function fixture(t) {
  const ctx = await createTestContext(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);

  const moderator = await createUser(ctx.db, { role: 'moderator', prefix: 'mod' });
  const modClient = ctx.newClient();
  assertStatus(await modClient.login(moderator.username, moderator.password), 200);

  const writer = await createUser(ctx.db, { role: 'author', prefix: 'author' });
  const novel = createPublishedNovel(ctx.db, writer.user.id, { title: '后台验证作品' });
  createPublishedChapter(ctx.db, novel.id, { title: '第一章', indexNo: 1 });

  return { ctx, admin, modClient, moderator, writer, novel };
}

test('管理概览返回统计、趋势与三类待办队列', async (t) => {
  const { admin } = await fixture(t);
  const overview = await admin.request('/api/admin/overview');
  assertStatus(overview, 200);

  for (const key of ['users', 'authors', 'novels', 'pendingNovels', 'chapters', 'pendingChapters',
    'words', 'comments', 'pendingComments', 'openReports', 'views', 'viewsToday']) {
    assert.equal(typeof overview.json.overview[key], 'number', `概览缺少 ${key}`);
  }
  assert.equal(overview.json.trend.length, 30);
  assert.ok(Array.isArray(overview.json.pendingNovels));
  assert.ok(Array.isArray(overview.json.pendingChapters));
  assert.ok(Array.isArray(overview.json.reports));
  assert.equal(overview.headers.get('cache-control'), 'no-store');
});

test('版主可审核内容但不能管理用户、分类、词库与设置', async (t) => {
  const { modClient, novel } = await fixture(t);

  // 审核类接口允许。
  assertStatus(await modClient.request('/api/admin/overview'), 200);
  assertStatus(await modClient.request('/api/admin/novels?status=approved'), 200);
  assertStatus(await modClient.request('/api/admin/chapters'), 200);
  assertStatus(await modClient.request('/api/admin/comments?status=pending'), 200);
  assertStatus(await modClient.request('/api/admin/reports?status=open'), 200);

  // 管理员专属接口禁止。
  for (const path of ['/api/admin/users', '/api/admin/sensitive-words', '/api/admin/settings', '/api/admin/audit']) {
    assertStatus(await modClient.request(path), 403);
  }
  assertStatus(await modClient.request(`/api/admin/novels/${novel.id}/featured`, {
    method: 'POST', csrf: true, body: { featured: true }
  }), 403, '精选是运营决策，仅管理员可设');
  assertStatus(await modClient.request('/api/admin/categories', {
    method: 'POST', csrf: true, body: { name: '版主想加的分类' }
  }), 403);
  assertStatus(await modClient.request('/api/admin/maintenance', { method: 'POST', csrf: true, body: {} }), 403);
});

test('精选开关只对已发布作品生效并影响首页', async (t) => {
  const { ctx, admin, novel, writer } = await fixture(t);
  const on = await admin.request(`/api/admin/novels/${novel.id}/featured`, {
    method: 'POST', csrf: true, body: { featured: true }
  });
  assertStatus(on, 200);
  assert.equal(on.json.novel.featured, true);

  const home = await ctx.newClient().request('/api/home');
  assert.equal(home.json.featured.some((item) => item.id === novel.id && item.featured), true);

  const off = await admin.request(`/api/admin/novels/${novel.id}/featured`, {
    method: 'POST', csrf: true, body: { featured: false }
  });
  assert.equal(off.json.novel.featured, false);

  const draft = createPublishedNovel(ctx.db, writer.user.id, { reviewStatus: 'draft' });
  assertStatus(await admin.request(`/api/admin/novels/${draft.id}/featured`, {
    method: 'POST', csrf: true, body: { featured: true }
  }), 400);
});

test('作品下架后公开接口不可见，恢复后重新可见', async (t) => {
  const { ctx, admin, novel } = await fixture(t);
  assertStatus(await ctx.newClient().request(`/api/novels/${encodeURIComponent(novel.slug)}`), 200);

  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'removed', note: '涉及违规内容' }
  }), 200);
  assertStatus(await ctx.newClient().request(`/api/novels/${encodeURIComponent(novel.slug)}`), 404);
  assertStatus(await ctx.newClient().request(`/api/read/${encodeURIComponent(novel.slug)}/1`), 404);
  assert.equal((await ctx.newClient().request('/api/library')).json.total, 0);
  assert.equal((await ctx.newClient().request('/api/search?q=后台&scope=novel')).json.novels.total, 0);

  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved', note: '申诉通过' }
  }), 200);
  assertStatus(await ctx.newClient().request(`/api/novels/${encodeURIComponent(novel.slug)}`), 200);
});

test('审核接口校验状态值、备注长度与不存在的对象', async (t) => {
  const { admin, novel } = await fixture(t);
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'whatever' }
  }), 400);
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved', note: '长'.repeat(501) }
  }), 400);
  assertStatus(await admin.request('/api/admin/novels/not-a-uuid/review', {
    method: 'POST', csrf: true, body: { status: 'approved' }
  }), 400);
  assertStatus(await admin.request('/api/admin/novels/3f2504e0-4f89-41d3-9a0c-0305e82c3301/review', {
    method: 'POST', csrf: true, body: { status: 'approved' }
  }), 404);
});

test('用户角色调整生效，且保护最后一个管理员与当前账号', async (t) => {
  const { ctx, admin, writer } = await fixture(t);
  const list = await admin.request(`/api/admin/users?q=${encodeURIComponent(writer.username)}`);
  assertStatus(list, 200);
  assert.equal(list.json.items.length, 1);
  assert.equal(list.json.items[0].username, writer.username);
  assert.equal(typeof list.json.items[0].email, 'string', '管理端可见邮箱');

  const promoted = await admin.request(`/api/admin/users/${writer.user.id}/role`, {
    method: 'POST', csrf: true, body: { role: 'moderator' }
  });
  assertStatus(promoted, 200);
  assert.equal(promoted.json.user.role, 'moderator');

  // 角色变更后该用户的旧会话失效，需重新登录才能拿到新权限。
  const client = ctx.newClient();
  assertStatus(await client.login(writer.username, writer.password), 200);
  assertStatus(await client.request('/api/admin/overview'), 200);

  const self = ctx.db.users.findByUsername(ADMIN_USERNAME);
  assertStatus(await admin.request(`/api/admin/users/${self.id}/role`, {
    method: 'POST', csrf: true, body: { role: 'reader' }
  }), 400, '不能降级当前登录账号');

  assertStatus(await admin.request(`/api/admin/users/${writer.user.id}/role`, {
    method: 'POST', csrf: true, body: { role: 'nobody' }
  }), 400);
});

test('不能降级最后一个管理员', async (t) => {
  const { ctx, admin } = await fixture(t);
  // 造第二个管理员，由他来降级第一个，触发「最后一个管理员」判断链路。
  const second = await createUser(ctx.db, { role: 'admin', prefix: 'admin2' });
  const secondClient = ctx.newClient();
  assertStatus(await secondClient.login(second.username, second.password), 200);

  const first = ctx.db.users.findByUsername(ADMIN_USERNAME);
  assertStatus(await secondClient.request(`/api/admin/users/${first.id}/role`, {
    method: 'POST', csrf: true, body: { role: 'reader' }
  }), 200, '还有两个管理员时可以降级');

  // 现在只剩一个管理员，自己也不能被降级。
  assertStatus(await secondClient.request(`/api/admin/users/${second.user.id}/role`, {
    method: 'POST', csrf: true, body: { role: 'reader' }
  }), 400);
  void admin;
});

test('禁言与封禁需要理由，且不能操作自己', async (t) => {
  const { ctx, admin, writer } = await fixture(t);
  assertStatus(await admin.request(`/api/admin/users/${writer.user.id}/status`, {
    method: 'POST', csrf: true, body: { status: 'muted' }
  }), 400, '禁言必须写原因');

  const muted = await admin.request(`/api/admin/users/${writer.user.id}/status`, {
    method: 'POST', csrf: true, body: { status: 'muted', reason: '多次灌水' }
  });
  assertStatus(muted, 200);
  assert.equal(muted.json.user.status, 'muted');
  assert.equal(muted.json.user.banReason, '多次灌水');

  const restored = await admin.request(`/api/admin/users/${writer.user.id}/status`, {
    method: 'POST', csrf: true, body: { status: 'active' }
  });
  assertStatus(restored, 200);
  assert.equal(restored.json.user.status, 'active');

  const self = ctx.db.users.findByUsername(ADMIN_USERNAME);
  assertStatus(await admin.request(`/api/admin/users/${self.id}/status`, {
    method: 'POST', csrf: true, body: { status: 'banned', reason: '手滑' }
  }), 400);
});

test('用户列表支持角色与状态筛选', async (t) => {
  const { admin, writer } = await fixture(t);
  assertStatus(await admin.request(`/api/admin/users/${writer.user.id}/status`, {
    method: 'POST', csrf: true, body: { status: 'banned', reason: '测试' }
  }), 200);

  const banned = await admin.request('/api/admin/users?status=banned');
  assertStatus(banned, 200);
  assert.equal(banned.json.items.length, 1);
  assert.equal(banned.json.items[0].username, writer.username);

  const admins = await admin.request('/api/admin/users?role=admin');
  assertStatus(admins, 200);
  assert.ok(admins.json.items.every((item) => item.role === 'admin'));
});

test('分类增删改：标识唯一、格式受限、删除后作品变未分类', async (t) => {
  const { ctx, admin, writer } = await fixture(t);
  const created = await admin.request('/api/admin/categories', {
    method: 'POST', csrf: true, body: { name: '轻幻想', slug: 'light-fantasy', description: '轻松向的幻想题材', sortOrder: 99 }
  });
  assertStatus(created, 201);
  assert.equal(created.json.category.slug, 'light-fantasy');

  assertStatus(await admin.request('/api/admin/categories', {
    method: 'POST', csrf: true, body: { name: '重复标识', slug: 'light-fantasy' }
  }), 400);
  assertStatus(await admin.request('/api/admin/categories', {
    method: 'POST', csrf: true, body: { name: '非法标识', slug: 'Bad_Slug' }
  }), 400);
  assertStatus(await admin.request('/api/admin/categories', {
    method: 'POST', csrf: true, body: { name: '短' }
  }), 400);

  const categoryId = created.json.category.id;
  const renamed = await admin.request(`/api/admin/categories/${categoryId}`, {
    method: 'PATCH', csrf: true, body: { name: '轻幻想改名', sortOrder: 1 }
  });
  assertStatus(renamed, 200);
  assert.equal(renamed.json.category.name, '轻幻想改名');
  assert.equal(renamed.json.category.sortOrder, 1);

  const novel = createPublishedNovel(ctx.db, writer.user.id, { title: '归属该分类的作品', categoryId });
  assert.equal(ctx.db.novels.findById(novel.id).category_id, categoryId);

  assertStatus(await admin.request(`/api/admin/categories/${categoryId}`, { method: 'DELETE', csrf: true }), 200);
  assert.equal(ctx.db.novels.findById(novel.id).category_id, null, '删除分类后作品应变为未分类');
  assertStatus(await admin.request(`/api/admin/categories/${categoryId}`, { method: 'DELETE', csrf: true }), 404);
});

test('敏感词增删即时生效于评论审查', async (t) => {
  const { ctx, admin, novel } = await fixture(t);
  const reader = await createUser(ctx.db, { role: 'reader', prefix: 'reader' });
  const client = ctx.newClient();
  assertStatus(await client.login(reader.username, reader.password), 200);

  const before = await client.request('/api/comments', {
    method: 'POST', csrf: true, body: { novelId: novel.id, content: '这段话里有临时违规词出现。' }
  });
  assertStatus(before, 201);
  assert.equal(before.json.pending, false);

  const added = await admin.request('/api/admin/sensitive-words', {
    method: 'POST', csrf: true, body: { word: '临时违规词', action: 'block', label: '测试' }
  });
  assertStatus(added, 201);
  assertStatus(await admin.request('/api/admin/sensitive-words', {
    method: 'POST', csrf: true, body: { word: '临时违规词', action: 'block' }
  }), 400, '重复词条应被拒绝');
  assertStatus(await admin.request('/api/admin/sensitive-words', {
    method: 'POST', csrf: true, body: { word: '临时违规词2', action: 'nonsense' }
  }), 400);

  const blocked = await client.request('/api/comments', {
    method: 'POST', csrf: true, body: { novelId: novel.id, content: '又说了临时违规词这个词。' }
  });
  assertStatus(blocked, 400);

  assertStatus(await admin.request(`/api/admin/sensitive-words/${added.json.word.id}`, { method: 'DELETE', csrf: true }), 200);
  const after = await client.request('/api/comments', {
    method: 'POST', csrf: true, body: { novelId: novel.id, content: '删除词条后临时违规词又可以说了。' }
  });
  assertStatus(after, 201);
  assertStatus(await admin.request(`/api/admin/sensitive-words/${added.json.word.id}`, { method: 'DELETE', csrf: true }), 404);
});

test('默认敏感词只在首次初始化时植入，可被彻底清空', async (t) => {
  const { admin } = await fixture(t);
  const list = await admin.request('/api/admin/sensitive-words');
  assertStatus(list, 200);
  assert.ok(list.json.items.length >= 10, '默认词库应已植入数据库');

  for (const item of list.json.items) {
    assertStatus(await admin.request(`/api/admin/sensitive-words/${item.id}`, { method: 'DELETE', csrf: true }), 200);
  }
  assert.equal((await admin.request('/api/admin/sensitive-words')).json.items.length, 0, '管理员清空后不应自动恢复默认词');
});

test('站点设置读写与公开投影同步', async (t) => {
  const { ctx, admin } = await fixture(t);
  const before = await admin.request('/api/admin/settings');
  assertStatus(before, 200);
  assert.equal(typeof before.json.settings.requireNovelApproval, 'boolean');

  const patched = await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true,
    body: { siteName: '新的站名', tagline: '新的副标题', chapterMinWords: 200, allowRatings: false }
  });
  assertStatus(patched, 200);
  assert.equal(patched.json.settings.siteName, '新的站名');
  assert.equal(patched.json.public.siteName, '新的站名');
  assert.equal(patched.json.public.requireNovelApproval, undefined);

  const site = await ctx.newClient().request('/api/site');
  assert.equal(site.json.site.siteName, '新的站名');
  assert.equal(site.json.site.allowRatings, false);
  assert.equal(site.json.site.chapterMinWords, 200);

  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { unknownKey: 1 }
  }), 400);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { siteName: '' }
  }), 400);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { coverMaxFileSize: 1 }
  }), 400);
});

test('审计日志记录管理操作，可按动作过滤', async (t) => {
  const { admin, novel } = await fixture(t);
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'removed', note: '记录审计' }
  }), 200);

  const log = await admin.request('/api/admin/audit');
  assertStatus(log, 200);
  assert.ok(log.json.total >= 1);
  const entry = log.json.items.find((item) => item.action === 'novel.review.removed');
  assert.ok(entry, '下架操作应写入审计日志');
  assert.equal(entry.targetType, 'novel');
  assert.equal(entry.targetId, novel.id);
  assert.equal(entry.actor, ADMIN_USERNAME);
  assert.equal(entry.detail.note, '记录审计');
  assert.equal(typeof entry.ip, 'string');

  const filtered = await admin.request('/api/admin/audit?action=novel.review.removed');
  assertStatus(filtered, 200);
  assert.ok(filtered.json.items.every((item) => item.action === 'novel.review.removed'));
});

test('登录失败也会留下审计痕迹', async (t) => {
  const { ctx, admin } = await fixture(t);
  await ctx.newClient().login(ADMIN_USERNAME, 'definitely-wrong-password-1!');
  const log = await admin.request('/api/admin/audit?action=user.login_failed');
  assertStatus(log, 200);
  assert.ok(log.json.total >= 1);
});

test('登录成功的审计记录带有操作人而非「（系统）」', async (t) => {
  const { admin } = await fixture(t);
  const log = await admin.request('/api/admin/audit?action=user.login');
  assertStatus(log, 200);
  assert.ok(log.json.total >= 1, '登录应写入审计');
  // 登录时 req.auth 尚未建立，若不显式带上操作人，这里会退化成「（系统）」。
  assert.ok(log.json.items.every((item) => item.actor && item.actor !== '（系统）'), '登录审计必须记录操作人');
  assert.ok(log.json.items.some((item) => item.actor === ADMIN_USERNAME), '管理员登录应出现在审计里');
});

test('手动维护返回清理计数', async (t) => {
  const { admin } = await fixture(t);
  const result = await admin.request('/api/admin/maintenance', { method: 'POST', csrf: true, body: {} });
  assertStatus(result, 200);
  assert.equal(result.json.success, true);
  for (const key of ['sessions', 'notifications', 'audits']) {
    assert.equal(typeof result.json.result[key], 'number');
  }
});

test('后台写操作同样受 CSRF 保护', async (t) => {
  const { admin, novel } = await fixture(t);
  const noCsrf = await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', body: { status: 'approved' }
  });
  assertStatus(noCsrf, 403);
});
