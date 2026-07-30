'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTestContext, createUser, loginAsAdmin,
  createPublishedNovel, createPublishedChapter, assertStatus
} = require('./helpers');

/** 一本已发布、含 3 章的作品，以及一个已登录读者。 */
async function fixture(t, novelOptions = {}) {
  const ctx = await createTestContext(t);
  const writer = await createUser(ctx.db, { role: 'author', prefix: 'author' });
  const novel = createPublishedNovel(ctx.db, writer.user.id, { title: '长街听雨', ...novelOptions });
  const chapters = [
    createPublishedChapter(ctx.db, novel.id, { title: '第一章 雨落', indexNo: 1 }),
    createPublishedChapter(ctx.db, novel.id, { title: '第二章 灯火', indexNo: 2 }),
    createPublishedChapter(ctx.db, novel.id, { title: '第三章 长街', indexNo: 3 })
  ];
  const reader = await createUser(ctx.db, { role: 'reader', prefix: 'reader' });
  const client = ctx.newClient();
  assertStatus(await client.login(reader.username, reader.password), 200);
  return { ctx, writer, novel, chapters, reader, client };
}

test('阅读接口返回渲染后的 HTML、目录与上下章', async (t) => {
  const { ctx, novel } = await fixture(t);
  const response = await ctx.newClient().request(`/api/read/${encodeURIComponent(novel.slug)}/2`);
  assertStatus(response, 200);

  const { chapter } = response.json;
  assert.equal(chapter.indexNo, 2);
  assert.equal(chapter.title, '第二章 灯火');
  assert.ok(chapter.contentHtml.includes('<p>'), '正文应为渲染后的 HTML');
  assert.equal(chapter.contentHtml.includes('<script'), false);
  assert.equal(chapter.content, undefined, '阅读接口不回传原始 Markdown');
  assert.equal(chapter.prev.indexNo, 1);
  assert.equal(chapter.next.indexNo, 3);
  assert.equal(response.json.novel.title, '长街听雨');
  assert.equal(Array.isArray(chapter.toc), true);

  const first = await ctx.newClient().request(`/api/read/${encodeURIComponent(novel.slug)}/1`);
  assert.equal(first.json.chapter.prev, null);
  const last = await ctx.newClient().request(`/api/read/${encodeURIComponent(novel.slug)}/3`);
  assert.equal(last.json.chapter.next, null);
});

test('章节 Markdown 渲染阻断脚本注入', async (t) => {
  const { ctx, novel } = await fixture(t);
  const evil = createPublishedChapter(ctx.db, novel.id, {
    title: '第四章 注入',
    indexNo: 4,
    content: [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(2)>',
      '[点我](javascript:alert(3))',
      '[正常链接](https://example.com)',
      '**加粗**与*斜体*'
    ].join('\n\n')
  });
  void evil;

  const response = await ctx.newClient().request(`/api/read/${encodeURIComponent(novel.slug)}/4`);
  assertStatus(response, 200);
  const html = response.json.chapter.contentHtml;
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('<img'), false);
  // 危险属性只能作为转义后的纯文本出现，不能成为真正的属性。
  assert.equal(/<[a-z]+[^>]*\son[a-z]+=/i.test(html), false);
  assert.equal(/href="javascript:/i.test(html), false);
  assert.ok(html.includes('&lt;script&gt;'), '危险标签应以转义文本呈现');
  assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));
  assert.ok(html.includes('href="https://example.com"'), '安全外链保留');
  assert.ok(html.includes('rel="noopener noreferrer nofollow"'), '外链需带 rel 防护');
  assert.ok(html.includes('<strong>加粗</strong>'));
});

test('未发布内容与不存在的章节返回 404', async (t) => {
  const { ctx, novel } = await fixture(t);
  const draftChapter = createPublishedChapter(ctx.db, novel.id, { title: '未发布章', indexNo: 5, reviewStatus: 'draft' });
  void draftChapter;

  const anonymous = ctx.newClient();
  assertStatus(await anonymous.request(`/api/read/${encodeURIComponent(novel.slug)}/5`), 404);
  assertStatus(await anonymous.request(`/api/read/${encodeURIComponent(novel.slug)}/99`), 404);
  assertStatus(await anonymous.request('/api/read/does-not-exist/1'), 404);
  assertStatus(await anonymous.request(`/api/read/${encodeURIComponent(novel.slug)}/0`), 404);
});

