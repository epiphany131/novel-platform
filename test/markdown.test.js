'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { renderNovelMarkdown, excerpt, escapeHtml, slugify } = require('../lib/markdown');

test('Markdown 渲染受控结构、目录和行内格式', () => {
  const source = [
    '## 第一幕 **归来**',
    '',
    '普通 *斜体*、**粗体**、~~删除~~ 与 `code *literal*`。',
    '',
    '> 引用一',
    '> 引用二',
    '',
    '- 条目一',
    '- 条目二',
    '',
    '---'
  ].join('\n');
  const rendered = renderNovelMarkdown(source);

  assert.match(rendered.html, /<h2 id="第一幕-归来">第一幕 <strong>归来<\/strong><\/h2>/);
  assert.match(rendered.html, /<em>斜体<\/em>/);
  assert.match(rendered.html, /<code>code \*literal\*<\/code>/);
  assert.match(rendered.html, /<blockquote><p>引用一 引用二<\/p><\/blockquote>/);
  assert.match(rendered.html, /<ul><li>条目一<\/li><li>条目二<\/li><\/ul>/);
  assert.match(rendered.html, /<hr class="scene-break" \/>/);
  assert.deepEqual(rendered.toc, [{ level: 2, id: '第一幕-归来', text: '第一幕 归来' }]);
  assert.match(rendered.plain, /普通 斜体、粗体、删除/);
});

test('Markdown 对原始 HTML、属性与实体注入进行转义', () => {
  const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>&lt;svg onload=alert(3)&gt;';
  const rendered = renderNovelMarkdown(payload);

  assert.doesNotMatch(rendered.html, /<(?:script|img|svg)\b/i);
  assert.doesNotMatch(rendered.html, /onerror="/i);
  assert.match(rendered.html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(rendered.html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.match(rendered.html, /&amp;lt;svg onload=alert\(3\)&amp;gt;/);
  assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
});

test('Markdown 链接只允许 HTTP、HTTPS 和 mailto 协议', () => {
  const source = [
    '[安全](https://example.com/a?x=1&y=2)',
    '[邮件](mailto:test@example.com)',
    '[脚本](javascript:alert(1))',
    '[数据](data:text/html;base64,WA==)',
    '[协议相对](//evil.example/path)'
  ].join(' ');
  const { html } = renderNovelMarkdown(source);

  assert.match(html, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2" rel="noopener noreferrer nofollow" target="_blank">安全<\/a>/);
  assert.match(html, /<a href="mailto:test@example\.com"[^>]*>邮件<\/a>/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /href="data:/i);
  assert.doesNotMatch(html, /href="\/\//i);
  assert.match(html, /\[脚本\]\(javascript:alert\(1\)\)/);
});

test('重复标题生成唯一且稳定的锚点，摘要按 Unicode 码点截断', () => {
  const rendered = renderNovelMarkdown('## 同名\n\n## 同名\n\n## !!!');
  assert.deepEqual(rendered.toc.map((entry) => entry.id), ['同名', '同名-2', 'section']);
  assert.equal(slugify('  Hello，世界！  '), 'hello世界');
  assert.equal(excerpt('甲乙丙丁戊', 3), '甲乙丙…');
  assert.equal(excerpt('😀甲乙', 2), '😀甲…');
});
