/**
 * 一条会自己消失的提示 —— popup / 侧边栏 / 设置页共用。
 *
 * 为什么抽成一份：提示现在要能带一个**动作**（PRO 功能被点到时，那句
 * 「这是 PRO 功能。」后面得跟一个「我去激活」）。三个页面各写一份的话，
 * DOM 结构、计时器、以及"点完动作要不要收起"这三件事就有三份实现，
 * 改一处漂两处。
 *
 * 结构（第一次调用时才建，所以 HTML 里不必为三个页面各写一遍空壳）：
 *   <div class="toast">
 *     <span class="toast-t">文案</span>
 *     <button class="toast-act">动作</button>
 *   </div>
 *
 * ⚠ `.toast` 是 `pointer-events: none`（不然它会挡住下面那颗按钮），
 *   所以动作按钮自己要把 pointer-events 打开（见 ui.css 的 `.toast-act`）。
 *
 * 带动作的提示停留更久：3.6 秒够读一句话，不够"读懂 + 决定 + 移过去点"。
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
