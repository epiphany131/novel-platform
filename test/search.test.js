'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { toGrams, indexText, buildMatchExpression, highlight, MAX_QUERY_TERMS } = require('../lib/search');
const {
  createMemoryDatabase,
  createUser,
  createPublishedNovel,
  createPublishedChapter
} = require('./helpers');

test('中文使用 bigram 分词，拉丁字母和数字保持整词', () => {
  assert.deepEqual(toGrams('修真世界 Pony42'), ['修真', '真世', '世界', 'pony42']);
  assert.deepEqual(toGrams('仙'), ['仙']);
  assert.deepEqual(toGrams('ＡＢＣ１２'), ['abc12']);
  assert.equal(indexText('修真', '世界'), '修真 世界');
});

test('搜索表达式去重、限制规模并把 FTS 操作符当普通输入', () => {
  const built = buildMatchExpression('修真 OR "仙侠" 修真*');
  assert.equal(built.ok, true);
  assert.deepEqual(built.terms, ['修真', 'or', '仙侠']);
  assert.equal(built.expression, '"修真" AND "or" AND "仙侠"');

  const many = buildMatchExpression(Array.from({ length: 40 }, (_, index) => `word${index}`).join(' '));
  assert.equal(many.ok, true);
  assert.equal(many.terms.length, MAX_QUERY_TERMS);
  assert.equal(buildMatchExpression('***').ok, false);
  assert.equal(buildMatchExpression('  ').ok, false);
});

test('搜索高亮转义原始 HTML，仅插入 mark 标签', () => {
  // 摘要窗口只在命中位置前后各留约 20 字，因此这里的样本要短到不会被裁掉。
  const output = highlight('<img src=x>修真世界', '修真');
  assert.doesNotMatch(output, /<img\b/i);
  assert.match(output, /&lt;img src=x&gt;/);
  assert.match(output, /<mark>修真<\/mark>/);

  // 命中点很靠后时前缀会被裁剪，但裁剪后的片段仍必须是转义过的。
  const windowed = highlight(`${'甲乙丙丁'.repeat(30)}<b>修真</b>`, '修真');
  assert.doesNotMatch(windowed, /<b>/);
  assert.match(windowed, /&lt;b&gt;<mark>修真<\/mark>&lt;\/b&gt;/);
});

test('数据库全文检索可命中中文两字词，且不暴露草稿', async (t) => {
  const db = await createMemoryDatabase();
  t.after(() => db.close());
  const { user } = await createUser(db, { role: 'author', prefix: 'search' });

  const approved = createPublishedNovel(db, user.id, {
    title: '星海修真录',
    synopsis: '少年踏入浩瀚世界',
    tags: ['仙侠']
  });
  createPublishedChapter(db, approved.id, {
    title: '初见山门',
    content: '这里记录修真宗门的第一场试炼。'
  });

  const draft = createPublishedNovel(db, user.id, {
    title: '秘密修真草稿',
    reviewStatus: 'draft'
  });
  db.novels.reindex(draft, []);
  createPublishedChapter(db, draft.id, {
    content: '草稿里的修真秘密。',
    reviewStatus: 'draft'
  });

  const novels = db.novels.search('修真', { limit: 20, offset: 0 });
  assert.equal(novels.ok, true);
  assert.equal(novels.total, 1);
  assert.equal(novels.items[0].id, approved.id);

  const chapters = db.chapters.search('修真', { limit: 20, offset: 0 });
  assert.equal(chapters.ok, true);
  assert.equal(chapters.total, 1);
  assert.equal(chapters.items[0].novelId, approved.id);
  assert.match(chapters.items[0].snippet, /<mark>修真<\/mark>/);
});
