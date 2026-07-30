'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  hashPassword,
  verifyPassword,
  needsRehash,
  checkPasswordStrength,
  PARAMS,
  KEY_LENGTH,
  SALT_LENGTH
} = require('../lib/password');
const { generateToken, hashToken, parseCookies, serializeCookie, readCookie } = require('../lib/session');
const { randomPassword } = require('./helpers');

test('scrypt 使用随机盐，并只接受正确口令', async () => {
  const password = randomPassword();
  const first = await hashPassword(password);
  const second = await hashPassword(password);

  assert.notEqual(first, second, '相同口令必须使用不同随机盐');
  const parts = first.split('$');
  assert.equal(parts[0], 'scrypt');
  assert.equal(Number(parts[1]), PARAMS.N);
  assert.equal(Number(parts[2]), PARAMS.r);
  assert.equal(Number(parts[3]), PARAMS.p);
  assert.equal(parts[4].length, SALT_LENGTH * 2);
  assert.equal(parts[5].length, KEY_LENGTH * 2);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword(`${password}x`, first), false);
});

test('scrypt 校验安全拒绝畸形、越界和被截断的散列', async () => {
  const password = randomPassword();
  const valid = await hashPassword(password);
  const parts = valid.split('$');

  assert.equal(await verifyPassword(password, ''), false);
  assert.equal(await verifyPassword(password, 'sha256$bad'), false);
  assert.equal(await verifyPassword(password, valid.replace('$16384$', '$99999999$')), false);
  assert.equal(await verifyPassword(password, [...parts.slice(0, 5), '00'].join('$')), false);
  assert.equal(await verifyPassword(null, valid), false);
});

test('弱密码、用户名相关密码、控制字符和单类密码被拒绝', () => {
  assert.match(checkPasswordStrength('short').error, /至少/);
  assert.match(checkPasswordStrength('password123').error, /常见/);
  assert.match(checkPasswordStrength('alice-Secure-2026', { username: 'Alice' }).error, /用户名/);
  assert.match(checkPasswordStrength('AAAAAAAAAA').error, /单一字符/);
  assert.match(checkPasswordStrength('abcdefghijk').error, /至少两类/);
  assert.match(checkPasswordStrength('ValidPass9!\n').error, /控制字符/);
  assert.deepEqual(checkPasswordStrength(randomPassword()), { ok: true });
});

test('needsRehash 识别旧成本参数和无效格式', async () => {
  const current = await hashPassword(randomPassword());
  assert.equal(needsRehash(current), false);
  assert.equal(needsRehash(current.replace(`$${PARAMS.N}$`, '$1024$')), true);
  assert.equal(needsRehash('not-a-hash'), true);
  assert.equal(needsRehash(null), false);
});

test('会话令牌不可预测、摘要稳定且 Cookie 正确编码', () => {
  const left = generateToken();
  const right = generateToken();
  assert.notEqual(left, right);
  assert.match(left, /^[A-Za-z0-9_-]+$/);
  assert.equal(hashToken(left), hashToken(left));
  assert.notEqual(hashToken(left), left);

  const cookie = serializeCookie('novel_session', 'a b;中文', {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 60
  });
  assert.match(cookie, /^novel_session=a%20b%3B%E4%B8%AD%E6%96%87;/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);

  const parsed = parseCookies('one=1; novel_session=a%20b%3B%E4%B8%AD%E6%96%87; broken=%E0%A4%A');
  assert.equal(parsed.novel_session, 'a b;中文');
  assert.equal(readCookie('one=1; novel_session=token', 'novel_session'), 'token');
  assert.equal(readCookie('', 'novel_session'), null);
});
