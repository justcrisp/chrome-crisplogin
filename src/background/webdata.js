/**
 * 站点数据清除（localStorage / IndexedDB / CacheStorage / ServiceWorker / FileSystem）。
 *
 * 关键点：这些数据都是"按 origin"存的，而且 origin **含端口**，
 * 所以必须把 http 与 https、每一个已知子域、以及真实导航中出现过的精确 origin
 * 都列进去，否则会出现"主域清了、app 子域还留着"或"非默认端口的站点没清掉"。
 * origin 名单由 app.js#scopeFor 汇总（导航记录 + cookie 的 domain 字段）。
 */
/**
 * 在页面上下文里清站点数据。必须自包含。
 * 某些浏览器版本里 browsingData 无法精确定位到具体标签页，所以保留这条
 * 页面内清理路径，作为按 origin 清理的补充。
 */
async function clearPageData() {
  try {
    window.name = '';
  } catch {
    /* ignore */
  }
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {
    /* 存储被禁用 */
  }
  try {
    if (window.indexedDB && indexedDB.databases) {
      const dbs = await indexedDB.databases();
      for (const db of dbs) {
        if (db && db.name) indexedDB.deleteDatabase(db.name);
      }
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof caches !== 'undefined') {
      for (const key of await caches.keys()) await caches.delete(key);
    }
  } catch {
    /* ignore */
  }
  try {
    if (navigator.serviceWorker) {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs) await reg.unregister();
    }
  } catch {
    /* ignore */
  }
  return true;
}

export function createWebData(chrome) {
  /** 按 origin 清站点数据。cache 不在此处（它不支持按 origin 精确清）。 */
  async function clearStorage(origins) {
    if (!origins.length) return;
    await chrome.browsingData.remove(
      { origins },
      {
        localStorage: true,
        indexedDB: true,
        cacheStorage: true,
        serviceWorkers: true,
        fileSystems: true,
      }
    );
  }

  /** 只在给定标签页里清站点数据（无法用 browsingData 精确定位的场景）。 */
  async function clearStorageInTabs(tabs) {
    let ok = 0;
    for (const t of tabs || []) {
      if (!t || !/^https?:/i.test(t.url || '')) continue;
      try {
        await chrome.scripting.executeScript({ target: { tabId: t.id }, func: clearPageData });
        ok++;
      } catch {
        /* 页面可能还没加载完 / 被策略阻止 */
      }
    }
    return ok;
  }

  /**
   * HTTP 缓存。browsingData 的 cache 无法按 origin 精确清，
   * 一旦开启就是整个浏览器一起清 —— 所以做成显式选项，默认关闭。
   */
  async function clearCache() {
    await chrome.browsingData.remove({}, { cache: true });
  }

  /** 自动填充表单数据（全局，无法按域）。 */
  async function clearFormData() {
    await chrome.browsingData.remove({}, { formData: true });
  }

  /** 核弹：清掉整个浏览器的一切。仅设置页的"彻底清除"使用。 */
  async function clearEverything() {
    await chrome.browsingData.remove(
      {},
      {
        cookies: true,
        localStorage: true,
        indexedDB: true,
        cacheStorage: true,
        serviceWorkers: true,
        fileSystems: true,
        cache: true,
        history: true,
        formData: true,
        downloads: true,
      }
    );
  }

  return { clearStorage, clearStorageInTabs, clearCache, clearFormData, clearEverything };
}
