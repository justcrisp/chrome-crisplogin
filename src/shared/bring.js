/**
 * 「带入」先问一句怎么带 —— popup 与侧边栏共用。
 *
 * 两项都算"打开"，区别只在带不带登录态：
 *   - 仅打开网址：用目标容器现在的样子打开（它自己的 cookie / 存储 / 快照指针，都不动）；
 *   - 带上当前状态：把**当前容器**在这个域上的状态（cookie + 本地存储）搬过去，再打开这一页。
 *
 * 「带上当前状态」不是「带快照」：搬的是此刻的样子，不是某一条存下来的快照 ——
 * 当前容器可能一条快照都没有，目标容器也不会因此"使用中"哪一条。所以不需要选，
 * 也没得选；这正是它比"先切容器再切快照再找回来"省事的地方。
 *
 * 菜单只有两行，每行都是**一个动作**：`仅打开网址` / `带上当前状态`。
 * 以前把容器名写进句子里（`在 容器1 仅打开网址`），一行十几个字，读的是
 * "在哪儿、做什么"两件事；而菜单本来就贴在**那个容器**的卡片上弹出来，
 * 名字是已知的 —— 写进句子只是把上下文又抄了一遍。容器名留给 `ariaLabel`，
 * 读屏仍然知道这是往哪个容器带。
 *
 * 也**不放「取消」**：点外面、按 Esc、再点一次那颗按钮都是取消，菜单里再写一行
 * 只是把"怎么退出"当成一个动作列出来，反而让真正要选的两项混在三行里。
 *
 * 没有当前容器（比如这一页不在任何容器里）时不给「带上当前状态」：没东西可搬，
 * 留着它只会点了报错。
 *
 * 这里只负责"问"，不负责发 OPEN_IN_SESSION：发消息要配按钮忙碌态、出错要 toast，
 * 那是各个页面自己的事（popup 和侧边栏的按钮形态也不一样）。
 *
 * 返回 `{ carryState, message }`；用户取消返回 null。
 */
import { openMenu } from './menu.js';
import { t } from './i18n.js';

export async function chooseBringMode({ anchor, session, from }) {
  // 同一个容器之间"带状态"没有意义，入口本来也不该出现；真出现了就当作没有源。
  const source = from && from.id !== session.id ? from : null;

  // 这一层**不配图标**：图标只给「⋮」那一层（那是"点哪个动作"），
  // 这里是同一个动作的两种做法，配两个不同的图标反而像两件不同的事。
  const items = [{ value: 'plain', label: t('bring.plain') }];
  // 有东西可搬才给这一项：名字写得再清楚，点了报错也是白搭。
  // 「带状态」是 PRO —— 但这一项**照常显示**（用户得先看见才知道有这回事），
  // 点下去由页面那道闸门说明，所以这里只负责挂那个 PRO 标注。
  if (source) items.push({ value: 'state', label: t('bring.withState'), pro: true });

  const mode = await openMenu(anchor, {
    ariaLabel: t('bring.aria', { name: session.name }),
    items,
  });

  if (!mode) return null;
  if (mode === 'state') {
    return {
      carryState: true,
      message: t('bring.doneState', { name: session.name }),
    };
  }
  return { carryState: false, message: t('bring.donePlain', { name: session.name }) };
}
