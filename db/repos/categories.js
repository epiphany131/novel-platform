'use strict';

const { uuid, nowIso } = require('../util');

module.exports = function createCategories({ db }) {
  function list() {
    return db.prepare(`
      SELECT c.*, (
        SELECT COUNT(*) FROM novels n
        WHERE n.category_id = c.id AND n.review_status = 'approved'
      ) AS novel_count
      FROM categories c ORDER BY c.sort_order, c.created_at
    `).all();
  }

  function findById(id) {
    if (typeof id !== 'string' || !id) return null;
    return db.prepare('SELECT * FROM categories WHERE id = ?').get(id) || null;
  }

  function findBySlug(slug) {
    if (typeof slug !== 'string' || !slug) return null;
    return db.prepare('SELECT * FROM categories WHERE slug = ?').get(slug) || null;
  }

  function create({ name, slug, description = '', sortOrder = 0 }) {
    const id = uuid();
    db.prepare(`
      INSERT INTO categories (id, name, slug, description, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, name, slug, description, sortOrder, nowIso());
    return findById(id);
  }

  function update(id, { name, slug, description, sortOrder }) {
    const fields = [];
    const params = { id };
    if (name !== undefined) { fields.push('name = :name'); params.name = name; }
    if (slug !== undefined) { fields.push('slug = :slug'); params.slug = slug; }
    if (description !== undefined) { fields.push('description = :description'); params.description = description; }
    if (sortOrder !== undefined) { fields.push('sort_order = :sort_order'); params.sort_order = sortOrder; }
    if (fields.length === 0) return findById(id);
    db.prepare(`UPDATE categories SET ${fields.join(', ')} WHERE id = :id`).run(params);
    return findById(id);
  }

  /** 删除分类：外键 ON DELETE SET NULL 会把相关小说的分类置空。 */
  function remove(id) {
    return db.prepare('DELETE FROM categories WHERE id = ?').run(id).changes > 0;
  }

  return { list, findById, findBySlug, create, update, remove };
};
