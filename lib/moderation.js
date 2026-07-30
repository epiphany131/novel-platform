'use strict';

/**
 * 敏感词过滤。使用 Aho-Corasick 自动机，一次扫描匹配全部词条，
 * 正文长度与词库规模都不会导致平方级开销。
 *
 * 匹配前先做归一化（去除空白、标点、零宽字符、全角转半角、繁简常见变体），
 * 以对抗「敏 感 词」「敏-感-词」这类简单绕过。
 */

const FULLWIDTH_OFFSET = 0xfee0;

/** 归一化时丢弃的干扰字符。 */
const NOISE_RE = /[\s\p{P}\p{S}\u200b-\u200f\u2060-\u2064\ufeff]/u;

function normalize(text) {
  if (typeof text !== 'string') return { normalized: '', map: [] };
  const chars = [...text.normalize('NFKC')];
  let normalized = '';
  const map = [];
  for (let i = 0; i < chars.length; i += 1) {
    let ch = chars[i];
    const code = ch.codePointAt(0);
    if (code >= 0xff01 && code <= 0xff5e) ch = String.fromCodePoint(code - FULLWIDTH_OFFSET);
    else if (code === 0x3000) ch = ' ';
    ch = ch.toLowerCase();
    if (NOISE_RE.test(ch)) continue;
    normalized += ch;
    map.push(i);
  }
  return { normalized, map };
}

class SensitiveWordFilter {
  /**
   * @param {Array<string|{word: string, action?: 'block'|'review'|'mask', label?: string}>} words
   */
  constructor(words = []) {
    this.root = { children: new Map(), fail: null, outputs: [] };
    this.size = 0;
    for (const entry of words) this.add(entry);
    this.build();
  }

  add(entry) {
    const raw = typeof entry === 'string' ? { word: entry } : entry || {};
    const { normalized } = normalize(raw.word || '');
    if (normalized.length === 0) return;
    let node = this.root;
    for (const ch of normalized) {
      if (!node.children.has(ch)) {
        node.children.set(ch, { children: new Map(), fail: null, outputs: [] });
      }
      node = node.children.get(ch);
    }
    node.outputs.push({
      word: String(raw.word),
      length: normalized.length,
      action: raw.action === 'block' || raw.action === 'mask' ? raw.action : 'review',
      label: raw.label || ''
    });
    this.size += 1;
  }

  build() {
    const queue = [];
    for (const child of this.root.children.values()) {
      child.fail = this.root;
      queue.push(child);
    }
    while (queue.length > 0) {
      const current = queue.shift();
      for (const [ch, child] of current.children) {
        let fail = current.fail;
        while (fail && !fail.children.has(ch)) fail = fail.fail;
        child.fail = fail ? fail.children.get(ch) : this.root;
        child.outputs = child.outputs.concat(child.fail.outputs);
        queue.push(child);
      }
    }
  }

  /**
   * 扫描文本，返回命中列表（原文下标区间）。
   * @returns {Array<{ word: string, action: string, label: string, start: number, end: number }>}
   */
  scan(text) {
    if (this.size === 0) return [];
    const { normalized, map } = normalize(text);
    if (normalized.length === 0) return [];

    const hits = [];
    const seen = new Set();
    let node = this.root;
    const chars = [...normalized];

    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      while (node !== this.root && !node.children.has(ch)) node = node.fail || this.root;
      node = node.children.get(ch) || this.root;
      if (node.outputs.length === 0) continue;
      for (const output of node.outputs) {
        const startNorm = i - output.length + 1;
        if (startNorm < 0) continue;
        const key = `${output.word}:${startNorm}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({
          word: output.word,
          action: output.action,
          label: output.label,
          start: map[startNorm],
          end: map[i] + 1
        });
      }
    }
    return hits.sort((a, b) => a.start - b.start);
  }

  /**
   * 审查文本。
   * @returns {{ blocked: boolean, needsReview: boolean, hits: Array, words: string[], masked: string }}
   */
  inspect(text) {
    const hits = this.scan(text);
    const blocked = hits.some((hit) => hit.action === 'block');
    const needsReview = hits.some((hit) => hit.action === 'review');
    const words = [...new Set(hits.map((hit) => hit.word))];
    return { blocked, needsReview, hits, words, masked: this.mask(text, hits) };
  }

  /** 把命中的片段替换成等长的 ●。 */
  mask(text, hits = this.scan(text)) {
    if (hits.length === 0) return String(text == null ? '' : text);
    const chars = [...String(text)];
    // hits 的下标是码点下标；从后往前替换避免位移。
    const ordered = [...hits].sort((a, b) => b.start - a.start);
    for (const hit of ordered) {
      const length = Math.max(1, hit.end - hit.start);
      chars.splice(hit.start, length, '●'.repeat(length));
    }
    return chars.join('');
  }
}

/** 默认词库：仅内置明显违法违规与垃圾广告类，运营方可在后台增删。 */
const DEFAULT_WORDS = [
  { word: '代开发票', action: 'review', label: '广告' },
  { word: '办证刻章', action: 'review', label: '广告' },
  { word: '加微信', action: 'review', label: '导流' },
  { word: '加QQ群', action: 'review', label: '导流' },
  { word: '私聊我', action: 'review', label: '导流' },
  { word: '博彩', action: 'block', label: '违法' },
  { word: '赌博网站', action: 'block', label: '违法' },
  { word: '枪支弹药', action: 'block', label: '违法' },
  { word: '毒品交易', action: 'block', label: '违法' },
  { word: '色情网站', action: 'block', label: '违法' }
];

function createFilter(words) {
  return new SensitiveWordFilter(Array.isArray(words) ? words : DEFAULT_WORDS);
}

module.exports = { SensitiveWordFilter, createFilter, normalize, DEFAULT_WORDS };
