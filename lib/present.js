'use strict';

/**
 * 数据库行 -> API 响应的投影层。
 *
 * 集中在一处，保证同一实体在列表页、详情页、后台的字段命名一致，
 * 也确保内部字段（password_hash、reviewed_by 等）不会被顺手带出去。
 */

const { excerpt } = require('./markdown');

function coverUrl(filename) {
  return filename ? `/covers/${filename}` : '';
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    bio: row.bio || '',
    role: row.role,
    novelCount: Number(row.novel_count || 0),
    createdAt: row.created_at
  };
}

/** 当前登录者自己的资料，比公开资料多几项。 */
function selfUser(row, extra = {}) {
  if (!row) return null;
  return {
    ...publicUser(row),
    email: row.email || '',
    status: row.status,
    mustChangePassword: Boolean(row.must_change_password),
    commentCount: Number(row.comment_count || 0),
    lastLoginAt: row.last_login_at,
    ...extra
  };
}

/** 后台用户列表项。 */
function adminUser(row) {
  if (!row) return null;
  return {
    ...publicUser(row),
    // 后台看全量作品数；公开作者页只显示已过审作品数。
    novelCount: Number(row.novel_total ?? row.novel_count ?? 0),
    email: row.email || '',
    status: row.status,
    banReason: row.ban_reason || '',
    mustChangePassword: Boolean(row.must_change_password),
    commentCount: Number(row.comment_count || 0),
    lastLoginAt: row.last_login_at,
    updatedAt: row.updated_at
  };
}

function ratingAvg(row) {
  if (row.rating_avg !== undefined && row.rating_avg !== null) return Number(row.rating_avg);
  const count = Number(row.rating_count || 0);
  return count > 0 ? Number((Number(row.rating_sum || 0) / count).toFixed(2)) : 0;
}

/** 书库/列表卡片。 */
function novelCard(row, { tags = [] } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    synopsis: row.synopsis || '',
    excerpt: row.synopsis ? excerpt(row.synopsis, 90) : '',
    coverUrl: coverUrl(row.cover_filename),
    author: {
      username: row.author_username,
      displayName: row.pen_name || row.author_display_name || row.author_username
    },
    category: row.category_slug ? { name: row.category_name, slug: row.category_slug } : null,
    tags,
    serialStatus: row.serial_status,
    chapterCount: Number(row.chapter_count || 0),
    wordCount: Number(row.word_count || 0),
    viewCount: Number(row.view_count || 0),
    favoriteCount: Number(row.favorite_count || 0),
    commentCount: Number(row.comment_count || 0),
    ratingAvg: ratingAvg(row),
    ratingCount: Number(row.rating_count || 0),
    featured: Boolean(row.featured),
    publishedAt: row.published_at,
    lastChapterAt: row.last_chapter_at,
    updatedAt: row.updated_at,
    url: `/novel/${row.slug}`
  };
}

/** 详情页：卡片 + 审核态 + 访客个人状态。 */
function novelDetail(row, { tags = [], viewer = null, breakdown = null, chapters = null } = {}) {
  const card = novelCard(row, { tags });
  return {
    ...card,
    reviewStatus: row.review_status,
    reviewNote: row.review_note || '',
    createdAt: row.created_at,
    ratingBreakdown: breakdown,
    chapters,
    viewer: viewer && {
      favorited: Boolean(viewer.favorited),
      rating: viewer.rating ? Number(viewer.rating.score) : null,
      progress: viewer.progress
        ? {
          chapterId: viewer.progress.chapter_id,
          chapterIndex: Number(viewer.progress.chapter_index),
          chapterTitle: viewer.progress.chapter_title || '',
          percent: Number(viewer.progress.percent),
          updatedAt: viewer.progress.updated_at
        }
        : null,
      canEdit: Boolean(viewer.canEdit)
    }
  };
}

/** 创作中心里作者自己的作品条目。 */
function authorNovel(row, { tags = [] } = {}) {
  return {
    ...novelCard(row, { tags }),
    reviewStatus: row.review_status,
    reviewNote: row.review_note || '',
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    categoryId: row.category_id,
    penName: row.pen_name || ''
  };
}

