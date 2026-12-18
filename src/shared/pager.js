/** List filtering and paging, shared by popup and side panel so both do not duplicate edge-case logic. */

export function filterList(list, query, textOf = (item) => String(item)) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list.slice();
  return list.filter((item) => String(textOf(item) || '').toLowerCase().includes(q));
}

export function pageOf(list, page, pageSize) {
  const size = Math.max(1, Math.floor(Number(pageSize) || 1));
  const total = list.length;
  const pages = Math.ceil(total / size);
  const current = pages ? Math.min(Math.max(1, Math.floor(Number(page) || 1)), pages) : 1;
  const start = (current - 1) * size;
  return {
    items: list.slice(start, start + size),
    page: current,
    pages,
    total,
    start: total ? start + 1 : 0,
    end: Math.min(total, start + size),
  };
}

/**
 * 第 index 条记录落在第几页（index < 0 时返回 1）。
 *
 * 用来"打开就翻到当前那条所在页"：当前快照 / 当前容器排在第 2 页，
 * 默认停在第 1 页会让人以为它丢了。
 */
export function pageForIndex(index, pageSize) {
  const size = Math.max(1, Math.floor(Number(pageSize) || 1));
  return index < 0 ? 1 : Math.floor(index / size) + 1;
}
