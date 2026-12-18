/**
 * "Bring in" first asks how to bring it, shared by popup and side panel.
 *
 * Both options count as "open"; the difference is whether the signed-in state comes
 * along:
 *   - Open URL only: open it as the target container currently is (its own cookies,
 *     storage and snapshot pointer stay untouched);
 *   - Bring current state: move the current container's state for this domain
 *     (cookies plus local storage) over, then open the page.
 *
 * "Bring current state" is not "bring snapshot": it moves the state as it is right
 * now, not a stored snapshot. The current container may have no snapshots at all,
 * and the target container does not become "using" one. So there is nothing to
 * choose, which is exactly why it is less work than switching container, switching
 * snapshot and coming back.
 *
 * The menu has two rows, each one action: `Open URL only` / `Bring current state`.
 * Earlier versions put the container name into the sentence (`Open URL only in
 * Container 1`), a dozen words per row reading "where, what". But the menu pops up
 * attached to that container's card, so the name is already known; repeating it
 * just copies the context again. The container name stays in `ariaLabel`, so screen
 * readers still know which container is being used.
 *
 * There is no "Cancel" either: clicking outside, pressing Esc or clicking the button
 * again all cancel. A cancel row would list "how to exit" as an action and bury the
 * two real choices among three rows.
 *
 * When there is no current container (for example the page is in no container), the
 * "Bring current state" option is not offered: there is nothing to move, and it
 * would only fail when clicked.
 *
 * This module only asks; it does not send OPEN_IN_SESSION. Sending messages needs
 * button busy states and error toasts, which belong to each page (and the buttons
 * look different in popup and side panel).
 *
 * Returns `{ carryState, message }`; returns null when the user cancels.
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
