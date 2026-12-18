/**
 * 主题落地 —— 三个页面（popup / 侧边栏 / 设置页）在 <head> 里同步载入。
 *
 * 为什么不用 ES module：module 是 defer 的，会等到文档解析完才执行，
 * 那时候第一帧已经画出来了 —— 深色主题会先闪一下白。
 * 这个文件必须是普通脚本、放在 head 里、同步跑完。
 *
 * 为什么还要 localStorage：`chrome.storage.local` 只有异步接口。
 * 首屏那一下必须同步拿到值，所以设置里存一份（source of truth），
 * localStorage 里存一份镜像（只为了首屏）。两边由 SET_SETTINGS 写入时对齐：
 * 设置页改主题 → 写设置 → 本文件收到 storage.onChanged → 更新镜像并重绘。
 *
 * 主题三档：auto（跟随系统）/ light / dark。落到 <html> 上的属性：
 *   data-theme      = light | dark   —— CSS 只认这个
 *   data-theme-mode = auto | light | dark —— 设置页要回显"选了哪一档"
 */
(function () {
  var KEY = 'crisp:theme';
  var MODES = ['auto', 'light', 'dark'];
  var mq = window.matchMedia('(prefers-color-scheme: dark)');
  var mode = 'auto';

  function resolve(m) {
    if (m === 'light' || m === 'dark') return m;
    return mq.matches ? 'dark' : 'light';
  }

  function paint(m) {
    mode = MODES.indexOf(m) >= 0 ? m : 'auto';
    var root = document.documentElement;
    var actual = resolve(mode);
    root.setAttribute('data-theme-mode', mode);
    root.setAttribute('data-theme', actual);
    // 原生控件（滚动条、<select> 弹层、日期选择器）不认我们的变量，只能靠这个
    root.style.colorScheme = actual;
  }

  function remember(m) {
    try {
      localStorage.setItem(KEY, m);
    } catch (e) {
      /* 隐私模式 / 存储被禁用：只是首屏会闪一下，不影响功能 */
    }
  }

  try {
    mode = localStorage.getItem(KEY) || 'auto';
  } catch (e) {
    /* ignore */
  }
  paint(mode);

  function fromStorage() {
    try {
      chrome.storage.local.get('settings', function (res) {
        var t = res && res.settings && res.settings.theme;
        if (MODES.indexOf(t) < 0) return;
        remember(t);
        paint(t);
      });
    } catch (e) {
      /* ignore */
    }
  }
  fromStorage();

  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || !changes.settings) return;
      var t = (changes.settings.newValue || {}).theme;
      if (MODES.indexOf(t) < 0) return;
      remember(t);
      paint(t);
    });
  } catch (e) {
    /* ignore */
  }

  // auto 模式下系统切主题要跟着走
  if (mq.addEventListener) {
    mq.addEventListener('change', function () {
      if (mode === 'auto') paint('auto');
    });
  }

  window.crispTheme = {
    paint: paint,
    get mode() {
      return mode;
    },
    get resolved() {
      return resolve(mode);
    },
  };
})();
