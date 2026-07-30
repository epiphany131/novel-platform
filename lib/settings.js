'use strict';

/**
 * 站点设置：白名单字段 + 类型归一化，避免把任意键写进数据库。
 */

const { cleanLine, cleanText, toBool, toInt } = require('./validate');

const MIN_COVER_SIZE = 64 * 1024;
const MAX_COVER_SIZE = 8 * 1024 * 1024;

const DEFAULTS = Object.freeze({
  siteName: '墨阅书斋',
  tagline: '在这里写下你的故事',
  description: '一个自托管的小说发布与阅读平台。',
  footerText: '',
  icpNumber: '',
  contactEmail: '',
  allowRegistration: true,
  autoGrantAuthor: true,
  requireNovelApproval: true,
  requireChapterApproval: false,
  allowComments: true,
  requireCommentApproval: false,
  allowRatings: true,
  coverMaxFileSize: 2 * 1024 * 1024,
  chapterMinWords: 100,
  chapterMaxChars: 60000,
  homeFeaturedLimit: 8,
  // 外部书源默认关闭：开启前部署方应确认目标源的授权与所在地法规。
  enableExternalSources: false
});

const FIELD_TYPES = {
  siteName: { kind: 'line', max: 40, required: true },
  tagline: { kind: 'line', max: 80 },
  description: { kind: 'text', max: 500 },
  footerText: { kind: 'text', max: 500 },
  icpNumber: { kind: 'line', max: 60 },
  contactEmail: { kind: 'line', max: 120 },
  allowRegistration: { kind: 'bool' },
  autoGrantAuthor: { kind: 'bool' },
  requireNovelApproval: { kind: 'bool' },
  requireChapterApproval: { kind: 'bool' },
  allowComments: { kind: 'bool' },
  requireCommentApproval: { kind: 'bool' },
  allowRatings: { kind: 'bool' },
  coverMaxFileSize: { kind: 'int', min: MIN_COVER_SIZE, max: MAX_COVER_SIZE },
  chapterMinWords: { kind: 'int', min: 0, max: 5000 },
  chapterMaxChars: { kind: 'int', min: 1000, max: 200000 },
  homeFeaturedLimit: { kind: 'int', min: 4, max: 24 },
  enableExternalSources: { kind: 'bool' }
};

function coerce(key, value, fallback) {
  const type = FIELD_TYPES[key];
  if (!type) return { ok: false, error: `未知设置项：${key}` };
  switch (type.kind) {
    case 'bool':
      return { ok: true, value: toBool(value, fallback) };
    case 'int': {
      const parsed = toInt(value, { min: type.min, max: type.max });
      if (parsed === null) {
        return { ok: false, error: `${key} 需为 ${type.min} 到 ${type.max} 之间的整数` };
      }
      return { ok: true, value: parsed };
    }
    case 'line': {
      const cleaned = cleanLine(value);
      if (type.required && !cleaned) return { ok: false, error: `${key} 不能为空` };
      if ([...cleaned].length > type.max) return { ok: false, error: `${key} 不能超过 ${type.max} 个字符` };
      return { ok: true, value: cleaned };
    }
    case 'text': {
      const cleaned = cleanText(value);
      if ([...cleaned].length > type.max) return { ok: false, error: `${key} 不能超过 ${type.max} 个字符` };
      return { ok: true, value: cleaned };
    }
    default:
      return { ok: false, error: `未知设置类型：${key}` };
  }
}

/** 把任意来源（数据库 JSON、环境变量）归一化成完整设置对象。 */
function normalizeSettings(raw = {}, env = process.env) {
  const base = { ...DEFAULTS };
  const envCover = toInt(env.COVER_MAX_FILE_SIZE, { min: MIN_COVER_SIZE, max: MAX_COVER_SIZE });
  if (envCover !== null) base.coverMaxFileSize = envCover;
  if (env.SITE_NAME) {
    const name = cleanLine(env.SITE_NAME);
    if (name) base.siteName = name.slice(0, 40);
  }
  if (env.ALLOW_REGISTRATION !== undefined) {
    base.allowRegistration = toBool(env.ALLOW_REGISTRATION, base.allowRegistration);
  }

  const source = raw && typeof raw === 'object' ? raw : {};
  for (const key of Object.keys(FIELD_TYPES)) {
    if (!(key in source)) continue;
    const result = coerce(key, source[key], base[key]);
    if (result.ok) base[key] = result.value;
  }
  return base;
}

/**
 * 应用一批修改。
 * @returns {{ ok: boolean, value?: object, error?: string }}
 */
function patchSettings(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: '请求体格式不正确' };
  }
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in FIELD_TYPES)) return { ok: false, error: `不支持的设置项：${key}` };
    const result = coerce(key, value, current[key]);
    if (!result.ok) return result;
    next[key] = result.value;
  }
  return { ok: true, value: next };
}

/** 对外暴露给匿名访客的设置子集。 */
function publicSettings(settings, extra = {}) {
  return {
    siteName: settings.siteName,
    tagline: settings.tagline,
    description: settings.description,
    footerText: settings.footerText,
    icpNumber: settings.icpNumber,
    contactEmail: settings.contactEmail,
    allowRegistration: settings.allowRegistration,
    allowComments: settings.allowComments,
    allowRatings: settings.allowRatings,
    coverMaxFileSize: settings.coverMaxFileSize,
    chapterMinWords: settings.chapterMinWords,
    chapterMaxChars: settings.chapterMaxChars,
    // 前端靠它决定是否显示「书源」入口。
    enableExternalSources: settings.enableExternalSources,
    ...extra
  };
}

module.exports = {
  DEFAULTS,
  FIELD_TYPES,
  normalizeSettings,
  patchSettings,
  publicSettings,
  MIN_COVER_SIZE,
  MAX_COVER_SIZE
};
