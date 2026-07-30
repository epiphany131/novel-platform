'use strict';

/**
 * 面向小说正文的 Markdown 受控子集渲染器。
 *
 * 安全策略：先把整段原文做 HTML 转义，再在**已转义**的文本上解析受控语法。
 * 因此任何用户输入的 `<script>`、`onerror=` 等都已变成实体，
 * 渲染器只会插入自己构造的标签，不存在 XSS 面。
 *
 * 支持语法：
 *   ## 标题（h2~h4）      > 引用        --- 分隔符
 *   - / 1. 列表           **粗体**      *斜体*      ~~删除线~~
 *   [文本](https://…)     `行内代码`
 * 其余一切按普通段落处理，连续非空行合并为一个 <p>，空行分段。
 */

const ALLOWED_PROTOCOL = /^(?:https?:\/\/|mailto:)/i;
const HEADING_RE = /^(#{2,4})\s+(\S.*?)\s*$/;
const HR_RE = /^\s*(?:\*\s*\*\s*\*|-\s*-\s*-|_\s*_\s*_)[\s*\-_]*$/;
const UL_RE = /^\s{0,3}[-*+]\s+(\S.*)$/;
const OL_RE = /^\s{0,3}(\d{1,3})[.)]\s+(\S.*)$/;
const QUOTE_RE = /^\s{0,3}&gt;\s?(.*)$/;

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function slugify(text) {
  const slug = text
    .toLowerCase()
    .replace(/&(?:amp|lt|gt|quot|#39);/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || 'section';
}

function uniqueSlug(text, used) {
  const base = slugify(text);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let index = 2;
  while (used.has(`${base}-${index}`)) index += 1;
  const slug = `${base}-${index}`;
  used.add(slug);
  return slug;
}

/** 去掉行内标记，得到纯文本（用于目录与摘要）。 */
function stripInline(escaped) {
  return escaped
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/[`*_]/g, '');
}

/** 在已转义文本上渲染强调与链接。 */
function renderEmphasis(segment) {
  return segment
    .replace(/\[([^\]\n]{1,120})\]\(([^)\s]{1,500})\)/g, (match, label, url) => (
      ALLOWED_PROTOCOL.test(url)
        ? `<a href="${url}" rel="noopener noreferrer nofollow" target="_blank">${label}</a>`
        : match
    ))
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
}

/** 行内渲染：先切出行内代码，代码内部不再解析其他标记。 */
function renderInline(escaped) {
  return escaped
    .split(/(`[^`\n]+`)/g)
    .map((part) => (
      part.length > 1 && part.startsWith('`') && part.endsWith('`')
        ? `<code>${part.slice(1, -1)}</code>`
        : renderEmphasis(part)
    ))
    .join('');
}

function isBlockStart(line) {
  return HEADING_RE.test(line) || HR_RE.test(line) || UL_RE.test(line) ||
    OL_RE.test(line) || QUOTE_RE.test(line);
}

/**
 * 渲染小说正文。
 * @param {string} markdown 原始文本
 * @returns {{ html: string, toc: Array<{ level: number, id: string, text: string }>, plain: string }}
 */
function renderNovelMarkdown(markdown) {
  const escaped = escapeHtml(markdown).replace(/\r\n?/g, '\n');
  const lines = escaped.split('\n');
  const html = [];
  const toc = [];
  const used = new Set();
  const plainParts = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      const level = heading[1].length;
      const text = stripInline(heading[2]);
      const id = uniqueSlug(text, used);
      toc.push({ level, id, text: unescapeForText(text) });
      html.push(`<h${level} id="${id}">${renderInline(heading[2])}</h${level}>`);
      plainParts.push(unescapeForText(text));
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      html.push('<hr class="scene-break" />');
      i += 1;
      continue;
    }

    const quote = line.match(QUOTE_RE);
    if (quote) {
      const buffer = [];
      while (i < lines.length) {
        const match = lines[i].match(QUOTE_RE);
        if (!match) break;
        buffer.push(match[1]);
        i += 1;
      }
      const body = buffer
        .join('\n')
        .split(/\n{2,}/)
        .map((block) => block.trim())
        .filter(Boolean)
        .map((block) => `<p>${renderInline(block.replace(/\n/g, ' '))}</p>`)
        .join('');
      html.push(`<blockquote>${body || '<p></p>'}</blockquote>`);
      plainParts.push(unescapeForText(stripInline(buffer.join(' '))));
      continue;
    }

    if (UL_RE.test(line) || OL_RE.test(line)) {
      const ordered = !UL_RE.test(line);
      const items = [];
      while (i < lines.length) {
        const match = ordered ? lines[i].match(OL_RE) : lines[i].match(UL_RE);
        if (!match) break;
        items.push(ordered ? match[2] : match[1]);
        i += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</${tag}>`);
      plainParts.push(unescapeForText(stripInline(items.join(' '))));
      continue;
    }

    // 普通段落：连续行合并，遇空行或块级起始行结束。
    const paragraph = [];
    while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i])) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    const joined = paragraph.join(' ');
    html.push(`<p>${renderInline(joined)}</p>`);
    plainParts.push(unescapeForText(stripInline(joined)));
  }

  return {
    html: html.join('\n'),
    toc,
    plain: plainParts.join('\n').trim()
  };
}

/** 把转义实体还原成文本，仅用于目录标题与摘要等非 HTML 输出场景。 */
function unescapeForText(value) {
  return String(value)
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

/** 从正文生成纯文本摘要。 */
function excerpt(markdown, maxChars = 120) {
  const { plain } = renderNovelMarkdown(markdown);
  const flat = plain.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length <= maxChars ? flat : `${chars.slice(0, maxChars).join('')}…`;
}

module.exports = { renderNovelMarkdown, excerpt, escapeHtml, slugify, unescapeForText };
