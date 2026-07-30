'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { SensitiveWordFilter, createFilter, normalize, DEFAULT_WORDS } = require('../lib/moderation');
const { DEFAULTS, normalizeSettings, patchSettings, publicSettings } = require('../lib/settings');

test('归一化统一全角、大小写并丢弃干扰字符', () => {
  assert.equal(normalize('ＡＢＣ').normalized, 'abc');
  assert.equal(normalize('加 微-信').normalized, '加微信');
  assert.equal(normalize('加\u200b微\ufeff信').normalized, '加微信');
  assert.equal(normalize(null).normalized, '');
  // map 必须把归一化下标映射回原文下标，供打码定位。
  const { normalized, map } = normalize('a 加b');
  assert.equal(normalized, 'a加b');
  assert.deepEqual(map, [0, 2, 3]);
});

test('自动机一次扫描命中多词，含重叠与间隔绕过', () => {
  const filter = new SensitiveWordFilter([
    { word: '加微信', action: 'review', label: '导流' },
    { word: '微信', action: 'mask' },
    { word: '博彩', action: 'block' }
  ]);
  const hits = filter.scan('请加 微 信联系，勿谈博彩');
  const words = hits.map((hit) => hit.word);
  assert.ok(words.includes('加微信'), '间隔字符不能绕过匹配');
  assert.ok(words.includes('微信'), '重叠词也要报告');
  assert.ok(words.includes('博彩'));
  // 命中区间按原文下标升序，且能覆盖原文里的间隔。
  assert.deepEqual(hits.map((hit) => hit.start).sort((a, b) => a - b), hits.map((hit) => hit.start));
});

test('inspect 分别报告拦截、转审与打码结果', () => {
  const filter = new SensitiveWordFilter([
    { word: '赌博网站', action: 'block' },
    { word: '私聊我', action: 'review' },
    { word: '脏话', action: 'mask' }
  ]);

  const blocked = filter.inspect('这是赌博网站的广告');
  assert.equal(blocked.blocked, true);
  assert.deepEqual(blocked.words, ['赌博网站']);

  const review = filter.inspect('有问题私聊我');
  assert.equal(review.blocked, false);
  assert.equal(review.needsReview, true);

  const masked = filter.inspect('别说脏话');
  assert.equal(masked.blocked, false);
  assert.equal(masked.needsReview, false);
  assert.equal(masked.masked, '别说●●');

  const clean = filter.inspect('这是一段正常的正文。');
  assert.deepEqual(clean, { blocked: false, needsReview: false, hits: [], words: [], masked: '这是一段正常的正文。' });
});

test('打码保持原文长度并正确处理多处命中', () => {
  const filter = new SensitiveWordFilter(['甲乙']);
  assert.equal(filter.mask('甲乙丙甲乙'), '●●丙●●');
  assert.equal(filter.mask(''), '');
  assert.equal(filter.mask(null), '');
});

test('空词库不做任何拦截，NOISE 正则无状态残留', () => {
  const empty = new SensitiveWordFilter([]);
  assert.deepEqual(empty.scan('博彩 赌博网站'), []);
  assert.equal(empty.inspect('任意内容').blocked, false);

  // 曾因 /g 标志导致 .test() 有状态：同一字符连续判定必须稳定。
  const first = normalize('  a  ').normalized;
  const second = normalize('  a  ').normalized;
  assert.equal(first, second);
  assert.equal(first, 'a');
});

test('createFilter 在无词库时退回默认词表', () => {
  const fallback = createFilter(undefined);
  assert.equal(fallback.size, DEFAULT_WORDS.length);
  assert.equal(fallback.inspect('推广赌博网站').blocked, true);

  const explicitEmpty = createFilter([]);
  assert.equal(explicitEmpty.size, 0, '显式空数组表示管理员清空了词库');
});

test('设置归一化只接受白名单字段并按类型强转', () => {
  const settings = normalizeSettings({
    siteName: '  测试书斋  ',
    allowComments: 'off',
    chapterMinWords: '250',
    unknownKey: 'ignored',
    coverMaxFileSize: 999999999
  }, {});
  assert.equal(settings.siteName, '测试书斋');
  assert.equal(settings.allowComments, false);
  assert.equal(settings.chapterMinWords, 250);
  assert.equal(settings.unknownKey, undefined);
  // 越界值应回落到默认值而不是被写入。
  assert.equal(settings.coverMaxFileSize, DEFAULTS.coverMaxFileSize);
});

test('环境变量只影响首次默认值', () => {
  const settings = normalizeSettings({}, { SITE_NAME: '环境书斋', ALLOW_REGISTRATION: 'false', COVER_MAX_FILE_SIZE: '1048576' });
  assert.equal(settings.siteName, '环境书斋');
  assert.equal(settings.allowRegistration, false);
  assert.equal(settings.coverMaxFileSize, 1048576);

  // 数据库里的值优先于环境变量。
  const stored = normalizeSettings({ siteName: '库内书斋' }, { SITE_NAME: '环境书斋' });
  assert.equal(stored.siteName, '库内书斋');
});

test('patchSettings 拒绝未知键与非法值，并保留其它字段', () => {
  const current = normalizeSettings({}, {});
  assert.match(patchSettings(current, { nope: 1 }).error, /不支持的设置项/);
  assert.match(patchSettings(current, { siteName: '' }).error, /不能为空/);
  assert.match(patchSettings(current, { chapterMaxChars: 10 }).error, /整数/);
  assert.equal(patchSettings(current, null).ok, false);
  assert.equal(patchSettings(current, ['siteName']).ok, false);

  const patched = patchSettings(current, { allowRatings: false, homeFeaturedLimit: 12 });
  assert.equal(patched.ok, true);
  assert.equal(patched.value.allowRatings, false);
  assert.equal(patched.value.homeFeaturedLimit, 12);
  assert.equal(patched.value.siteName, current.siteName);
});

test('publicSettings 不泄露仅供管理端的开关', () => {
  const exposed = publicSettings(normalizeSettings({}, {}));
  assert.equal(exposed.siteName, DEFAULTS.siteName);
  assert.equal('requireNovelApproval' in exposed, false);
  assert.equal('autoGrantAuthor' in exposed, false);
  assert.equal('requireCommentApproval' in exposed, false);
  assert.deepEqual(publicSettings(normalizeSettings({}, {}), { categories: [] }).categories, []);
});
