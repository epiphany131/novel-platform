'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  cleanLine, cleanText, requireLine, optionalLine, requireText, optionalText,
  validateUsername, validateEmail, isUuid, isSlug, slugify, toInt, toBool,
  oneOf, pagination, parseTags, countWords
} = require('../lib/validate');

test('清洗函数剥离控制字符、零宽字符并压缩空白', () => {
  assert.equal(cleanLine('  墨阅\u200b书斋\u0007  多   空格 '), '墨阅书斋 多 空格');
  assert.equal(cleanLine('a\u202eb'), 'ab');
  assert.equal(cleanLine(42), '');
  assert.equal(cleanText('第一行  \r\n第二行\n\n\n\n\n第三行'), '第一行\n第二行\n\n\n第三行');
  assert.equal(cleanText('\u0000去掉空字符'), '去掉空字符');
});

test('长度校验按码点计数，不会被代理对绕过', () => {
  assert.equal(requireLine('', { field: '标题' }).ok, false);
  // '𠮷' 是 UTF-16 双码元字符：按 .length 算是 6，按码点算是 3。
  assert.equal(requireLine('𠮷𠮷𠮷', { field: '标题', max: 3 }).ok, true);
  assert.equal(requireLine('𠮷𠮷𠮷𠮷', { field: '标题', max: 3 }).ok, false);
  assert.match(requireText('短', { field: '正文', min: 100 }).error, /至少需要 100/);
  assert.deepEqual(optionalLine(undefined, { field: '昵称' }), { ok: true, value: '' });
  assert.deepEqual(optionalText(null, { field: '简介' }), { ok: true, value: '' });
});

test('用户名允许中文，拒绝首尾标点与越界长度', () => {
  assert.equal(validateUsername('墨客青舟').ok, true);
  assert.equal(validateUsername('good_name-1.x').ok, true);
  assert.equal(validateUsername('a').ok, false, '单字符过短');
  assert.equal(validateUsername('-bad').ok, false);
  assert.equal(validateUsername('bad.').ok, false);
  assert.equal(validateUsername('has space').ok, false);
  assert.equal(validateUsername('x'.repeat(31)).ok, false);
  assert.equal(validateUsername('<script>').ok, false);
});

test('邮箱可选但格式必须正确', () => {
  assert.deepEqual(validateEmail(''), { ok: true, value: '' });
  assert.deepEqual(validateEmail('  Reader@Example.COM '), { ok: true, value: 'reader@example.com' });
  assert.equal(validateEmail('no-at-sign').ok, false);
  assert.equal(validateEmail('a@b').ok, false, '缺少顶级域');
  assert.equal(validateEmail('a b@example.com').ok, false);
  assert.equal(validateEmail(`${'x'.repeat(250)}@example.com`).ok, false);
});

test('slug 保留中文并对纯符号标题回退', () => {
  assert.equal(slugify('《长街听雨》'), '长街听雨');
  assert.equal(slugify('Hello World 2026!'), 'hello-world-2026');
  assert.equal(slugify('***', 'novel'), 'novel');
  assert.equal(slugify('x'.repeat(80)).length <= 60, true);
});

test('UUID 与 slug 判定拒绝注入式输入', () => {
  assert.equal(isUuid('3f2504e0-4f89-41d3-9a0c-0305e82c3301'), true);
  assert.equal(isUuid("3f2504e0-4f89-41d3-9a0c-0305e82c3301' OR 1=1"), false);
  assert.equal(isUuid(''), false);
  assert.equal(isSlug('my-novel-2'), true);
  assert.equal(isSlug('My_Novel'), false);
  assert.equal(isSlug('-leading'), false);
});

test('整数与布尔转换在越界时回退而不抛异常', () => {
  assert.equal(toInt('42', { min: 1, max: 100 }), 42);
  assert.equal(toInt('999', { min: 1, max: 100 }), null);
  assert.equal(toInt('999', { min: 1, max: 100, fallback: 10 }), 10);
  assert.equal(toInt('abc', { fallback: 7 }), 7);
  assert.equal(toInt(Number.MAX_VALUE, { fallback: 0 }), 0);
  assert.equal(toBool('on'), true);
  assert.equal(toBool('off', true), false);
  assert.equal(toBool(undefined, true), true);
  assert.equal(oneOf('hot', ['hot', 'latest'], 'latest'), 'hot');
  assert.equal(oneOf('__proto__', ['hot'], 'hot'), 'hot');
});

test('分页参数被夹紧在允许区间内', () => {
  assert.deepEqual(pagination({}), { page: 1, pageSize: 20, offset: 0 });
  assert.deepEqual(pagination({ page: '3', pageSize: '10' }), { page: 3, pageSize: 10, offset: 20 });
  assert.deepEqual(pagination({ page: '0' }), { page: 1, pageSize: 20, offset: 0 });
  assert.deepEqual(pagination({ pageSize: '5000' }, { maxSize: 50 }), { page: 1, pageSize: 20, offset: 0 });
});

test('标签解析去重、限量并支持中英文分隔符', () => {
  assert.deepEqual(parseTags('古风，探案 群像、古风').value, ['古风', '探案', '群像']);
  assert.deepEqual(parseTags(['A', 'a']).value, ['A']);
  assert.deepEqual(parseTags(undefined).value, []);
  assert.equal(parseTags({}).ok, false);
  assert.equal(parseTags(Array.from({ length: 9 }, (_, i) => `t${i}`)).ok, false);
  assert.equal(parseTags(['x'.repeat(17)]).ok, false);
});

test('字数统计中文按字、英文按词', () => {
  assert.equal(countWords('山河依旧'), 4);
  assert.equal(countWords('hello world'), 2);
  assert.equal(countWords('中文 mixed 文本 42'), 4 + 2);
  assert.equal(countWords('don\u2019t stop'), 2);
  assert.equal(countWords(''), 0);
  assert.equal(countWords(null), 0);
});
