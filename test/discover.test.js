'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTestContext, createUser, loginAsAdmin,
  createPublishedNovel, createPublishedChapter, assertStatus
} = require('./helpers');

/** 一批带分类、标签、字数差异的已发布作品，用于覆盖发现与检索。 */
async function library(t) {
  const ctx = await createTestContext(t);
  const writer = await createUser(ctx.db, { role: 'author', prefix: 'author' });
  const categories = ctx.db.categories.list();
  const xuanhuan = categories.find((row) => row.name === '玄幻奇幻');
  const dushi = categories.find((row) => row.name === '都市现实');

  const first = createPublishedNovel(ctx.db, writer.user.id, {
    title: '星海修真录',
    synopsis: '少年踏入浩瀚修真世界，从此长夜有灯。',
    categoryId: xuanhuan.id,
    tags: ['仙侠', '热血']
  });
  createPublishedChapter(ctx.db, first.id, { title: '第一章 山门', content: '这里记录修真宗门的第一场试炼。'.repeat(6), indexNo: 1 });
  createPublishedChapter(ctx.db, first.id, { title: '第二章 灵泉', content: '灵泉之下另有洞天，少年心生疑惑。'.repeat(6), indexNo: 2 });

  const second = createPublishedNovel(ctx.db, writer.user.id, {
    title: '长街听雨',
    synopsis: '一座旧城，一场夜雨，一段没人记得的旧案。',
    categoryId: dushi.id,
    tags: ['探案']
  });
  createPublishedChapter(ctx.db, second.id, { title: '第一章 雨夜', content: '雨敲在青石板上，像谁在低声数着旧事。'.repeat(6), indexNo: 1 });
  ctx.db.novels.update(second.id, { serialStatus: 'completed' });

  const draft = createPublishedNovel(ctx.db, writer.user.id, {
    title: '尚未公开的修真手稿',
    reviewStatus: 'draft',
    tags: ['仙侠']
  });
  ctx.db.novels.reindex(ctx.db.novels.findById(draft.id), ['仙侠']);

  return { ctx, writer, first, second, draft, xuanhuan, dushi };
}

test('首页返回各栏目、榜单、分类与站点统计', async (t) => {
  const { ctx, first } = await library(t);
  const home = await ctx.newClient().request('/api/home');
  assertStatus(home, 200);

  for (const key of ['featured', 'latest', 'updated', 'completed', 'categories', 'tags', 'stats', 'rankings']) {
    assert.ok(key in home.json, `首页缺少字段 ${key}`);
  }
  assert.ok(home.json.featured.length >= 1, '精选位不足时应用热门补齐');
  assert.deepEqual(Object.keys(home.json.rankings).sort(), ['favorite', 'hot', 'rating']);
  assert.equal(home.json.stats.novels, 2, '草稿不计入公开统计');
  assert.equal(home.json.completed.some((item) => item.title === '长街听雨'), true);
  assert.equal(home.json.latest.some((item) => item.title === '尚未公开的修真手稿'), false);
  assert.equal(home.json.continueReading, undefined, '匿名访客没有继续阅读');

  // 每张卡片都带有前端需要的字段。
  const card = home.json.latest.find((item) => item.id === first.id);
  for (const key of ['slug', 'title', 'coverUrl', 'author', 'tags', 'wordCount', 'ratingAvg', 'url']) {
    assert.ok(key in card, `卡片缺少字段 ${key}`);
  }
});

test('登录用户首页带继续阅读入口', async (t) => {
  const { ctx, first } = await library(t);
  const reader = await createUser(ctx.db, { role: 'reader', prefix: 'reader' });
  const client = ctx.newClient();
  assertStatus(await client.login(reader.username, reader.password), 200);
  assertStatus(await client.request(`/api/read/${encodeURIComponent(first.slug)}/2`), 200);

  const home = await client.request('/api/home');
  assertStatus(home, 200);
  assert.equal(home.json.continueReading.length, 1);
  assert.equal(home.json.continueReading[0].id, first.id);
  assert.equal(home.json.continueReading[0].progress.chapterIndex, 2);
});

test('书库支持分类、标签、连载状态与排序筛选', async (t) => {
  const { ctx, xuanhuan } = await library(t);
  const client = ctx.newClient();

  const all = await client.request('/api/library');
  assertStatus(all, 200);
  assert.equal(all.json.total, 2);

  const byCategory = await client.request(`/api/library?category=${xuanhuan.slug}`);
  assertStatus(byCategory, 200);
  assert.equal(byCategory.json.total, 1);
  assert.equal(byCategory.json.items[0].title, '星海修真录');
  assert.equal(byCategory.json.filters.category.slug, xuanhuan.slug);

  const byTag = await client.request('/api/library?tag=探案');
  assertStatus(byTag, 200);
  assert.equal(byTag.json.total, 1);
  assert.equal(byTag.json.items[0].title, '长街听雨');

  const completed = await client.request('/api/library?status=completed');
  assertStatus(completed, 200);
  assert.equal(completed.json.total, 1);

  const sorted = await client.request('/api/library?sort=words');
  assertStatus(sorted, 200);
  assert.ok(sorted.json.items[0].wordCount >= sorted.json.items[1].wordCount);

  assertStatus(await client.request('/api/library?category=no-such-category'), 404);
  // 非法排序值回退到默认而不是报错。
  assertStatus(await client.request('/api/library?sort=__proto__'), 200);
});

