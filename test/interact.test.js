'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTestContext, createUser, loginAsAdmin,
  createPublishedNovel, createPublishedChapter, assertStatus
} = require('./helpers');

async function fixture(t) {
  const ctx = await createTestContext(t);
  const writer = await createUser(ctx.db, { role: 'author', prefix: 'author' });
  const novel = createPublishedNovel(ctx.db, writer.user.id, { title: '评论区验证作品' });
  const chapter = createPublishedChapter(ctx.db, novel.id, { title: '第一章 开端', indexNo: 1 });
  const reader = await createUser(ctx.db, { role: 'reader', prefix: 'reader' });
  const client = ctx.newClient();
  assertStatus(await client.login(reader.username, reader.password), 200);
  return { ctx, writer, novel, chapter, reader, client };
}

async function comment(client, body) {
  return client.request('/api/comments', { method: 'POST', csrf: true, body });
}

test('作品评论发布后立即可见，并通知作者', async (t) => {
  const { ctx, novel, client, writer } = await fixture(t);
  const created = await comment(client, { novelId: novel.id, content: '开篇的氛围写得很好，期待后续。' });
  assertStatus(created, 201);
  assert.equal(created.json.pending, false);
  assert.equal(created.json.comment.status, 'published');
  assert.equal(created.json.comment.flaggedWords, undefined, '普通用户不该看到风控字段');

  const list = await ctx.newClient().request(`/api/comments?novelId=${novel.id}`);
  assertStatus(list, 200);
  assert.equal(list.json.total, 1);
  assert.equal(list.json.items[0].content, '开篇的氛围写得很好，期待后续。');

  // 评论数同步到作品上。
  const detail = await ctx.newClient().request(`/api/novels/${encodeURIComponent(novel.slug)}`);
  assert.equal(detail.json.novel.commentCount, 1);

  const authorClient = ctx.newClient();
  assertStatus(await authorClient.login(writer.username, writer.password), 200);
  const notifications = await authorClient.request('/api/notifications');
  assert.ok(notifications.json.items.some((item) => item.type === 'comment'));
});

test('章节评论区与作品评论区互不混淆', async (t) => {
  const { ctx, novel, chapter, client } = await fixture(t);
  assertStatus(await comment(client, { novelId: novel.id, content: '这是作品总评。' }), 201);
  assertStatus(await comment(client, { novelId: novel.id, chapterId: chapter.id, content: '这是本章章评。' }), 201);

  const novelComments = await ctx.newClient().request(`/api/comments?novelId=${novel.id}`);
  assert.equal(novelComments.json.total, 1);
  assert.equal(novelComments.json.items[0].content, '这是作品总评。');

  const chapterComments = await ctx.newClient().request(`/api/comments?novelId=${novel.id}&chapterId=${chapter.id}`);
  assert.equal(chapterComments.json.total, 1);
  assert.equal(chapterComments.json.items[0].content, '这是本章章评。');
  assert.equal(chapterComments.json.items[0].chapterIndex, 1);
});

test('回复被压平为两层，且必须在同一评论区', async (t) => {
  const { ctx, novel, chapter, client } = await fixture(t);
  const root = await comment(client, { novelId: novel.id, content: '这是顶层评论内容。' });
  assertStatus(root, 201);
  const rootId = root.json.comment.id;

  const second = await createUser(ctx.db, { role: 'reader', prefix: 'reader2' });
  const other = ctx.newClient();
  assertStatus(await other.login(second.username, second.password), 200);

  const reply = await comment(other, { novelId: novel.id, parentId: rootId, content: '这是第一层回复。' });
  assertStatus(reply, 201);
  assert.equal(reply.json.comment.parentId, rootId);

  // 回复的回复仍挂在同一个顶层评论下。
  const nested = await comment(client, { novelId: novel.id, parentId: reply.json.comment.id, content: '这是回复的回复。' });
  assertStatus(nested, 201);
  assert.equal(nested.json.comment.parentId, rootId, '两层以上应被压平');

  const thread = await ctx.newClient().request(`/api/comments?novelId=${novel.id}`);
  assert.equal(thread.json.total, 1, '顶层评论只有一条');
  assert.equal(thread.json.items[0].replies.length, 2);

  // 跨评论区回复被拒绝。
  assertStatus(await comment(client, {
    novelId: novel.id, chapterId: chapter.id, parentId: rootId, content: '跨区回复应失败。'
  }), 400);
});

