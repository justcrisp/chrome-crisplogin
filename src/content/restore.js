/**
 * document_start 注入：把快照里的 localStorage / sessionStorage 灌回页面。
 *
 * 为什么要在 document_start？
 *   站点通常一启动就从 localStorage 读 token。晚一步写，页面已经用"空存储"
 *   跑完了初始化（表现为恢复完还是登出状态）。document_start 早于页面任何脚本，
 *   是唯一能抢在应用初始化之前的位置。
 *
 * 为什么要 reload 一次？
 *   chrome.storage.session.get 是异步 IPC，极端情况下页面脚本可能先跑。
 *   写完再 reload 一次，让应用带着完整存储重新初始化，结果是确定的。
 *   用 sessionStorage 里的标记做闩，保证最多只 reload 一次，不会死循环。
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
