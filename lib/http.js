'use strict';

/** 路由层共用助手：错误包装、失败响应、通用取数。 */

const { clientKey } = require('./rate-limit');

/** 包裹 async 处理器，把 rejection 交给 Express 错误中间件。 */
function wrap(handler) {
  return (req, res, next) => {
    try {
      const result = handler(req, res, next);
      if (result && typeof result.catch === 'function') result.catch(next);
    } catch (error) {
      next(error);
    }
  };
}

function fail(res, status, message, code) {
  return res.status(status).json({ error: message, code });
}

function badRequest(res, message) {
  return fail(res, 400, message, 'BAD_REQUEST');
}

function notFound(res, message = '内容不存在或已下架') {
  return fail(res, 404, message, 'NOT_FOUND');
}

function forbidden(res, message = '没有执行该操作的权限') {
  return fail(res, 403, message, 'FORBIDDEN');
}

/**
 * 依次执行一组校验结果，第一个失败即返回错误。
 * @param {Array<[string, {ok:boolean, value?:any, error?:string}]>} entries
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
function collect(entries) {
  const value = {};
  for (const [key, result] of entries) {
    if (!result.ok) return { ok: false, error: result.error };
    value[key] = result.value;
  }
  return { ok: true, value };
}

/** 审计日志写入失败不影响主流程。 */
function audit(db, req, entry) {
  try {
    db.audit.record({
      actorId: req.auth?.user?.id || null,
      actorName: req.auth?.user?.username || '',
      ip: clientKey(req),
      ...entry
    });
  } catch (error) {
    console.error('[audit] 写入失败', error.message);
  }
}

/** 通知推送失败同样不阻塞主流程。 */
function notify(db, entry) {
  try {
    db.notifications.push(entry);
  } catch (error) {
    console.error('[notify] 写入失败', error.message);
  }
}

function isModerator(req) {
  return req.auth?.user?.role === 'admin' || req.auth?.user?.role === 'moderator';
}

/** 是否有权管理这本小说：作者本人或站点管理侧。 */
function canManageNovel(req, novel) {
  if (!req.auth) return false;
  if (isModerator(req)) return true;
  return novel.author_id === req.auth.user.id;
}

module.exports = { wrap, fail, badRequest, notFound, forbidden, collect, audit, notify, isModerator, canManageNovel };
