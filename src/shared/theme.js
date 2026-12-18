/**
 * Theme application, loaded synchronously in <head> by all three pages (popup / side
 * panel / options page).
 *
 * Why not an ES module: modules are deferred and run after the document is parsed,
 * by which time the first frame is already painted, so the dark theme flashes white
 * first. This file must be a classic script in head and run synchronously.
 *
 * Why localStorage as well: `chrome.storage.local` only has an async interface. The
 * first paint must have the value synchronously, so one copy lives in settings (the
 * source of truth) and one mirror lives in localStorage (for first paint only). Both
 * are kept in sync when SET_SETTINGS writes: changing the theme in options writes
 * settings, this file receives storage.onChanged, updates the mirror and repaints.
 *
 * Three theme modes: auto (follow system) / light / dark. Attributes on <html>:
 *   data-theme      = light | dark   (the only one CSS reads)
 *   data-theme-mode = auto | light | dark (lets options show which mode is selected)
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
