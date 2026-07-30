'use strict';

/**
 * 外部书源的 HTML 清洗与纯文本切段。
 *
 * 外部内容不能走 lib/markdown.js —— 那个渲染器的前提是「先整体转义再解析自造标签」，
 * 只适用于我们自己的 Markdown。这里面对的是任意站点的 HTML，策略必须相反：
 * 默认丢弃一切，只保留极小的段落级标签子集，且不保留任何属性。
 *
 * 输出的 HTML 交给前端的 trustedHtml() 插入，与本站章节走同一条渲染路径。
 */

/** 输出里可能出现的标签集合，供测试断言用；清洗后不会有任何属性。 */
const KEEP_TAGS = new Set(['p', 'br', 'h2', 'h3', 'h4', 'blockquote', 'em', 'strong', 'hr']);

/** 这些标签连内容一起丢掉。 */
const DROP_WITH_CONTENT = /<(script|style|noscript|iframe|object|embed|template|svg|math|form|select|textarea|button|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

const HTML_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  hellip: '…', mdash: '—', ndash: '–', middot: '·', emsp: ' ', ensp: ' ', thinsp: ' '
};

function decodeEntities(value) {
  return String(value == null ? '' : value)
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (whole, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, key) ? HTML_ENTITIES[key] : whole;
    });
}

function safeCodePoint(code) {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return '';
  // 代理区与 C0/C1 控制字符直接丢掉，避免把控制字符带进正文。
  if (code >= 0xd800 && code <= 0xdfff) return '';
  if (code < 0x20 && code !== 0x09 && code !== 0x0a) return '';
  if (code >= 0x7f && code <= 0x9f) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 剥掉全部标签，得到纯文本；块级标签处按换行断开。 */
function htmlToText(html) {
  return String(html == null ? '' : html)
    .replace(DROP_WITH_CONTENT, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|section|article|h[1-6]|li|tr|blockquote)\s*>/gi, '\n\n')
    .replace(/<[^>]*>/g, '')
    .split('\n')
    .map((line) => decodeEntities(line).replace(/[ \t\u00a0\u3000]+/g, ' ').trim())
    .join('\n')
    // 零宽字符是抓取内容里最常见的噪声，一并清掉。
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 把纯文本按空行切段，渲染为 <p>。
 * 单行文本按缩进/句读无法可靠切分，因此只信任空行——抓来的正文几乎都有空行分段。
 */
function textToParagraphs(text, { maxParagraphs = 4000 } = {}) {
  const blocks = String(text || '')
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .slice(0, maxParagraphs);
  return blocks
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

/*
 * 私用哨位符：先把要保留的结构替换成这些标记，再剥掉全部标签，
 * 最后在纯文本上重建 HTML。这样输出永远是「块级标签包裹的段落」，
 * 不会出现裸文本游离在 <p> 之外的情况。
 * 用 U+0001..U+0008 是因为 safeCodePoint 会把输入里的同类控制字符清掉，
 * 源站内容不可能自带这些字符，不存在冒充哨位符的可能。
 */
const MARK = {
  h2: '\u0001', h3: '\u0002', h4: '\u0003',
  quote: '\u0004', hr: '\u0005',
  em: '\u0006', strong: '\u0007', close: '\u0008'
};

/** 去掉输入里可能存在的哨位符，避免源站内容冒充结构标记。 */
function stripMarkers(value) {
  return String(value == null ? '' : value).replace(/[\u0001-\u0008]/g, '');
}

/**
 * 清洗外部 HTML 片段，只保留段落级结构、丢弃所有属性。
 * @param {string} html
 * @returns {string} 可交给 trustedHtml() 的安全 HTML
 */
function sanitizeFragment(html) {
  const withMarks = stripMarkers(html)
    .replace(DROP_WITH_CONTENT, '\n\n')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // 结构标签换成哨位符。开标签带类型，闭标签统一用 close。
    .replace(/<\s*h2\b[^>]*>/gi, `\n\n${MARK.h2}`)
    .replace(/<\s*h[56]\b[^>]*>/gi, `\n\n${MARK.h4}`)
    .replace(/<\s*h3\b[^>]*>/gi, `\n\n${MARK.h3}`)
    .replace(/<\s*h4\b[^>]*>/gi, `\n\n${MARK.h4}`)
    .replace(/<\s*blockquote\b[^>]*>/gi, `\n\n${MARK.quote}`)
    .replace(/<\s*(?:hr|\/\s*hr)\s*\/?\s*>/gi, `\n\n${MARK.hr}\n\n`)
    .replace(/<\s*(?:em|i|cite)\b[^>]*>/gi, MARK.em)
    .replace(/<\s*(?:strong|b)\b[^>]*>/gi, MARK.strong)
    .replace(/<\s*\/\s*(?:em|i|cite|strong|b)\s*>/gi, MARK.close)
    .replace(/<\s*\/\s*(?:h[2-6]|blockquote)\s*>/gi, '\n\n')
    // 换行与块级边界。
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(?:p|div|section|article|li|tr|dd|dt|figcaption)\s*>/gi, '\n\n')
    // 其余标签一律删除，只留文本。
    .replace(/<[^>]*>/g, '');

  const lines = withMarks
    .split('\n')
    .map((line) => decodeEntities(line).replace(/[ \t\u00a0\u3000]+/g, ' ').trim())
    .join('\n')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/\n{3,}/g, '\n\n');

  const blocks = [];
  for (const raw of lines.split(/\n{2,}/)) {
    const block = raw.trim();
    if (!block) continue;
    if (block === MARK.hr) { blocks.push('<hr>'); continue; }

    const lead = block[0];
    const body = renderInline(
      Object.values(MARK).includes(lead) ? block.slice(1).trim() : block
    );
    if (!body) continue;

    if (lead === MARK.h2) blocks.push(`<h2>${body}</h2>`);
    else if (lead === MARK.h3) blocks.push(`<h3>${body}</h3>`);
    else if (lead === MARK.h4) blocks.push(`<h4>${body}</h4>`);
    else if (lead === MARK.quote) blocks.push(`<blockquote><p>${body}</p></blockquote>`);
    else blocks.push(`<p>${body}</p>`);
  }
  return blocks.join('\n');
}