test('浏览量在去重窗口内只计一次', async (t) => {
  const { ctx, novel, chapters } = await fixture(t);
  const client = ctx.newClient();
  await client.request(`/api/read/${encodeURIComponent(novel.slug)}/1`);
  const afterFirst = ctx.db.chapters.findById(chapters[0].id).view_count;
  await client.request(`/api/read/${encodeURIComponent(novel.slug)}/1`);
  const afterSecond = ctx.db.chapters.findById(chapters[0].id).view_count;
  assert.equal(Number(afterFirst), 1);
  assert.equal(Number(afterSecond), 1, '同一访客重复访问不重复计数');
});

test('作者预览自己的未发布章节不增加浏览量', async (t) => {
  const { ctx, writer, novel } = await fixture(t);
  const hidden = createPublishedChapter(ctx.db, novel.id, { title: '作者预览章', indexNo: 6, reviewStatus: 'draft' });
  const authorClient = ctx.newClient();
  assertStatus(await authorClient.login(writer.username, writer.password), 200);

  const response = await authorClient.request(`/api/read/${encodeURIComponent(novel.slug)}/6`);
  assertStatus(response, 200);
  assert.equal(Number(ctx.db.chapters.findById(hidden.id).view_count), 0);
});

test('阅读进度自动记录，刷新同章保留滚动百分比', async (t) => {
  const { novel, chapters, client } = await fixture(t);
  assertStatus(await client.request(`/api/read/${encodeURIComponent(novel.slug)}/2`), 200);

  const saved = await client.request('/api/progress', {
    method: 'POST', csrf: true,
    body: { novelId: novel.id, chapterId: chapters[1].id, percent: 66 }
  });
  assertStatus(saved, 200);
  assert.equal(saved.json.progress.percent, 66);

  // 重新进入同一章不应把百分比清零。
  assertStatus(await client.request(`/api/read/${encodeURIComponent(novel.slug)}/2`), 200);
  const detail = await client.request(`/api/novels/${encodeURIComponent(novel.slug)}`);
  assertStatus(detail, 200);
  assert.equal(detail.json.novel.viewer.progress.percent, 66);
  assert.equal(detail.json.novel.viewer.progress.chapterIndex, 2);

  // 切换章节则重新从 0 开始。
  assertStatus(await client.request(`/api/read/${encodeURIComponent(novel.slug)}/3`), 200);
  const moved = await client.request(`/api/novels/${encodeURIComponent(novel.slug)}`);
  assert.equal(moved.json.novel.viewer.progress.chapterIndex, 3);
  assert.equal(moved.json.novel.viewer.progress.percent, 0);
});

test('阅读进度拒绝未发布章节与跨作品的章节 id', async (t) => {
  const { ctx, novel, chapters, client, writer } = await fixture(t);
  const draft = createPublishedNovel(ctx.db, writer.user.id, { title: '草稿作品', reviewStatus: 'draft' });
  const draftChapter = createPublishedChapter(ctx.db, draft.id, { title: '草稿章', reviewStatus: 'draft' });

  assertStatus(await client.request('/api/progress', {
    method: 'POST', csrf: true, body: { novelId: draft.id, chapterId: draftChapter.id, percent: 10 }
  }), 404);

  assertStatus(await client.request('/api/progress', {
    method: 'POST', csrf: true, body: { novelId: novel.id, chapterId: draftChapter.id, percent: 10 }
  }), 404, '章节必须属于该作品');

  assertStatus(await client.request('/api/progress', {
    method: 'POST', csrf: true, body: { novelId: 'not-a-uuid', chapterId: chapters[0].id, percent: 10 }
  }), 400);

  const cleared = await client.request(`/api/progress/${novel.id}`, { method: 'DELETE', csrf: true });
  assertStatus(cleared, 200);
});

test('书架收藏、取消与更新提示', async (t) => {
  const { ctx, novel, client, writer } = await fixture(t);

  const added = await client.request(`/api/shelf/${novel.id}`, { method: 'POST', csrf: true, body: {} });
  assertStatus(added, 200);
  assert.equal(added.json.favorited, true);
  assert.equal(added.json.favoriteCount, 1);

  const shelf = await client.request('/api/shelf');
  assertStatus(shelf, 200);
  assert.equal(shelf.json.items.length, 1);
  assert.equal(shelf.json.items[0].id, novel.id);

  // 作者会收到收藏通知。
  const authorClient = ctx.newClient();
  assertStatus(await authorClient.login(writer.username, writer.password), 200);
  const notifications = await authorClient.request('/api/notifications');
  assert.ok(notifications.json.items.some((item) => item.type === 'favorite'));

  const removed = await client.request(`/api/shelf/${novel.id}`, { method: 'DELETE', csrf: true });
  assertStatus(removed, 200);
  assert.equal(removed.json.favorited, false);
  assert.equal(removed.json.favoriteCount, 0);
  assert.equal((await client.request('/api/shelf')).json.items.length, 0);
});

