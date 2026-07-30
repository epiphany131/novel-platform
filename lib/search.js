'use strict';

/**
 * 中英文混合检索分词。
 *
 * SQLite FTS5 自带的 unicode61 分词器会把整段中文当成一个 token，
 * trigram 分词器又无法匹配两字词（实测「修真」搜不到）。
 * 因此这里在写入与查询两侧统一做 bigram 切分：
 *   「修真世界」 -> 「修真 真世 世界」
 * 拉丁词与数字保持整词，并额外产出小写前缀，
 * 使「pony」既能整词命中也能被「pon*」前缀命中。
 */

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\uac00-\ud7af]/u;
const TOKEN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\uac00-\ud7af]+|[a-zA-Z0-9]+/gu;

const MAX_INPUT_CHARS = 20000;
const MAX_QUERY_TERMS = 24;

/**
 * 把文本切成检索用的 gram 列表。
 * @param {string} text
 * @returns {string[]}
 */
function toGrams(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const source = text.length > MAX_INPUT_CHARS ? text.slice(0, MAX_INPUT_CHARS) : text;
  const grams = [];
  const matches = source.normalize('NFKC').toLowerCase().match(TOKEN_RE);
  if (!matches) return grams;

  for (const token of matches) {
    if (!CJK_RE.test(token)) {
      grams.push(token);
      continue;
    }
    const chars = [...token];
    if (chars.length === 1) {
      grams.push(chars[0]);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      grams.push(chars[i] + chars[i + 1]);
    }
  }
  return grams;
}

/** 生成写入 FTS 表的索引文本。 */
function indexText(...parts) {
  const grams = [];
  for (const part of parts) {
    for (const gram of toGrams(part)) grams.push(gram);
  }
  return grams.join(' ');
}

/**
 * 把用户查询转成 FTS5 MATCH 表达式。
 * 所有 gram 用 AND 连接并加双引号，避免用户输入的
 * `*`、`NEAR`、`OR`、`-` 等被当作 FTS 语法执行。
 * @returns {{ ok: boolean, expression?: string, terms?: string[], error?: string }}
 */
function buildMatchExpression(query) {
  if (typeof query !== 'string' || query.trim().length === 0) {
    return { ok: false, error: '请输入搜索关键词' };
  }
  const grams = toGrams(query);
  if (grams.length === 0) {
    return { ok: false, error: '搜索关键词需包含中文、字母或数字' };
  }
  const unique = [];
  const seen = new Set();
  for (const gram of grams) {
    if (seen.has(gram)) continue;
    seen.add(gram);
    unique.push(gram);
    if (unique.length >= MAX_QUERY_TERMS) break;
  }
  const expression = unique.map((gram) => `"${gram.replace(/"/g, '')}"`).join(' AND ');
  return { ok: true, expression, terms: unique };
}

/**
 * 在纯文本中高亮命中词。输入必须是**未转义**的原始文本，
 * 输出为已转义并插入 <mark> 的 HTML 片段。
 */
function highlight(text, query, { maxChars = 160 } = {}) {
  const escapeHtml = (value) => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!flat) return '';

  const needles = [...new Set(toGrams(query))].filter((gram) => gram.length >= 1);
  const lowered = flat.toLowerCase();
  let firstHit = -1;
  for (const needle of needles) {
    const at = lowered.indexOf(needle);
    if (at >= 0 && (firstHit < 0 || at < firstHit)) firstHit = at;
  }

  const chars = [...flat];
  let start = 0;
  if (firstHit > 0) {
    // firstHit 是 UTF-16 下标，转成码点下标后再向前留一点上下文。
    const codePointIndex = [...flat.slice(0, firstHit)].length;
    start = Math.max(0, codePointIndex - 20);
  }
  const sliced = chars.slice(start, start + maxChars).join('');
  const prefix = start > 0 ? '…' : '';
  const suffix = start + maxChars < chars.length ? '…' : '';

  let out = escapeHtml(sliced);
  for (const needle of needles.sort((a, b) => b.length - a.length)) {
    const escapedNeedle = escapeHtml(needle).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escapedNeedle) continue;
    out = out.replace(new RegExp(`(${escapedNeedle})(?![^<]*>)`, 'gi'), '<mark>$1</mark>');
  }
  return `${prefix}${out}${suffix}`;
}

module.exports = { toGrams, indexText, buildMatchExpression, highlight, MAX_QUERY_TERMS };
