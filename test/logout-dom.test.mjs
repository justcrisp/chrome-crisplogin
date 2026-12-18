/**
 * 「登出」必须点**一下**就展开 —— 钉住那个"要点两下才有反应"的成因。
 *
 * 现象：popup 里点「登出」没有任何反应，第二下才弹开两个选项。
 *
 * 成因（三个条件凑在一起才发作，所以很难靠肉眼归因）：
 *   1. 按钮里套着一个 `<span data-i18n="site.logout">`，点下去时 `e.target`
 *      是那个 span；
 *   2. 展开时 `btn.textContent = '取消'` 把 span 从文档里摘掉 —— 事件继续冒泡，
 *      但 `e.target` 已经是个孤儿节点；
 *   3. 「点别处收起」的监听器在冒泡阶段问 `#acct.contains(e.target)`，
 *      对脱离文档的节点恒为 false → 刚展开就被**同一次点击**收起。
 *   第二次点击的 target 是按钮本身（文字节点不会成为事件目标），
 *   `contains()` 才为 true，于是"第二下才灵"。
 *
 * 两条修法都钉在这里，任何一条被改回去，这个 bug 就会回来：
 *   A. 按钮上的文案直接写在按钮上，不再有会被摘掉的子节点；
 *   B. 收起判定在**捕获阶段**取样（那时 DOM 还没被改），
 *      并且用 `closest('#acct')` 判断归属，不依赖"目标节点还挂在树上"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

/** 抠出某个 id 的 <button …> 开标签（到第一个 `>` 为止）。 */
function buttonTag(html, id) {
  const at = html.indexOf(`id="${id}"`);
  assert.ok(at > 0, `找不到 id="${id}" 的按钮`);
  const start = html.lastIndexOf('<button', at);
  const end = html.indexOf('>', at);
  return html.slice(start, end + 1);
}

for (const page of ['src/popup/popup.html', 'src/sidepanel/sidepanel.html']) {
  test(`${page}：登出按钮的文案写在按钮自己身上（没有会被摘掉的子节点）`, () => {
    const html = read(page);
    const tag = buttonTag(html, 'logout');
    assert.match(tag, /data-i18n="site\.logout"/, '按钮上要直接挂 data-i18n');

    /* 按钮与 </button> 之间只能是空白：出现任何元素都会在展开时被 textContent
       抹掉，那正是"点了没反应"的起点 */
    const openEnd = html.indexOf(tag) + tag.length;
    const closeAt = html.indexOf('</button>', openEnd);
    const inner = html.slice(openEnd, closeAt).trim();
    assert.equal(inner, '', `登出按钮里不该有子节点，现在是：${inner}`);
  });

  test(`${page}：点别处收起是在捕获阶段判定归属`, () => {
    const js = read(page.replace(/\.html$/, '.js'));

    /* 捕获阶段 = addEventListener 的第三个参数是 true */
    const cap = js.match(/addEventListener\(\s*\n?\s*'click',[\s\S]{0,320}?,\s*\n?\s*true\s*\n?\s*\)/);
    assert.ok(cap, '收起判定必须在捕获阶段注册（第三参数 true）');
    assert.match(cap[0], /closest\(\s*'#acct'\s*\)/, '捕获阶段要记下这一下点的是不是账号卡');

    /* 冒泡阶段不许再出现 contains(e.target) 这种"看目标还在不在树上"的写法 */
    assert.ok(
      !/if\s*\(logoutOpen\s*&&\s*!\$\('acct'\)\.contains\(e\.target\)\)/.test(js),
      '冒泡阶段的 contains(e.target) 判定会把"点开"当成"点外面"，必须用捕获阶段的标记'
    );
  });
}