test('书架不展示已下架作品', async (t) => {
  const { ctx, novel, client } = await fixture(t);
  assertStatus(await client.request(`/api/shelf/${novel.id}`, { method: 'POST', csrf: true, body: {} }), 200);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request(`/api/admin/novels/${novel.id}/review`, {
    method: 'POST', csrf: true, body: { status: 'removed', note: '违规下架' }
  }), 200);

  const shelf = await client.request('/api/shelf');
  assertStatus(shelf, 200);
  assert.equal(shelf.json.items.length, 0, '下架作品不应出现在书架');
  assert.equal(shelf.json.total, 0);
});

test('收藏不存在或未发布的作品返回 404', async (t) => {
  const { ctx, client, writer } = await fixture(t);
  const draft = createPublishedNovel(ctx.db, writer.user.id, { reviewStatus: 'draft' });
  assertStatus(await client.request(`/api/shelf/${draft.id}`, { method: 'POST', csrf: true, body: {} }), 404);
  assertStatus(await client.request('/api/shelf/3f2504e0-4f89-41d3-9a0c-0305e82c3301', {
    method: 'POST', csrf: true, body: {}
  }), 404);
  assertStatus(await client.request('/api/shelf/bad-id', { method: 'POST', csrf: true, body: {} }), 400);
});

test('评分写入、更新、撤销并反映在分布中', async (t) => {
  const { ctx, novel, client, reader } = await fixture(t);
  void reader;

  const first = await client.request('/api/ratings', { method: 'POST', csrf: true, body: { novelId: novel.id, score: 5 } });
  assertStatus(first, 200);
  assert.equal(first.json.ratingCount, 1);
  assert.equal(first.json.ratingAvg, 5);
  assert.equal(first.json.breakdown[5], 1);

  // 同一用户再次评分是更新而不是新增。
  const updated = await client.request('/api/ratings', { method: 'POST', csrf: true, body: { novelId: novel.id, score: 3 } });
  assertStatus(updated, 200);
  assert.equal(updated.json.ratingCount, 1);
  assert.equal(updated.json.ratingAvg, 3);

  const second = await createUser(ctx.db, { role: 'reader', prefix: 'rater2' });
  const secondClient = ctx.newClient();
  assertStatus(await secondClient.login(second.username, second.password), 200);
  const combined = await secondClient.request('/api/ratings', { method: 'POST', csrf: true, body: { novelId: novel.id, score: 5 } });
  assert.equal(combined.json.ratingCount, 2);
  assert.equal(combined.json.ratingAvg, 4);

  const dropped = await client.request(`/api/ratings/${novel.id}`, { method: 'DELETE', csrf: true });
  assertStatus(dropped, 200);
  assert.equal(dropped.json.ratingCount, 1);
  assert.equal(dropped.json.ratingAvg, 5);
});

test('删除用户会重算其收藏、评分与评论缓存计数', async (t) => {
  const { ctx, novel, chapters, reader, client } = await fixture(t);

  assertStatus(await client.request(`/api/shelf/${novel.id}`, { method: 'POST', csrf: true, body: {} }), 200);
  assertStatus(await client.request('/api/ratings', { method: 'POST', csrf: true, body: { novelId: novel.id, score: 5 } }), 200);
  assertStatus(await client.request('/api/comments', {
    method: 'POST', csrf: true,
    body: { novelId: novel.id, chapterId: chapters[0].id, content: '删除用户时这条评论会级联删除。' }
  }), 201);

  let current = ctx.db.novels.findById(novel.id);
  assert.equal(current.favorite_count, 1);
  assert.equal(current.rating_count, 1);
  assert.equal(current.comment_count, 1);
  assert.equal(ctx.db.chapters.findById(chapters[0].id).comment_count, 1);

  assert.equal(ctx.db.users.remove(reader.user.id), true);

  current = ctx.db.novels.findById(novel.id);
  assert.equal(current.favorite_count, 0);
  assert.equal(current.rating_count, 0);
  assert.equal(current.rating_sum, 0);
  assert.equal(current.comment_count, 0);
  assert.equal(ctx.db.chapters.findById(chapters[0].id).comment_count, 0);
});

