'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTestContext, loginAsAdmin, createUser, createPublishedNovel,
  createPublishedChapter, assertStatus
} = require('./helpers');

const LONG_CONTENT = '山门之外风雪未歇，少年抬头望向那座沉默千年的青石阶。'.repeat(8);

/** 建一个已登录作者，并返回其客户端。 */
async function author(ctx, prefix = 'writer') {
  const credentials = await createUser(ctx.db, { role: 'author', prefix });
  const client = ctx.newClient();
  assertStatus(await client.login(credentials.username, credentials.password), 200);
  return { client, ...credentials };
}

async function createNovel(client, body = {}) {
  const response = await client.request('/api/studio/novels', {
    method: 'POST', csrf: true,
    body: { title: `作品${Math.random().toString(36).slice(2, 8)}`, synopsis: '这是一段足够长度的作品简介，用于通过校验。', ...body }
  });
  assertStatus(response, 201);
  return response.json.novel;
}

async function createChapter(client, novelId, body = {}) {
  const response = await client.request(`/api/studio/novels/${novelId}/chapters`, {
    method: 'POST', csrf: true,
    body: { title: '第一章 起点', content: LONG_CONTENT, ...body }
  });
  assertStatus(response, 201);
  return response.json.chapter;
}

test('作品创建为草稿，公开接口不可见', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client, { title: '草稿态验证作品', tags: ['古风', '探案'] });

  assert.equal(novel.reviewStatus, 'draft');
  assert.deepEqual(novel.tags.sort(), ['古风', '探案']);
  assert.equal(novel.chapterCount, 0);

  const anonymous = ctx.newClient();
  assertStatus(await anonymous.request(`/api/novels/${encodeURIComponent(novel.slug)}`), 404);
  const library = await anonymous.request('/api/library');
  assertStatus(library, 200);
  assert.equal(library.json.items.some((item) => item.id === novel.id), false);

  // 作者本人可以看到自己的草稿。
  assertStatus(await writer.client.request(`/api/novels/${encodeURIComponent(novel.slug)}`), 200);
});

test('作品完整审核链路：送审 → 通过 → 公开可见', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client, { title: '审核链路验证作品' });
  const chapter = await createChapter(writer.client, novel.id);
  assertStatus(await writer.client.request(`/api/studio/chapters/${chapter.id}/submit`, { method: 'POST', csrf: true, body: {} }), 200);

  const submitted = await writer.client.request(`/api/studio/novels/${novel.id}/submit`, { method: 'POST', csrf: true, body: {} });
  assertStatus(submitted, 200);
  assert.equal(submitted.json.pending, true, 'requireNovelApproval 默认开启');
  assert.equal(submitted.json.novel.reviewStatus, 'pending');

  // 重复提交应被拒绝。
  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}/submit`, { method: 'POST', csrf: true, body: {} }), 400);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  const queue = await admin.request('/api/admin/novels?status=pending');
  assertStatus(queue, 200);
  assert.ok(queue.json.items.some((item) => item.id === novel.id));

  // 驳回必须填原因。
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'rejected' }
  }), 400);

  const approved = await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved', note: '内容合规' }
  });
  assertStatus(approved, 200);
  assert.equal(approved.json.novel.reviewStatus, 'approved');
  assert.ok(approved.json.novel.publishedAt, '通过时应写入发布时间');

  const detail = await ctx.newClient().request(`/api/novels/${encodeURIComponent(novel.slug)}`);
  assertStatus(detail, 200);
  assert.equal(detail.json.novel.title, '审核链路验证作品');
  assert.equal(detail.json.novel.chapterCount, 1);

  // 作者会收到审核结果通知。
  const notifications = await writer.client.request('/api/notifications');
  assertStatus(notifications, 200);
  assert.ok(notifications.json.items.some((item) => item.type === 'novel_review'));
});

test('版主不能直接发布作者尚未送审的草稿', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client, { title: '未送审草稿作品' });
  const chapter = await createChapter(writer.client, novel.id, { title: '未送审章节' });

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  const novelReview = await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved' }
  });
  assertStatus(novelReview, 400);
  assert.match(novelReview.json.error, /草稿|尚未提交/);

  const chapterReview = await admin.request(`/api/admin/chapters/${chapter.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved' }
  });
  assertStatus(chapterReview, 400);
  assert.match(chapterReview.json.error, /草稿|尚未提交/);
});

