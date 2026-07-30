'use strict';

/**
 * 口令散列：scrypt + 随机盐，定长比较。
 * 存储格式：scrypt$N$r$p$<saltHex>$<keyHex>
 * 参数写入散列串，便于日后提升成本参数而不破坏旧口令。
 */

const { randomBytes, scrypt: scryptCallback, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(scryptCallback);

const PREFIX = 'scrypt';
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const PARAMS = { N: 16384, r: 8, p: 1 };
const MAX_MEMORY = 64 * 1024 * 1024;

const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 200;

/** 常见弱口令，注册与改密时直接拒绝。 */
const WEAK_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', '1234567890',
  'qwertyuiop', 'administrator', 'letmein123', 'iloveyou123', 'novel12345',
  'abcd123456', 'admin12345', 'welcome123', 'passw0rd123', 'qwerty12345'
]);

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new TypeError('password must be a non-empty string');
  }
  const salt = randomBytes(SALT_LENGTH);
  const key = await scrypt(password, salt, KEY_LENGTH, { ...PARAMS, maxmem: MAX_MEMORY });
  return `${PREFIX}$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== PREFIX) return false;
  const [, rawN, rawR, rawP, saltHex, keyHex] = parts;
  const N = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);
  if (!Number.isSafeInteger(N) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p)) return false;
  if (N < 1024 || N > 1048576 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  if (!/^[0-9a-f]+$/i.test(saltHex) || saltHex.length !== SALT_LENGTH * 2) return false;
  if (!/^[0-9a-f]+$/i.test(keyHex) || keyHex.length % 2 !== 0) return false;

  try {
    const expected = Buffer.from(keyHex, 'hex');
    const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length, {
      N, r, p, maxmem: MAX_MEMORY
    });
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/** 判断散列串是否使用了低于当前标准的成本参数，用于登录时透明升级。 */
function needsRehash(storedHash) {
  if (typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== PREFIX) return true;
  return Number(parts[1]) < PARAMS.N || Number(parts[2]) < PARAMS.r || Number(parts[3]) < PARAMS.p;
}

/**
 * 口令强度校验。
 * @returns {{ ok: boolean, error?: string }}
 */
function checkPasswordStrength(password, context = {}) {
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, error: '请输入密码' };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `密码至少需要 ${MIN_PASSWORD_LENGTH} 个字符` };
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return { ok: false, error: `密码不能超过 ${MAX_PASSWORD_LENGTH} 个字符` };
  }
  if (/[\u0000-\u001f\u007f]/.test(password)) {
    return { ok: false, error: '密码不能包含控制字符' };
  }
  const lowered = password.toLowerCase();
  if (WEAK_PASSWORDS.has(lowered)) {
    return { ok: false, error: '该密码过于常见，请更换' };
  }
  const username = typeof context.username === 'string' ? context.username.toLowerCase() : '';
  if (username.length >= 3 && lowered.includes(username)) {
    return { ok: false, error: '密码不能包含用户名' };
  }
  if (/^(.)\1+$/.test(password)) {
    return { ok: false, error: '密码不能是单一字符的重复' };
  }
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^\w\s]/].filter((re) => re.test(password)).length;
  const hasNonAscii = /[^\u0000-\u007f]/.test(password);
  if (classes < 2 && !hasNonAscii) {
    return { ok: false, error: '密码需要包含大小写字母、数字或符号中的至少两类' };
  }
  return { ok: true };
}

function getDefaultAdminCredentials(env = process.env) {
  const password = env.ADMIN_PASSWORD;
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('ADMIN_PASSWORD is required when creating the initial administrator');
  }
  return { username: env.ADMIN_USERNAME || 'admin', password };
}

module.exports = {
  hashPassword,
  verifyPassword,
  needsRehash,
  checkPasswordStrength,
  getDefaultAdminCredentials,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  KEY_LENGTH,
  SALT_LENGTH,
  PARAMS
};