test('评论校验：空内容、超长、非法 id、未发布作品', async (t) => {
  const { ctx, novel, client, writer } = await fixture(t);
  assertStatus(await comment(client, { novelId: novel.id, content: '   ' }), 400);
  assertStatus(await comment(client, { novelId: novel.id, content: '长'.repeat(1001) }), 400);
  assertStatus(await comment(client, { novelId: 'not-a-uuid', content: '内容合法。' }), 400);
  assertStatus(await comment(client, { novelId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', content: '内容合法。' }), 404);

  const draft = createPublishedNovel(ctx.db, writer.user.id, { reviewStatus: 'draft' });
  assertStatus(await comment(client, { novelId: draft.id, content: '给草稿评论应失败。' }), 404);

  const draftChapter = createPublishedChapter(ctx.db, novel.id, { title: '未发布章', indexNo: 9, reviewStatus: 'draft' });
  assertStatus(await comment(client, { novelId: novel.id, chapterId: draftChapter.id, content: '给未发布章评论。' }), 404);
});

test('敏感词命中：拦截词直接失败，转审词进入待审，打码词被替换', async (t) => {
  const { ctx, novel, client } = await fixture(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/sensitive-words', {
    method: 'POST', csrf: true, body: { word: '测试脏话', action: 'mask', label: '测试' }
  }), 201);

  const blocked = await comment(client, { novelId: novel.id, content: '这里推荐一个赌博网站给大家。' });
  assertStatus(blocked, 400);

  const pending = await comment(client, { novelId: novel.id, content: '有兴趣的加微信细聊。' });
  assertStatus(pending, 201);
  assert.equal(pending.json.pending, true);
  assert.equal(pending.json.comment.status, 'pending');

  const masked = await comment(client, { novelId: novel.id, content: '不要说测试脏话这种词。' });
  assertStatus(masked, 201);
  assert.equal(masked.json.comment.content.includes('测试脏话'), false, '打码词应被替换后入库');
  assert.ok(masked.json.comment.content.includes('●'));

  // 待审评论对其他访客不可见，对作者本人可见。
  const anonymous = await ctx.newClient().request(`/api/comments?novelId=${novel.id}`);
  assert.equal(anonymous.json.items.some((item) => item.status === 'pending'), false);
  const own = await client.request(`/api/comments?novelId=${novel.id}`);
  assert.ok(own.json.items.some((item) => item.status === 'pending'), '作者本人应能看到自己待审的评论');
});

test('开启评论先审后，所有评论进入待审队列', async (t) => {
  const { ctx, novel, client } = await fixture(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { requireCommentApproval: true }
  }), 200);

  const created = await comment(client, { novelId: novel.id, content: '一条完全正常的评论。' });
  assertStatus(created, 201);
  assert.equal(created.json.pending, true);

  const queue = await admin.request('/api/admin/comments?status=pending');
  assertStatus(queue, 200);
  assert.equal(queue.json.total, 1);
  assert.equal(typeof queue.json.items[0].flaggedWords, 'string', '管理端可见风控字段');

  assertStatus(await admin.request(`/api/admin/comments/${created.json.comment.id}/status`, {
    method: 'POST', csrf: true, body: { status: 'published' }
  }), 200);
  const visible = await ctx.newClient().request(`/api/comments?novelId=${novel.id}`);
  assert.equal(visible.json.total, 1);
});

test('关闭评论开关后禁止发表', async (t) => {
  const { ctx, novel, client } = await fixture(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { allowComments: false }
  }), 200);
  assertStatus(await comment(client, { novelId: novel.id, content: '关闭评论后仍尝试发表。' }), 403);
});

