/**
 * 吸顶栏的投影只在「真的压住内容」时出现。
 *
 * 常驻一道影是假的：滚到顶时栏下面什么都没有，那道影就落在第一行字上，
 * 看起来像脏 —— 这是"加景深"最容易翻车的地方，比不加还难看。
 * 所以这里只做一件事：滚过一点点之后给栏加 .is-lifted，CSS 里投影挂在那个类上。
 *
 * 阈值 2px 而不是 0：Chrome 在缩放、橡皮筋回弹、惯性滚动收尾时，
 * scrollTop 会出现 0.5 这种值，严格 `> 0` 会让影一闪一闪。
 */

const LIFT_AT = 2;

/**
 * @param {Element} bar      要抬起来的栏（.hd / .sp-hd / .view-hd / .nav）
 * @param {Element} [scroller] 滚动容器；不给就是 window
 * @returns {() => void} 解绑函数
 */
export function watchBarLift(bar, scroller = null) {
  if (!bar) return () => {};

  const readTop = () =>
    scroller ? scroller.scrollTop : window.scrollY || document.documentElement.scrollTop;

  let raf = 0;
  const sync = () => {
    raf = 0;
    bar.classList.toggle('is-lifted', readTop() > LIFT_AT);
  };
  /* 滚动事件一帧可能来好几次，用 rAF 合并 —— 这里改的是 class，
     每帧最多一次重排，不合并会在长列表上掉帧。 */
  const onScroll = () => {
    if (raf) return;
    raf = requestAnimationFrame(sync);
  };

  const target = scroller || window;
  target.addEventListener('scroll', onScroll, { passive: true });
  /* 立刻同步一次：从别处返回（比如推入视图关掉）时可能已经不在顶部了 */
  sync();

  return () => {
    target.removeEventListener('scroll', onScroll);
    if (raf) cancelAnimationFrame(raf);
  };
}