/** 目录条目：不含正文。 */
function chapterListItem(row) {
  return {
    id: row.id,
    indexNo: Number(row.index_no),
    title: row.title,
    volumeTitle: row.volume_title || '',
    wordCount: Number(row.word_count || 0),
    viewCount: Number(row.view_count || 0),
    commentCount: Number(row.comment_count || 0),
    reviewStatus: row.review_status,
    reviewNote: row.review_note || '',
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
    novelTitle: row.novel_title,
    novelSlug: row.novel_slug,
    authorUsername: row.author_username
  };
}

/** 阅读页章节：含渲染后的 HTML。 */
function chapterContent(row, { html, toc = [], novel, neighbors = {} }) {
  return {
    id: row.id,
    novelId: row.novel_id,
    novelTitle: novel?.title,
    novelSlug: novel?.slug,
    authorUsername: novel?.author_username,
    indexNo: Number(row.index_no),
    title: row.title,
    volumeTitle: row.volume_title || '',
    contentHtml: html,
    authorNote: row.author_note || '',
    toc,
    wordCount: Number(row.word_count || 0),
    viewCount: Number(row.view_count || 0),
    commentCount: Number(row.comment_count || 0),
    reviewStatus: row.review_status,
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
    prev: neighbors.prev ? { id: neighbors.prev.id, indexNo: neighbors.prev.index_no, title: neighbors.prev.title } : null,
    next: neighbors.next ? { id: neighbors.next.id, indexNo: neighbors.next.index_no, title: neighbors.next.title } : null
  };
}

/** 作者编辑器里的章节（返回原始 Markdown 而非 HTML）。 */
function chapterDraft(row) {
  return {
    ...chapterListItem(row),
    content: row.content,
    authorNote: row.author_note || '',
    novelId: row.novel_id
  };
}

function comment(row, { canModerate = false } = {}) {
  return {
    id: row.id,
    novelId: row.novel_id,
    novelTitle: row.novel_title,
    novelSlug: row.novel_slug,
    chapterId: row.chapter_id,
    chapterTitle: row.chapter_title || '',
    chapterIndex: row.chapter_index ? Number(row.chapter_index) : null,
    parentId: row.parent_id,
    content: row.content,
    status: row.status,
    author: {
      id: row.user_id,
      username: row.username,
      displayName: row.display_name || row.username,
      role: row.user_role
    },
    flaggedWords: canModerate ? (row.flagged_words || '') : undefined,
    createdAt: row.created_at,
    replies: Array.isArray(row.replies) ? row.replies.map((reply) => comment(reply, { canModerate })) : undefined
  };
}

function shelfItem(row) {
  return {
    ...novelCard(row),
    favoritedAt: row.favorited_at,
    hasUpdate: row.has_update === 1,
    progress: row.progress_chapter_id
      ? {
        chapterId: row.progress_chapter_id,
        chapterIndex: Number(row.progress_chapter_index),
        chapterTitle: row.progress_chapter_title || '',
        percent: Number(row.progress_percent),
        updatedAt: row.progress_updated_at
      }
      : null
  };
}

function notification(row) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body || '',
    link: row.link || '',
    read: Boolean(row.read_at),
    createdAt: row.created_at
  };
}

function report(row, target = null) {
  return {
    id: row.id,
    targetType: row.target_type,
    targetId: row.target_id,
    target,
    reporter: row.reporter_username || '（已注销）',
    reason: row.reason,
    detail: row.detail || '',
    status: row.status,
    handler: row.handler_username || '',
    handleNote: row.handle_note || '',
    handledAt: row.handled_at,
    createdAt: row.created_at
  };
}

function auditEntry(row) {
  let detail = row.detail;
  try { detail = JSON.parse(row.detail); } catch { /* 非 JSON 时保留原字符串 */ }
  return {
    id: row.id,
    actor: row.actor_name || '（系统）',
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    detail,
    ip: row.ip,
    createdAt: row.created_at
  };
}

function category(row) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description || '',
    sortOrder: Number(row.sort_order || 0),
    novelCount: Number(row.novel_count || 0)
  };
}

/** 分页包装。 */
function paged({ items, total }, { page, pageSize }, mapper) {
  return {
    items: items.map(mapper),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize))
  };
}

module.exports = {
  coverUrl, publicUser, selfUser, adminUser, novelCard, novelDetail, authorNovel,
  chapterListItem, chapterContent, chapterDraft, comment, shelfItem, notification,
  report, auditEntry, category, paged, ratingAvg
};
