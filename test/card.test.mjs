/**
 * 容器卡片上的动作排布 —— 纯函数，不碰 DOM。
 *
 * 规则只有两条，但两条都容易写歪，而写歪的表现都很安静（"少了一个按钮"）：
 *   1. 一行最多 3 个图标，第 4 个开始进「⋮」；
 *   2. 顺序就是优先级：编辑、删除、复制、带入、站点、颜色。
 *
 * 「站点」排在最后：它展开的是一个列表，不是一个动作，本来也最适合待在菜单里。
 * 「颜色」排在它后面：改色是低频动作，而且它在菜单里那一列画的是**色块**
 * （当前颜色），本来就不是一个图标按钮的形状。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { planCardActions, CARD_ACTION_LIMIT, CARD_ACTION_PRIORITY } from '../src/shared/session-card.js';

test('卡片动作：最多 3 个露在外面，其余进「⋮」', () => {
  const plan = planCardActions({ canBring: true, hasSites: true });
  assert.equal(CARD_ACTION_LIMIT, 3);
  assert.deepEqual(plan.shown, ['edit', 'remove', 'copy']);
  assert.deepEqual(plan.overflow, ['bring', 'sites']);
});

test('卡片动作：优先级就是编辑、删除、复制、带入、站点、颜色', () => {
  assert.deepEqual(CARD_ACTION_PRIORITY, ['edit', 'remove', 'copy', 'bring', 'sites', 'color']);
  // 全都有的时候，露出来的三个必须是这三项 —— 换成别的顺序，用户最常用的
  // 「编辑」就会被挤进菜单里
  assert.deepEqual(planCardActions({ canBring: true, canColor: true }).shown, [
    'edit',
    'remove',
    'copy',
  ]);
  assert.deepEqual(planCardActions({ canBring: true, canColor: true }).overflow, [
    'bring',
    'sites',
    'color',
  ]);
});

test('卡片动作：当前容器没有「带入」（带不进来自己）', () => {
  const plan = planCardActions({ canBring: false, hasSites: true });
  assert.deepEqual(plan.shown, ['edit', 'remove', 'copy']);
  assert.deepEqual(plan.overflow, ['sites']);
});

test('卡片动作：没有站点入口时，非当前容器只剩 4 个动作', () => {
  const plan = planCardActions({ canBring: true, hasSites: false });
  assert.deepEqual(plan.shown, ['edit', 'remove', 'copy']);
  assert.deepEqual(plan.overflow, ['bring']);
});

test('卡片动作：动作不超过 3 个时不出「⋮」', () => {
  const plan = planCardActions({ canBring: false, hasSites: false });
  assert.deepEqual(plan.shown, ['edit', 'remove', 'copy']);
  assert.deepEqual(plan.overflow, [], '没有第 4 项就不该出现「更多」');
});

test('卡片动作：limit 是 0 / 负数时全部进菜单，不抛错', () => {
  assert.deepEqual(planCardActions({ limit: 0 }).shown, []);
  assert.equal(planCardActions({ limit: 0 }).overflow.length, 4);
  assert.deepEqual(planCardActions({ limit: -1 }).shown, []);
});
