/**
 * A self-dismissing message, shared by popup / side panel / options page.
 *
 * Why one shared module: a toast may now carry an **action** (when a PRO feature is
 * clicked, "This is a PRO feature." needs an "Activate" next to it). If all three
 * pages wrote their own, DOM structure, timers and "does clicking the action dismiss
 * it" would have three implementations, and one change would drift in two places.
 *
 * Structure (built on first call, so the HTML needs no empty shell in three pages):
 *   <div class="toast">
 *     <span class="toast-t">text</span>
 *     <button class="toast-act">action</button>
 *   </div>
 *
 * ⚠ `.toast` is `pointer-events: none` (otherwise it blocks the button underneath),
 *   so the action button must enable pointer-events itself (see `.toast-act` in
 *   ui.css).
 *
 * Toasts with an action stay longer: 3.6 seconds is enough to read a sentence, not
 * enough to read, decide and move over to click.
 */
export function createToast(el, { duration = 3600, actionDuration = 8000 } = {}) {
  if (!el) return () => {};
  let timer = null;
  let textNode = null;
  let actBtn = null;

  function build() {
    if (actBtn) return;
    el.textContent = '';
    textNode = document.createElement('span');
    textNode.className = 'toast-t';
    actBtn = document.createElement('button');
    actBtn.type = 'button';
    actBtn.className = 'toast-act hidden';
    el.append(textNode, actBtn);
  }

  function hide() {
    el.classList.remove('show');
  }

  /**
   * @param {string} text  文案（已经翻译过）
   * @param {boolean} [isError] 红色底
   * @param {{label:string, run:Function}} [action] 可选动作
   */
  return function toast(text, isError = false, action = null) {
    build();
    textNode.textContent = text;
    el.classList.toggle('err', !!isError);

    if (action && action.label) {
      actBtn.textContent = action.label;
      actBtn.classList.remove('hidden');
      /* 用 onclick 赋值而不是 addEventListener：同一个按钮会被复用，
         累加监听器的话，第 3 次提示会连着执行前两次的动作。 */
      actBtn.onclick = () => {
        hide();
        try {
          action.run();
        } catch {
          /* 动作自己出错不该把提示卡住 */
        }
      };
    } else {
      actBtn.classList.add('hidden');
      actBtn.onclick = null;
    }

    el.classList.add('show');
    clearTimeout(timer);
    timer = setTimeout(hide, action ? actionDuration : duration);
  };
}
