/**
 * Injected at document_start: writes the snapshot's localStorage / sessionStorage
 * back into the page.
 *
 * Why document_start?
 *   Sites usually read tokens from localStorage as soon as they start. Write one
 *   step later and the page has already initialised with empty storage (the restore
 *   finishes but the user is still signed out). document_start runs before any page
 *   script, the only place that can get ahead of application initialisation.
 *
 * Why reload once?
 *   chrome.storage.session.get is an async IPC, so in extreme cases page scripts may
 *   run first. Writing and then reloading makes the app initialise with complete
 *   storage, so the result is deterministic. A flag in sessionStorage acts as a
 *   latch, guaranteeing at most one reload and no loop.
 */
(() => {
  const MARK = '__dc_restoring';

  try {
    if (!/^https?:$/.test(location.protocol)) return;

    let alreadyReloaded = false;
    try {
      alreadyReloaded = sessionStorage.getItem(MARK) === '1';
    } catch {
      /* 存储被禁用 */
    }
    if (alreadyReloaded) {
      try {
        sessionStorage.removeItem(MARK);
      } catch {
        /* ignore */
      }
      return;
    }

    const origin = location.origin;

    async function loadPayload() {
      // 优先向后台要"属于这个标签页"的载荷：不同容器可能同时开着同一个域，
      // 只按 origin 取会互相抢。后台用 sender.tab.id 定位。
      try {
        const res = await chrome.runtime.sendMessage({ type: 'PENDING_FOR_TAB' });
        if (res && res.ok && res.data) {
          const data = res.data;
          const origins = data.origins || data || {};
          return {
            payload: origins[origin] || null,
            isolated: !!data.isolated,
          };
        }
      } catch {
        /* 后台还没醒，退回 storage.session */
      }

      // 兼容旧路径（也方便没有 sender 的场景）
      const res = await chrome.storage.session.get('pending');
      const pending = res && res.pending;
      const payload = pending && pending[origin];
      if (!payload) return null;
      const next = { ...pending };
      delete next[origin];
      try {
        await chrome.storage.session.set({ pending: next });
      } catch {
        return null;
      }
      return { payload, isolated: false };
    }

    loadPayload().then(async (loaded) => {
      if (!loaded || !loaded.payload) return;
      const payload = loaded.payload;

      if (loaded.isolated) {
        // 自定义容器说的是 MAIN world 里的 Proxy，不能从 ISOLATED world 直接写；
        // 交给 storage-shim，它会自动加容器命名空间。
        try {
          window.postMessage(
            { __crisplogin: 'storage', payload: {
              localStorage: payload.localStorage || {},
              sessionStorage: payload.sessionStorage || {},
            } },
            '*'
          );
          sessionStorage.setItem(MARK, '1');
        } catch {
          /* ignore */
        }
        setTimeout(() => {
          try {
            location.reload();
          } catch {
            /* ignore */
          }
        }, 60);
        return;
      }

      let wrote = 0;
      try {
        const ls = payload.localStorage || {};
        for (const k of Object.keys(ls)) {
          localStorage.setItem(k, ls[k]);
          wrote++;
        }
      } catch {
        /* 配额满 / 存储禁用 */
      }
      try {
        const ss = payload.sessionStorage || {};
        for (const k of Object.keys(ss)) {
          sessionStorage.setItem(k, ss[k]);
          wrote++;
        }
      } catch {
        /* ignore */
      }

      if (wrote > 0) {
        try {
          sessionStorage.setItem(MARK, '1');
        } catch {
          /* ignore */
        }
        location.reload();
      }
    }).catch(() => {
      /* 拿不到 session storage（未授权/旧版本）就当无事发生 */
    });
  } catch {
    /* 任何异常都不能影响页面本身 */
  }
})();
