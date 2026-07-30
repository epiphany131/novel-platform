'use strict';

/**
 * 请求参数校验与规范化。所有函数都不抛异常式地污染调用点，
 * 而是返回 { ok, value } 或 { ok:false, error }，由路由统一转成 400。
 */

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
/** 零宽字符与双向控制符，用于防止标题伪装。 */
const INVISIBLE_CHARS = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\ufeff]/g;

const USERNAME_RE = /^[a-zA-Z0-9_\u4e00-\u9fa5][a-zA-Z0-9_\-.\u4e00-\u9fa5]{1,29}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@,;:<>"'()[\]\\]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** 去除控制字符与不可见字符，压缩空白。 */
function cleanLine(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFC')
    .replace(CONTROL_CHARS, '')
    .replace(INVISIBLE_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 清理多行文本：保留换行，规范化行尾，压缩超过两个的连续空行。 */
function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .replace(INVISIBLE_CHARS, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

function requireLine(value, { field, min = 1, max = 200 }) {
  const cleaned = cleanLine(value);
  if (cleaned.length < min) return { ok: false, error: `${field}不能为空` };
  if ([...cleaned].length > max) return { ok: false, error: `${field}不能超过 ${max} 个字符` };
  return { ok: true, value: cleaned };
}

function optionalLine(value, { field, max = 200 }) {
  if (value === undefined || value === null) return { ok: true, value: '' };
  const cleaned = cleanLine(value);
  if ([...cleaned].length > max) return { ok: false, error: `${field}不能超过 ${max} 个字符` };
  return { ok: true, value: cleaned };
}

function requireText(value, { field, min = 1, max = 200000 }) {
  const cleaned = cleanText(value);
  const length = [...cleaned].length;
  if (length < min) return { ok: false, error: min <= 1 ? `${field}不能为空` : `${field}至少需要 ${min} 个字符` };
  if (length > max) return { ok: false, error: `${field}不能超过 ${max} 个字符` };
  return { ok: true, value: cleaned };
}

function optionalText(value, { field, max = 200000 }) {
  if (value === undefined || value === null) return { ok: true, value: '' };
  const cleaned = cleanText(value);
  if ([...cleaned].length > max) return { ok: false, error: `${field}不能超过 ${max} 个字符` };
  return { ok: true, value: cleaned };
}

function validateUsername(value) {
  const cleaned = cleanLine(value);
  if (!cleaned) return { ok: false, error: '请输入用户名' };
  if (!USERNAME_RE.test(cleaned)) {
    return { ok: false, error: '用户名需为 2-30 位中文、字母、数字、下划线、短横线或点' };
  }
  if (/^[-.]|[-.]$/.test(cleaned)) return { ok: false, error: '用户名不能以短横线或点开头结尾' };
  return { ok: true, value: cleaned };
}

function validateEmail(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: '' };
  const cleaned = cleanLine(value).toLowerCase();
  if (cleaned.length > 254 || !EMAIL_RE.test(cleaned)) {
    return { ok: false, error: '邮箱格式不正确' };
  }
  return { ok: true, value: cleaned };
}

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isSlug(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 80 && SLUG_RE.test(value);
}

/**
 * 由标题生成 URL 友好的 slug。中文等非 ASCII 字符保留，
 * 因为现代浏览器与 Express 都能正确处理 percent-encoding。
 */
function slugify(value, fallback = 'item') {
  const base = cleanLine(value)
    .toLowerCase()
    .replace(/['"“”‘’《》〈〉]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return base || fallback;
}

function toInt(value, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  if (value === undefined || value === null || value === '') {
    return fallback === undefined ? null : fallback;
  }
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value).trim(), 10);
  if (!Number.isSafeInteger(parsed)) return fallback === undefined ? null : fallback;
  if (parsed < min || parsed > max) return fallback === undefined ? null : fallback;
  return parsed;
}

function toBool(value, fallback = false) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(lowered)) return true;
    if (['false', '0', 'no', 'off', ''].includes(lowered)) return false;
  }
  return fallback;
}

function oneOf(value, allowed, fallback = null) {
  return allowed.includes(value) ? value : fallback;
}

/** 解析分页参数，返回 { page, pageSize, offset }。 */
function pagination(query = {}, { defaultSize = 20, maxSize = 60 } = {}) {
  const page = toInt(query.page, { min: 1, max: 5000, fallback: 1 });
  const pageSize = toInt(query.pageSize, { min: 1, max: maxSize, fallback: defaultSize });
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** 解析标签数组（来自 JSON 数组或逗号分隔字符串）。 */
function parseTags(value, { max = 8, maxLength = 16 } = {}) {
  let raw = [];
  if (Array.isArray(value)) raw = value;
  else if (typeof value === 'string') raw = value.split(/[,，、\s]+/);
  else if (value === undefined || value === null) return { ok: true, value: [] };
  else return { ok: false, error: '标签格式不正确' };

  const seen = new Set();
  const tags = [];
  for (const item of raw) {
    const cleaned = cleanLine(item);
    if (!cleaned) continue;
    if ([...cleaned].length > maxLength) return { ok: false, error: `单个标签不能超过 ${maxLength} 个字符` };
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(cleaned);
    if (tags.length > max) return { ok: false, error: `最多只能添加 ${max} 个标签` };
  }
  return { ok: true, value: tags };
}

/** 统计正文字数：CJK 按字计，拉丁按词计。 */
function countWords(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\uac00-\ud7af]/gu);
  const latin = text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
  return (cjk ? cjk.length : 0) + (latin ? latin.length : 0);
}

module.exports = {
  cleanLine,
  cleanText,
  requireLine,
  optionalLine,
  requireText,
  optionalText,
  validateUsername,
  validateEmail,
  isUuid,
  isSlug,
  slugify,
  toInt,
  toBool,
  oneOf,
  pagination,
  parseTags,
  countWords,
  UUID_RE,
  SLUG_RE
};
