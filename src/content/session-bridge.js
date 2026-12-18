/**
 * ISOLATED-world bridge. The page's MAIN-world shim cannot call chrome.runtime
 * directly, so this forwards container config, cookie writes and the background's
 * shadow updates.
 */
(() => {
  if (window.__crisploginBridgeInstalled) return;
  window.__crisploginBridgeInstalled = true;
  if (!/^https?:$/.test(location.protocol)) return;

  let config = null;
  let requested = false;

  function post(type, data = {}) {
    try {
      window.postMessage({ __crisplogin: type, ...data }, '*');
    } catch {
      /* ignore */
    }
  }

  function requestConfig() {
    if (requested) return;
    requested = true;
    try {
      chrome.runtime.sendMessage(
        { type: 'ISOLATION_CONFIG', url: location.href },
        (res) => {
          requested = false;
          if (!res || !res.ok || !res.data) return;
          config = res.data;
          if (config.cleanup && config.cleanup.length) {
            post('cleanup', { entries: config.cleanup });
          }
          // UA 和隔离无关：默认容器也要让页面 JS 看到假身份，所以放在
          // `active` 判断之前发。
          if (config.ua) post('ua', { ua: config.ua });
          if (!config.active) return;
          post('config', {
            active: true,
            token: config.token,
            sessionId: config.sessionId,
            shadowKey: config.shadowKey,
            origin: config.origin,
            cookies: config.cookies || [],
            cleanup: config.cleanup || [],
          });
        }
      );
    } catch {
      requested = false;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || !data.__crisplogin) return;

    if (data.__crisplogin === 'shim-ready') {
      if (config && config.cleanup && config.cleanup.length) {
        post('cleanup', { entries: config.cleanup });
      }
      if (config && config.ua) post('ua', { ua: config.ua });
      if (config && config.active) {
        post('config', {
          active: true,
          token: config.token,
          sessionId: config.sessionId,
          shadowKey: config.shadowKey,
          origin: config.origin,
          cookies: config.cookies || [],
          cleanup: config.cleanup || [],
        });
      } else {
        requestConfig();
      }
      return;
    }

    if (data.__crisplogin === 'cookie-set' && data.cookieString) {
      try {
        chrome.runtime.sendMessage({
          type: 'ISOLATION_COOKIE_SET',
          url: data.url || location.href,
          cookieString: data.cookieString,
        });
      } catch {
        /* 扩展被更新/卸载 */
      }
    }
  });

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== 'ISOLATION_SHADOW') return;
      post('shadow', { origin: msg.origin, cookies: msg.cookies || [] });
    });
  } catch {
    /* ignore */
  }

  requestConfig();
})();