test('中文两字词搜索命中作品与章节，草稿不出现', async (t) => {
  const { ctx, first } = await library(t);
  const client = ctx.newClient();

  const combined = await client.request('/api/search?q=修真');
  assertStatus(combined, 200);
  assert.equal(combined.json.scope, 'all');
  assert.equal(combined.json.novels.items.length, 1);
  assert.equal(combined.json.novels.items[0].id, first.id);
  assert.ok(combined.json.chapters.items.length >= 1);
  assert.equal(combined.json.novels.items.some((item) => item.title.includes('手稿')), false, '草稿不得出现在搜索结果');

  const byTag = await client.request('/api/search?q=仙侠&scope=novel');
  assertStatus(byTag, 200);
  assert.equal(byTag.json.novels.total, 1, '标签也进入索引，但草稿被过滤');

  const chapterOnly = await client.request('/api/search?q=灵泉&scope=chapter');
  assertStatus(chapterOnly, 200);
  assert.equal(chapterOnly.json.chapters.total, 1);
  const hit = chapterOnly.json.chapters.items[0];
  assert.ok(hit.snippet.includes('<mark>'), '章节命中需返回高亮片段');
  assert.equal(hit.novelSlug, first.slug);
  assert.ok(hit.wordCount > 0, '章节搜索结果需带字数，否则前端只能显示 0 字');

  const author = await client.request('/api/search?q=星海&scope=novel');
  assert.equal(author.json.novels.total, 1);
});

test('搜索关键词校验：空、过长、纯符号', async (t) => {
  const { ctx } = await library(t);
  const client = ctx.newClient();
  assertStatus(await client.request('/api/search?q='), 400);
  assertStatus(await client.request('/api/search?q=   '), 400);
  assertStatus(await client.request(`/api/search?q=${encodeURIComponent('长'.repeat(61))}`), 400);
  assertStatus(await client.request(`/api/search?q=${encodeURIComponent('***')}`), 400);
});

test('搜索关键词中的 FTS 操作符被当作普通文本', async (t) => {
  const { ctx } = await library(t);
  const client = ctx.newClient();
  // 这些输入若直接拼进 MATCH 会让 SQLite 抛错，必须被安全处理成 400/200 而非 500。
  for (const query of ['修真 OR 1=1', '"修真', '修真*', 'NEAR(修真 世界)', '修真 AND NOT 世界']) {
    const response = await client.request(`/api/search?q=${encodeURIComponent(query)}`);
    assert.ok(response.status === 200 || response.status === 400, `${query} 返回了 ${response.status}`);
  }
});

test('榜单按不同维度排序并可按分类过滤', async (t) => {
  const { ctx, xuanhuan } = await library(t);
  const client = ctx.newClient();
  for (const sort of ['hot', 'favorite', 'rating', 'latest', 'updated', 'words']) {
    const response = await client.request(`/api/rank?sort=${sort}`);
    assertStatus(response, 200);
    assert.equal(response.json.sort, sort);
    assert.equal(response.json.items.length, 2);
  }
  const scoped = await client.request(`/api/rank?sort=hot&category=${xuanhuan.slug}`);
  assertStatus(scoped, 200);
  assert.equal(scoped.json.items.length, 1);
  assert.equal(scoped.json.category.slug, xuanhuan.slug);

  // limit 下界为 5，小于下界时回退到默认值而不是报错。
  const clamped = await client.request('/api/rank?limit=1');
  assertStatus(clamped, 200);
  assert.equal(clamped.json.items.length, 2);
});

test('分类与标签接口返回计数', async (t) => {
  const { ctx } = await library(t);
  const client = ctx.newClient();

  const categories = await client.request('/api/categories');
  assertStatus(categories, 200);
  assert.ok(categories.json.items.length >= 8, '内置分类应已初始化');
  const xuanhuan = categories.json.items.find((row) => row.name === '玄幻奇幻');
  assert.equal(xuanhuan.novelCount, 1);

  const tags = await client.request('/api/tags');
  assertStatus(tags, 200);
  const tagNames = tags.json.items.map((row) => row.name);
  assert.ok(tagNames.includes('仙侠'));
  assert.ok(tagNames.includes('探案'));
});