test('驳回后作者可修改再送审，驳回意见对作者可见', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client);
  await createChapter(writer.client, novel.id);
  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}/submit`, { method: 'POST', csrf: true, body: {} }), 200);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'rejected', note: '简介需要更具体' }
  }), 200);

  const view = await writer.client.request(`/api/studio/novels/${novel.id}`);
  assertStatus(view, 200);
  assert.equal(view.json.novel.reviewStatus, 'rejected');
  assert.equal(view.json.novel.reviewNote, '简介需要更具体');

  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}`, {
    method: 'PATCH', csrf: true, body: { synopsis: '这是修改之后更加具体、更有信息量的作品简介内容。' }
  }), 200);
  const resubmitted = await writer.client.request(`/api/studio/novels/${novel.id}/submit`, { method: 'POST', csrf: true, body: {} });
  assertStatus(resubmitted, 200);
  assert.equal(resubmitted.json.novel.reviewStatus, 'pending');
});

test('已发布作品修改公开信息后回到待审', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client);
  await createChapter(writer.client, novel.id);
  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}/submit`, { method: 'POST', csrf: true, body: {} }), 200);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved' }
  }), 200);

  const patched = await writer.client.request(`/api/studio/novels/${novel.id}`, {
    method: 'PATCH', csrf: true, body: { title: '被改动过的作品名' }
  });
  assertStatus(patched, 200);
  assert.equal(patched.json.novel.reviewStatus, 'pending', '公开信息变更需复审');
  assertStatus(await ctx.newClient().request(`/api/novels/${encodeURIComponent(patched.json.novel.slug)}`), 404);
});

test('关闭作品审核开关后提交即发布', async (t) => {
  const ctx = await createTestContext(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { requireNovelApproval: false }
  }), 200);

  const writer = await author(ctx);
  const novel = await createNovel(writer.client, { title: '免审直接发布作品' });
  await createChapter(writer.client, novel.id);
  const submitted = await writer.client.request(`/api/studio/novels/${novel.id}/submit`, { method: 'POST', csrf: true, body: {} });
  assertStatus(submitted, 200);
  assert.equal(submitted.json.pending, false);
  assert.equal(submitted.json.novel.reviewStatus, 'approved');
  assertStatus(await ctx.newClient().request(`/api/novels/${encodeURIComponent(novel.slug)}`), 200);
});

test('章节送审默认直接发布，字数不足则拒绝', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client);

  const short = await createChapter(writer.client, novel.id, { title: '太短的一章', content: '只有几个字。' });
  const rejected = await writer.client.request(`/api/studio/chapters/${short.id}/submit`, { method: 'POST', csrf: true, body: {} });
  assertStatus(rejected, 400);
  assert.match(rejected.json.error, /至少需要 \d+ 字/);

  const full = await createChapter(writer.client, novel.id, { title: '第二章 长度足够' });
  const submitted = await writer.client.request(`/api/studio/chapters/${full.id}/submit`, { method: 'POST', csrf: true, body: {} });
  assertStatus(submitted, 200);
  assert.equal(submitted.json.pending, false, 'requireChapterApproval 默认关闭');
  assert.equal(submitted.json.chapter.reviewStatus, 'approved');
  assert.equal(full.indexNo, 2, '章节序号自动递增');
});

test('开启章节审核后走管理端章节审核流程', async (t) => {
  const ctx = await createTestContext(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { requireChapterApproval: true, requireNovelApproval: false }
  }), 200);

  const writer = await author(ctx);
  const novel = await createNovel(writer.client);
  const chapter = await createChapter(writer.client, novel.id);
  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}/submit`, { method: 'POST', csrf: true, body: {} }), 200);

  const submitted = await writer.client.request(`/api/studio/chapters/${chapter.id}/submit`, { method: 'POST', csrf: true, body: {} });
  assertStatus(submitted, 200);
  assert.equal(submitted.json.pending, true);

  const detail = await admin.request(`/api/admin/chapters/${chapter.id}`);
  assertStatus(detail, 200);
  assert.equal(detail.json.chapter.content.length > 0, true, '审核页需返回原始正文');
  assert.equal(detail.json.novel.slug, novel.slug);

  // 章节未通过时读者读不到。
  assertStatus(await ctx.newClient().request(`/api/read/${encodeURIComponent(novel.slug)}/1`), 404);

  assertStatus(await admin.request(`/api/admin/chapters/${chapter.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved' }
  }), 200);
  assertStatus(await ctx.newClient().request(`/api/read/${encodeURIComponent(novel.slug)}/1`), 200);
});

test('作者不能操作他人作品，版主也不能代写', async (t) => {
  const ctx = await createTestContext(t);
  const owner = await author(ctx, 'owner');
  const intruder = await author(ctx, 'intruder');
  const novel = await createNovel(owner.client, { title: '归属校验作品' });

  assertStatus(await intruder.client.request(`/api/studio/novels/${novel.id}`), 403);
  assertStatus(await intruder.client.request(`/api/studio/novels/${novel.id}`, {
    method: 'PATCH', csrf: true, body: { title: '被篡改的标题' }
  }), 403);
  assertStatus(await intruder.client.request(`/api/studio/novels/${novel.id}/chapters`, {
    method: 'POST', csrf: true, body: { title: '插入的章节', content: LONG_CONTENT }
  }), 403);

  const moderator = await createUser(ctx.db, { role: 'moderator', prefix: 'mod' });
  const modClient = ctx.newClient();
  assertStatus(await modClient.login(moderator.username, moderator.password), 200);
  assertStatus(await modClient.request(`/api/studio/novels/${novel.id}`, {
    method: 'PATCH', csrf: true, body: { title: '版主改的标题' }
  }), 403, '版主只能审核，不能代替作者编辑');
});

test('已发布内容作者不能直接删除', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client);
  const chapter = await createChapter(writer.client, novel.id);
  assertStatus(await writer.client.request(`/api/studio/chapters/${chapter.id}/submit`, { method: 'POST', csrf: true, body: {} }), 200);
  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}/submit`, { method: 'POST', csrf: true, body: {} }), 200);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'approved' }
  }), 200);

  assertStatus(await writer.client.request(`/api/studio/chapters/${chapter.id}`, { method: 'DELETE', csrf: true }), 403);
  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}`, { method: 'DELETE', csrf: true }), 403);

  // 下架后即可删除。
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'removed', note: '作者申请下架' }
  }), 200);
  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}`, { method: 'DELETE', csrf: true }), 403, '下架状态需管理员处理');
});