/** 在纯文本上重建行内标签，并把剩余哨位符清理掉。 */
function renderInline(text) {
  const escaped = escapeHtml(text);
  let out = '';
  const stack = [];
  for (const char of escaped) {
    if (char === MARK.em) { stack.push('em'); out += '<em>'; }
    else if (char === MARK.strong) { stack.push('strong'); out += '<strong>'; }
    else if (char === MARK.close) { const tag = stack.pop(); if (tag) out += `</${tag}>`; }
    else if (char === '\n') out += '<br>';
    else if (Object.values(MARK).includes(char)) continue;
    else out += char;
  }
  // 源站标签不闭合时补齐，避免把后续内容都吞进 <em>。
  while (stack.length) out += `</${stack.pop()}>`;
  return out.replace(/^(?:<br>)+|(?:<br>)+$/g, '').trim();
}

/** 取一段纯文本摘要，用于列表页。 */
function excerpt(text, maxChars = 120) {
  const plain = htmlToText(text).replace(/\s+/g, ' ').trim();
  if (plain.length <= maxChars) return plain;
  return `${plain.slice(0, maxChars)}…`;
}

/** 中文按字、英文按词的字数统计，与站内 countWords 的口径保持一致。 */
function countWords(text) {
  const plain = htmlToText(text);
  const cjk = (plain.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const words = (plain.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length;
  return cjk + words;
}

module.exports = {
  sanitizeFragment,
  htmlToText,
  textToParagraphs,
  decodeEntities,
  escapeHtml,
  excerpt,
  countWords,
  KEEP_TAGS
};
