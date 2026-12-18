import { test } from 'node:test';
import assert from 'node:assert/strict';

import { filterList, pageOf, pageForIndex } from '../src/shared/pager.js';

test('列表筛选：忽略大小写与首尾空格，空查询返回副本', () => {
  const list = [
    { name: 'Work', email: 'a@example.com' },
    { name: '个人', email: 'me@example.org' },
  ];
  const pick = (x) => `${x.name} ${x.email}`;

  assert.deepEqual(filterList(list, ' work ', pick), [list[0]]);
  assert.deepEqual(filterList(list, 'EXAMPLE.ORG', pick), [list[1]]);
  const copy = filterList(list, '', pick);
  assert.deepEqual(copy, list);
  assert.notEqual(copy, list);
});

test('分页：页数、越界回正与空列表', () => {
  const list = Array.from({ length: 7 }, (_, i) => i + 1);

  const first = pageOf(list, 1, 6);
  assert.deepEqual(first.items, [1, 2, 3, 4, 5, 6]);
  assert.equal(first.pages, 2);
  assert.equal(first.page, 1);

  const second = pageOf(list, 99, 6);
  assert.deepEqual(second.items, [7]);
  assert.equal(second.page, 2);

  const empty = pageOf([], 4, 6);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.pages, 0);
  assert.equal(empty.page, 1);
});

test('pageForIndex：第 n 条记录落在第几页（找不到时回第 1 页）', () => {
  // 每页 5 个：0-4 → 第 1 页，5-9 → 第 2 页
  assert.equal(pageForIndex(0, 5), 1);
  assert.equal(pageForIndex(4, 5), 1);
  assert.equal(pageForIndex(5, 5), 2);
  assert.equal(pageForIndex(12, 5), 3);

  // 找不到（-1）时不能算出 0 或负数 —— 页码必须回落到 1
  assert.equal(pageForIndex(-1, 5), 1);
  // 页大小非法时按 1 处理，别除出 Infinity
  assert.equal(pageForIndex(3, 0), 4);
});
