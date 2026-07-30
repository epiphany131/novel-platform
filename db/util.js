'use strict';

/** 仓储层共用的小工具。 */

const { randomUUID } = require('node:crypto');

function uuid() {
  return randomUUID();
}

function nowIso() {
  return new Date().toISOString();
}

/** node:sqlite 不接受 JS 布尔绑定，统一转 0/1。 */
function int(value) {
  return value ? 1 : 0;
}

/** 读出时把 0/1 转回布尔。 */
function bool(value) {
  return value === 1 || value === true;
}

/** 把 undefined 归一成 null，否则 node:sqlite 会抛绑定错误。 */
function nullable(value) {
  return value === undefined ? null : value;
}

/** 今日日期键（UTC），用于日粒度统计表。 */
function today() {
  return nowIso().slice(0, 10);
}

/**
 * 构造 IN (?, ?, ?) 占位符。空数组返回 null，调用方需据此跳过查询。
 */
function placeholders(list) {
  return list.length === 0 ? null : list.map(() => '?').join(', ');
}

module.exports = { uuid, nowIso, int, bool, nullable, today, placeholders };