test('禁言用户无法发表评论', async (t) => {
  const { ctx, novel, client, reader } = await fixture(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request(`/api/admin/users/${reader.user.id}/status`, {
    method: 'POST', csrf: true, body: { status: 'muted', reason: '灌水' }
  }), 200);
  assertStatus(await comment(client, { novelId: novel.id, content: '被禁言后仍尝试发表。' }), 403);
});

test('评论删除：本人可删，他人不可删，版主可删', async (t) => {
  const { ctx, novel, client } = await fixture(t);
  const mine = await comment(client, { novelId: novel.id, content: '这是我自己的评论内容。' });
  assertStatus(mine, 201);

  const stranger = await createUser(ctx.db, { role: 'reader', prefix: 'stranger' });
  const strangerClient = ctx.newClient();
  assertStatus(await strangerClient.login(stranger.username, stranger.password), 200);
  assertStatus(await strangerClient.request(`/api/comments/${mine.json.comment.id}`, { method: 'DELETE', csrf: true }), 403);

  const moderator = await createUser(ctx.db, { role: 'moderator', prefix: 'mod' });
  const modClient = ctx.newClient();
  assertStatus(await modClient.login(moderator.username, moderator.password), 200);
  assertStatus(await modClient.request(`/api/comments/${mine.json.comment.id}`, { method: 'DELETE', csrf: true }), 200);
  assert.equal((await ctx.newClient().request(`/api/comments?novelId=${novel.id}`)).json.total, 0);
});

test('举报提交、去重与管理端处理', async (t) => {
  const { ctx, novel, client } = await fixture(t);
  const created = await client.request('/api/reports', {
    method: 'POST', csrf: true,
    body: { targetType: 'novel', targetId: novel.id, reason: 'plagiarism', detail: '与某站作品高度重合。' }
  });
  assertStatus(created, 201);

  const duplicate = await client.request('/api/reports', {
    method: 'POST', csrf: true, body: { targetType: 'novel', targetId: novel.id, reason: 'plagiarism' }
  });
  assertStatus(duplicate, 409);
  assert.equal(duplicate.json.code, 'ALREADY_REPORTED');

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  const queue = await admin.request('/api/admin/reports?status=open');
  assertStatus(queue, 200);
  assert.equal(queue.json.total, 1);
  const report = queue.json.items[0];
  assert.equal(report.targetType, 'novel');
  assert.equal(report.target.title, novel.title);
  assert.equal(report.target.link, `/novel/${novel.slug}`);

  assertStatus(await admin.request(`/api/admin/reports/${report.id}/resolve`, {
    method: 'POST', csrf: true, body: { status: 'resolved', note: '已核实并下架' }
  }), 200);
  assert.equal((await admin.request('/api/admin/reports?status=open')).json.total, 0);
  assert.equal((await admin.request('/api/admin/reports?status=resolved')).json.total, 1);
});

test('举报参数校验与不存在的目标', async (t) => {
  const { novel, client } = await fixture(t);
  assertStatus(await client.request('/api/reports', {
    method: 'POST', csrf: true, body: { targetType: 'novel', targetId: novel.id, reason: 'unknown-reason' }
  }), 400);
  assertStatus(await client.request('/api/reports', {
    method: 'POST', csrf: true, body: { targetType: 'planet', targetId: novel.id, reason: 'spam' }
  }), 400);
  assertStatus(await client.request('/api/reports', {
    method: 'POST', csrf: true, body: { targetType: 'novel', targetId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', reason: 'spam' }
  }), 404);
  assertStatus(await client.request('/api/reports', {
    method: 'POST', csrf: true, body: { targetType: 'novel', targetId: novel.id, reason: 'spam', detail: '长'.repeat(501) }
  }), 400);
});

test('评论频率限制在短时间内生效', async (t) => {
  const { novel, client } = await fixture(t);
  let limited = 0;
  for (let index = 0; index < 12; index += 1) {
    const response = await comment(client, { novelId: novel.id, content: `第 ${index} 条测试评论内容。` });
    if (response.status === 429) limited += 1;
  }
  assert.ok(limited > 0, '连续快速评论应触发限流');
});