test('作品详情包含目录、评分分布、相关推荐与访客状态', async (t) => {
  const { ctx, first } = await library(t);
  const reader = await createUser(ctx.db, { role: 'reader', prefix: 'reader' });
  const client = ctx.newClient();
  assertStatus(await client.login(reader.username, reader.password), 200);
  assertStatus(await client.request(`/api/shelf/${first.id}`, { method: 'POST', csrf: true, body: {} }), 200);
  assertStatus(await client.request('/api/ratings', { method: 'POST', csrf: true, body: { novelId: first.id, score: 4 } }), 200);

  const detail = await client.request(`/api/novels/${encodeURIComponent(first.slug)}`);
  assertStatus(detail, 200);
  const novel = detail.json.novel;
  assert.equal(novel.chapters.length, 2);
  assert.equal(novel.chapters[0].indexNo, 1);
  assert.equal(novel.chapters[0].content, undefined, '目录不返回正文');
  assert.equal(novel.ratingBreakdown[4], 1);
  assert.equal(novel.viewer.favorited, true);
  assert.equal(novel.viewer.rating, 4);
  assert.equal(novel.viewer.canEdit, false);
  assert.equal(Array.isArray(detail.json.related), true);
  assert.equal(detail.json.settings.allowComments, true);
});

test('作品详情对未发布作品仅作者与管理员可见', async (t) => {
  const { ctx, writer, draft } = await library(t);
  assertStatus(await ctx.newClient().request(`/api/novels/${encodeURIComponent(draft.slug)}`), 404);

  const authorClient = ctx.newClient();
  assertStatus(await authorClient.login(writer.username, writer.password), 200);
  const own = await authorClient.request(`/api/novels/${encodeURIComponent(draft.slug)}`);
  assertStatus(own, 200);
  assert.equal(own.json.novel.viewer.canEdit, true);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  assertStatus(await admin.request(`/api/novels/${encodeURIComponent(draft.slug)}`), 200);
});

test('目录分页只暴露已发布章节', async (t) => {
  const { ctx, first } = await library(t);
  createPublishedChapter(ctx.db, first.id, { title: '第三章 未发布', indexNo: 3, reviewStatus: 'draft' });

  const toc = await ctx.newClient().request(`/api/novels/${encodeURIComponent(first.slug)}/chapters?pageSize=1`);
  assertStatus(toc, 200);
  assert.equal(toc.json.total, 2, '未发布章节不计入公开目录');
  assert.equal(toc.json.items.length, 1);
  assert.equal(toc.json.totalPages, 2);
  assert.equal(toc.json.novel.slug, first.slug);
});

test('作者主页返回公开资料、统计与作品列表', async (t) => {
  const { ctx, writer } = await library(t);
  const page = await ctx.newClient().request(`/api/authors/${encodeURIComponent(writer.username)}`);
  assertStatus(page, 200);
  assert.equal(page.json.author.username, writer.username);
  assert.equal(page.json.author.email, undefined, '公开资料不含邮箱');
  assert.equal(page.json.author.novelCount, 2, '公开作者资料只展示已过审作品数');
  assert.equal(page.json.stats.novels, 2, '草稿不计入公开统计');
  assert.equal(page.json.novels.items.length, 2);

  const admin = ctx.newClient();
  await loginAsAdmin(admin);
  const users = await admin.request(`/api/admin/users?q=${encodeURIComponent(writer.username)}`);
  assertStatus(users, 200);
  const row = users.json.items.find((item) => item.username === writer.username);
  assert.equal(row.novelCount, 3, '后台用户列表仍显示全量作品数');
  assertStatus(await ctx.newClient().request('/api/authors/nobody_here'), 404);
});

test('站点信息接口只暴露公开设置', async (t) => {
  const { ctx } = await library(t);
  const site = await ctx.newClient().request('/api/site');
  assertStatus(site, 200);
  assert.equal(typeof site.json.site.siteName, 'string');
  assert.ok(Array.isArray(site.json.site.categories));
  assert.equal(site.json.site.requireNovelApproval, undefined);
  assert.equal(site.json.site.autoGrantAuthor, undefined);
  assert.equal(site.json.user, null);
});

test('健康检查在未认证情况下可用', async (t) => {
  const { ctx } = await library(t);
  const health = await ctx.newClient().request('/health');
  assertStatus(health, 200);
  assert.equal(health.json.status, 'ok');
});

test('SPA 路由回退返回 HTML，未知 API 返回 JSON 404', async (t) => {
  const { ctx } = await library(t);
  const client = ctx.newClient();

  const page = await client.request('/library');
  assertStatus(page, 200);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
  assert.match(page.text, /<div id="app"|id="app"/);

  const deep = await client.request('/novel/some-slug');
  assertStatus(deep, 200);
  assert.match(deep.headers.get('content-type') || '', /text\/html/);

  const unknownApi = await client.request('/api/definitely-not-here');
  assertStatus(unknownApi, 404);
  assert.match(unknownApi.headers.get('content-type') || '', /application\/json/);
});

test('安全响应头齐备且 CSP 不含 unsafe-inline 脚本', async (t) => {
  const { ctx } = await library(t);
  const response = await ctx.newClient().request('/');
  assertStatus(response, 200);
  const csp = response.headers.get('content-security-policy') || '';
  assert.ok(csp.includes("default-src 'self'"));
  assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.ok((response.headers.get('permissions-policy') || '').length > 0);
});