test('删除作者会清理其作品索引与失效举报', async (t) => {
  const { ctx, writer, novel, client } = await fixture(t);
  assertStatus(await client.request('/api/reports', {
    method: 'POST', csrf: true,
    body: { targetType: 'novel', targetId: novel.id, reason: 'other', detail: '测试作者删除后的举报清理' }
  }), 201);
  assert.equal(ctx.db.reports.countOpen(), 1);
  assert.ok(ctx.db.db.prepare('SELECT 1 FROM novel_search WHERE novel_id = ?').get(novel.id));
  assert.ok(ctx.db.db.prepare('SELECT 1 FROM chapter_search WHERE novel_id = ?').get(novel.id));

  assert.equal(ctx.db.users.remove(writer.user.id), true);

  assert.equal(ctx.db.novels.findById(novel.id), null);
  assert.equal(ctx.db.db.prepare('SELECT COUNT(*) AS total FROM novel_search WHERE novel_id = ?').get(novel.id).total, 0);
  assert.equal(ctx.db.db.prepare('SELECT COUNT(*) AS total FROM chapter_search WHERE novel_id = ?').get(novel.id).total, 0);
  assert.equal(ctx.db.reports.countOpen(), 0);
});

test('评分校验分值范围，作者不能自评', async (t) => {
  const { ctx, novel, client, writer } = await fixture(t);
  for (const score of [0, 6, 'abc', null]) {
    assertStatus(await client.request('/api/ratings', { method: 'POST', csrf: true, body: { novelId: novel.id, score } }), 400);
  }

  const authorClient = ctx.newClient();
  assertStatus(await authorClient.login(writer.username, writer.password), 200);
  assertStatus(await authorClient.request('/api/ratings', {
    method: 'POST', csrf: true, body: { novelId: novel.id, score: 5 }
  }), 403);
});

test('关闭评分开关后写入被拒绝', async (t) => {
  const { ctx, novel, client } = await fixture(t);
  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', { method: 'PATCH', csrf: true, body: { allowRatings: false } }), 200);
  assertStatus(await client.request('/api/ratings', { method: 'POST', csrf: true, body: { novelId: novel.id, score: 4 } }), 403);
});

test('通知的已读、全部已读与删除', async (t) => {
  const { ctx, novel, client, writer } = await fixture(t);
  assertStatus(await client.request(`/api/shelf/${novel.id}`, { method: 'POST', csrf: true, body: {} }), 200);

  const authorClient = ctx.newClient();
  assertStatus(await authorClient.login(writer.username, writer.password), 200);
  const list = await authorClient.request('/api/notifications');
  assertStatus(list, 200);
  assert.ok(list.json.items.length >= 1);
  assert.equal(list.json.unreadCount >= 1, true);
  const target = list.json.items[0];
  assert.equal(target.read, false);

  assertStatus(await authorClient.request(`/api/notifications/${target.id}/read`, { method: 'POST', csrf: true, body: {} }), 200);
  const afterRead = await authorClient.request('/api/notifications');
  assert.equal(afterRead.json.items.find((item) => item.id === target.id).read, true);

  assertStatus(await authorClient.request('/api/notifications/read-all', { method: 'POST', csrf: true, body: {} }), 200);
  assert.equal((await authorClient.request('/api/notifications')).json.unreadCount, 0);

  assertStatus(await authorClient.request(`/api/notifications/${target.id}`, { method: 'DELETE', csrf: true }), 200);
  assert.equal((await authorClient.request('/api/notifications')).json.items.some((item) => item.id === target.id), false);
});

test('通知隔离：读不到别人的通知', async (t) => {
  const { ctx, novel, client, writer } = await fixture(t);
  assertStatus(await client.request(`/api/shelf/${novel.id}`, { method: 'POST', csrf: true, body: {} }), 200);

  const authorClient = ctx.newClient();
  assertStatus(await authorClient.login(writer.username, writer.password), 200);
  const target = (await authorClient.request('/api/notifications')).json.items[0];

  // 读者尝试标记作者的通知为已读。
  assertStatus(await client.request(`/api/notifications/${target.id}/read`, { method: 'POST', csrf: true, body: {} }), 404);
  assertStatus(await client.request(`/api/notifications/${target.id}`, { method: 'DELETE', csrf: true }), 404);
  assert.equal((await client.request('/api/notifications')).json.items.some((item) => item.id === target.id), false);
  assert.equal((await authorClient.request('/api/notifications')).json.items.find((item) => item.id === target.id).read, false);
  void ctx;
});