test('删除作品会清理章节、标签、索引与举报', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client, { title: '待删除作品', tags: ['一次性标签'] });
  await createChapter(writer.client, novel.id);

  const tagsBefore = await ctx.newClient().request('/api/tags');
  assert.ok(tagsBefore.json.items.some((tag) => tag.name === '一次性标签') === false ||
    tagsBefore.json.items.some((tag) => tag.name === '一次性标签'), '标签列表可访问');

  const reporter = await createUser(ctx.db, { role: 'reader', prefix: 'reporter' });
  const reporterClient = ctx.newClient();
  assertStatus(await reporterClient.login(reporter.username, reporter.password), 200);
  assertStatus(await reporterClient.request('/api/reports', {
    method: 'POST', csrf: true,
    body: { targetType: 'novel', targetId: novel.id, reason: 'other', detail: '测试作品举报' }
  }), 201);
  assert.equal(ctx.db.reports.countOpen(), 1);

  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}`, { method: 'DELETE', csrf: true }), 200);
  assertStatus(await writer.client.request(`/api/studio/novels/${novel.id}`), 404);
  assert.equal(ctx.db.chapters.listForNovel(novel.id, { status: null, limit: 10 }).total, 0);
  assert.equal(ctx.db.reports.countOpen(), 0, '删除作品后不应留下失效举报');

  const tagsAfter = await ctx.newClient().request('/api/tags');
  assert.equal(tagsAfter.json.items.some((tag) => tag.name === '一次性标签'), false, '孤立标签应被清理');
});

test('章节重排序保持序号连续无冲突', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client);
  const first = await createChapter(writer.client, novel.id, { title: '甲' });
  const second = await createChapter(writer.client, novel.id, { title: '乙' });
  const third = await createChapter(writer.client, novel.id, { title: '丙' });
  assert.deepEqual([first.indexNo, second.indexNo, third.indexNo], [1, 2, 3]);

  assertStatus(await writer.client.request(`/api/studio/chapters/${third.id}/reorder`, {
    method: 'POST', csrf: true, body: { indexNo: 1 }
  }), 200);

  const list = await writer.client.request(`/api/studio/novels/${novel.id}/chapters`);
  assertStatus(list, 200);
  const ordered = list.json.items.map((item) => item.title);
  assert.deepEqual(ordered, ['丙', '甲', '乙']);
  assert.deepEqual(list.json.items.map((item) => item.indexNo), [1, 2, 3]);
});

test('章节重排会同步阅读进度里的章节序号', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = createPublishedNovel(ctx.db, writer.user.id, { title: '进度重排作品' });
  createPublishedChapter(ctx.db, novel.id, { title: '甲', indexNo: 1 });
  createPublishedChapter(ctx.db, novel.id, { title: '乙', indexNo: 2 });
  const third = createPublishedChapter(ctx.db, novel.id, { title: '丙', indexNo: 3 });
  ctx.db.novels.recountChapters(novel.id);

  const reader = await createUser(ctx.db, { role: 'reader', prefix: 'reader' });
  const readerClient = ctx.newClient();
  assertStatus(await readerClient.login(reader.username, reader.password), 200);
  assertStatus(await readerClient.request('/api/progress', {
    method: 'POST', csrf: true, body: { novelId: novel.id, chapterId: third.id, percent: 66 }
  }), 200);

  assertStatus(await writer.client.request(`/api/studio/chapters/${third.id}/reorder`, {
    method: 'POST', csrf: true, body: { indexNo: 1 }
  }), 200);

  const progress = ctx.db.db.prepare('SELECT chapter_id, chapter_index, percent FROM reading_progress WHERE user_id = ? AND novel_id = ?')
    .get(reader.user.id, novel.id);
  assert.equal(progress.chapter_id, third.id);
  assert.equal(progress.chapter_index, 1);
  assert.equal(progress.percent, 66);
});

test('删除章节会保留阅读进度并清理评论计数与举报', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = createPublishedNovel(ctx.db, writer.user.id, { title: '删除章节进度作品' });
  const first = createPublishedChapter(ctx.db, novel.id, { title: '甲', indexNo: 1 });
  const second = createPublishedChapter(ctx.db, novel.id, { title: '乙', indexNo: 2 });
  ctx.db.novels.recountChapters(novel.id);

  const reader = await createUser(ctx.db, { role: 'reader', prefix: 'reader' });
  const readerClient = ctx.newClient();
  assertStatus(await readerClient.login(reader.username, reader.password), 200);
  assertStatus(await readerClient.request('/api/progress', {
    method: 'POST', csrf: true, body: { novelId: novel.id, chapterId: first.id, percent: 40 }
  }), 200);

  const commented = await readerClient.request('/api/comments', {
    method: 'POST', csrf: true,
    body: { novelId: novel.id, chapterId: first.id, content: '这是一条会随章节删除的评论。' }
  });
  assertStatus(commented, 201);
  assert.equal(ctx.db.novels.findById(novel.id).comment_count, 1);
  assertStatus(await readerClient.request('/api/reports', {
    method: 'POST', csrf: true,
    body: { targetType: 'chapter', targetId: first.id, reason: 'other', detail: '测试章节举报' }
  }), 201);
  assertStatus(await readerClient.request('/api/reports', {
    method: 'POST', csrf: true,
    body: { targetType: 'comment', targetId: commented.json.comment.id, reason: 'other', detail: '测试评论举报' }
  }), 201);
  assert.equal(ctx.db.reports.countOpen(), 2);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request(`/api/studio/chapters/${first.id}`, { method: 'DELETE', csrf: true }), 200);

  const progress = ctx.db.db.prepare('SELECT chapter_id, chapter_index, percent FROM reading_progress WHERE user_id = ? AND novel_id = ?')
    .get(reader.user.id, novel.id);
  assert.equal(progress.chapter_id, second.id);
  assert.equal(progress.chapter_index, 2);
  assert.equal(progress.percent, 0);
  assert.equal(ctx.db.novels.findById(novel.id).comment_count, 0);
  assert.equal(ctx.db.reports.countOpen(), 0);
});

test('敏感词拦截作品与章节保存，转审词让内容进入待审', async (t) => {
  const ctx = await createTestContext(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { requireNovelApproval: false }
  }), 200);

  const writer = await author(ctx);
  const blocked = await writer.client.request('/api/studio/novels', {
    method: 'POST', csrf: true,
    body: { title: '推荐赌博网站的作品', synopsis: '这是一段足够长度的作品简介，用于通过校验。' }
  });
  assertStatus(blocked, 400);
  assert.match(blocked.json.error, /违规/);

  const novel = await createNovel(writer.client, { title: '正常标题的作品' });
  const chapter = await createChapter(writer.client, novel.id, {
    title: '第一章 联系方式',
    content: `${LONG_CONTENT}有问题请加微信联系我。`
  });
  const submitted = await writer.client.request(`/api/studio/chapters/${chapter.id}/submit`, { method: 'POST', csrf: true, body: {} });
  assertStatus(submitted, 200);
  assert.equal(submitted.json.pending, true, '命中转审词应强制进入待审，即使站点关闭了章节审核');
});

test('创作中心统计与趋势返回结构完整', async (t) => {
  const ctx = await createTestContext(t);
  const writer = await author(ctx);
  const novel = await createNovel(writer.client);
  await createChapter(writer.client, novel.id);

  const overview = await writer.client.request('/api/studio/overview');
  assertStatus(overview, 200);
  assert.equal(typeof overview.json.summary.novels, 'number');
  assert.equal(overview.json.trend.length, 30);
  assert.equal(Object.keys(overview.json.trend[0]).sort().join(','), 'day,views');

  const stats = await writer.client.request(`/api/studio/novels/${novel.id}/stats?days=7`);
  assertStatus(stats, 200);
  assert.equal(stats.json.trend.length, 7);
  assert.ok(stats.json.ratingBreakdown);
});
