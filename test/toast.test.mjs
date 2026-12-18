/**
 * 提示条（toast）—— 现在要能带一个**动作**。
 *
 * 起因：PRO 功能被点到时只说「这是 PRO 功能。」，用户得自己去翻设置页
 * （那里有九个分组）。带一个「我去激活」直接落到授权那一栏，这句话才有后续。
 *
 * 三件容易写错、界面上又只表现为"点了没反应"的事：
 *   1. 动作按钮是**复用**同一个节点 —— 累加监听器的话，第 3 次提示会连着
 *      执行前两次的动作；
 *   2. 提示条本身 `pointer-events: none`（不然挡住底下刚点过的按钮），
 *      动作按钮必须自己把事件收回来（CSS 那条，这里只钉 DOM 行为）；
 *   3. 点完动作要收起提示，否则它会挂在那儿直到计时器到点。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

/* ---------------------------------------------------------------- 极简 DOM */

function installFakeDom() {
  const make = (tag) => {
    const node = {
      tagName: tag,
      children: [],
      textContent: '',
      className: '',
      type: '',
      onclick: null,
      classList: {
        set: new Set(),
        add(c) {
          this.set.add(c);
        },
        remove(c) {
          this.set.delete(c);
        },
        contains(c) {
          return this.set.has(c);
        },
        toggle(c, on) {
          if (on) this.set.add(c);
          else this.set.delete(c);
        },
      },
      append(...kids) {
        for (const k of kids) this.children.push(k);
      },
    };
    return node;
  };
  globalThis.document = { createElement: make };
  return make;
}

const { createToast } = await import('../src/shared/toast.js');

const parts = (el) => ({
  text: el.children.find((c) => c.className === 'toast-t'),
  act: el.children.find((c) => c.className.includes('toast-act')),
});

/* ------------------------------------------------------------------ 用例 */

test('普通提示：只有文案，动作按钮是藏着的', () => {
  installFakeDom();
  const el = installFakeDom()('div');
  const toast = createToast(el, { duration: 10, actionDuration: 10 });

  toast('已保存');
  const { text, act } = parts(el);
  assert.equal(text.textContent, '已保存');
  assert.equal(el.classList.contains('show'), true);
  assert.equal(el.classList.contains('err'), false);
  assert.equal(act.classList.contains('hidden'), true, '没有动作时不该露出来');
});

test('错误提示：底色走 err 那档', () => {
  installFakeDom();
  const el = installFakeDom()('div');
  const toast = createToast(el, { duration: 10, actionDuration: 10 });

  toast('出错了', true);
  assert.equal(el.classList.contains('err'), true);
});

test('带动作：按钮显示，点一下执行并收起', () => {
  installFakeDom();
  const el = installFakeDom()('div');
  const toast = createToast(el, { duration: 10, actionDuration: 10 });

  let hit = 0;
  toast('这是 PRO 功能。', true, { label: '我去激活', run: () => (hit += 1) });

  const { act } = parts(el);
  assert.equal(act.textContent, '我去激活');
  assert.equal(act.classList.contains('hidden'), false);

  act.onclick();
  assert.equal(hit, 1, '点一下执行一次');
  assert.equal(el.classList.contains('show'), false, '点完要收起来');
});

test('按钮是复用的：换一条提示不会把上一次的动作一起执行', () => {
  installFakeDom();
  const el = installFakeDom()('div');
  const toast = createToast(el, { duration: 10, actionDuration: 10 });

  const calls = [];
  toast('第一次', true, { label: 'A', run: () => calls.push('a') });
  toast('第二次', true, { label: 'B', run: () => calls.push('b') });

  const { act } = parts(el);
  assert.equal(act.textContent, 'B', '文案要跟着换');
  act.onclick();
  assert.deepEqual(calls, ['b'], '只执行最后一次挂上去的那个动作');
});

test('再发一条不带动作的提示：按钮收起，旧动作也不能再被触发', () => {
  installFakeDom();
  const el = installFakeDom()('div');
  const toast = createToast(el, { duration: 10, actionDuration: 10 });

  let hit = 0;
  toast('带动作', true, { label: 'A', run: () => (hit += 1) });
  toast('不带动作');

  const { act } = parts(el);
  assert.equal(act.classList.contains('hidden'), true);
  assert.equal(act.onclick, null, '旧的处理器要摘掉');
  assert.equal(hit, 0);
});
