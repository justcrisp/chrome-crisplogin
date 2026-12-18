/**
 * Cookie 层：读取 / 快照 / 恢复 / 抹除。
 *
 * 默认容器工作在 Chrome 默认 cookie store（"0"）里。自定义容器不经过这里：
 * 它的 cookie 存在隔离层维护的虚拟 jar 中，由 DNR 按标签页注入 / 拦截，
 * 因此真实 cookie store 不会收到自定义容器的 Set-Cookie。storeId 过滤保留，
 * 是为了兼容旧数据。
 *
 * 抹除有两条路径，职责不同：
 *  1. chrome.browsingData.remove({origins}, {cookies:true})
 *     —— 权威路径。按 origin 删 cookie 会连带清掉整个可注册域，
 *        并且能覆盖 CHIPS 分区 cookie（cookies.getAll 默认拿不到分区 cookie）。
 *  2. chrome.cookies.remove 逐个删
 *     —— 兜底。用于分区 cookie / 时序残留的补刀。
 */
export function createCookies(chrome) {
  function storesFor(storeId) {
    return storeId === undefined || storeId === null || storeId === ''
      ? null
      : [{ id: String(storeId) }];
  }

  async function allStores() {
    try {
      const all = await chrome.cookies.getAllCookieStores();
      if (Array.isArray(all) && all.length) return all;
    } catch {
      /* 拿不到 store 列表就用默认 store */
    }
    return [{ id: undefined }];
  }

  /** 列出某域（含子域）的 cookie；传 storeId 时只看那一个 store。 */
  async function list(domain, { storeId } = {}) {
    const stores = storesFor(storeId) || (await allStores());

    const seen = new Set();
    const out = [];
    for (const s of stores) {
      let batch = [];
      try {
        batch = await chrome.cookies.getAll({
          domain,
          ...(s.id !== undefined && s.id !== null && s.id !== '' ? { storeId: s.id } : {}),
        });
      } catch {
        continue;
      }
      for (const c of batch || []) {
        const key = `${c.storeId || ''}|${c.domain}|${c.path}|${c.name}|${
          c.partitionKey ? JSON.stringify(c.partitionKey) : ''
        }`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(c);
      }
    }
    return out;
  }

  /** 按 origin 权威清除（覆盖整个可注册域 + 分区 cookie）。只用于普通 store。 */
  async function purgeByOrigin(origins) {
    if (!origins.length) return;
    await chrome.browsingData.remove({ origins }, { cookies: true });
  }

  function urlFor(cookie) {
    const host = String(cookie.domain || '').replace(/^\./, '');
    const path = cookie.path || '/';
    const scheme = cookie.secure ? 'https' : 'http';
    return `${scheme}://${host}${path}`;
  }

  /** 兜底：逐个 remove。返回成功删除的条数。 */
  async function removeEach(cookies) {
    let n = 0;
    for (const c of cookies) {
      try {
        const details = { url: urlFor(c), name: c.name };
        if (c.storeId) details.storeId = c.storeId;
        if (c.partitionKey) details.partitionKey = c.partitionKey;
        const r = await chrome.cookies.remove(details);
        if (r) n++;
      } catch {
        /* 单条失败不影响其它 */
      }
    }
    return n;
  }

  /** 序列化：只保留恢复所需的字段，去掉 creationTime / lastAccessTime 等噪音。 */
  function serialize(cookies) {
    return cookies.map((c) => {
      const o = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        hostOnly: !!c.hostOnly,
        sameSite: c.sameSite || 'unspecified',
        session: !!c.session,
        storeId: c.storeId || undefined,
      };
      if (!c.session && Number.isFinite(c.expirationDate)) o.expirationDate = c.expirationDate;
      if (c.partitionKey) o.partitionKey = c.partitionKey;
      return o;
    });
  }

  /**
   * 恢复：过期的跳过；hostOnly 与 domain 两种形态分别还原。
   * restoreStoreId：把快照里的 cookie 写进指定 store（跨容器恢复的关键）。
   */
  async function apply(serialized, { storeId } = {}) {
    const now = Date.now() / 1000;
    const target = storeId === undefined || storeId === null || storeId === '' ? '' : String(storeId);
    let ok = 0;
    let skipped = 0;
    for (const c of serialized || []) {
      if (Number.isFinite(c.expirationDate) && c.expirationDate <= now) {
        skipped++;
        continue;
      }
      const details = {
        url: urlFor(c),
        name: c.name,
        value: c.value,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        sameSite: c.sameSite || 'unspecified',
      };
      // host-only cookie 不能带 domain，否则会变成域 cookie
      if (!c.hostOnly && c.domain) details.domain = c.domain;
      if (!c.session && Number.isFinite(c.expirationDate)) details.expirationDate = c.expirationDate;
      if (target) details.storeId = target;
      else if (c.storeId) details.storeId = c.storeId;
      if (c.partitionKey) details.partitionKey = c.partitionKey;

      try {
        const r = await chrome.cookies.set(details);
        if (r) ok++;
        else skipped++;
      } catch {
        skipped++;
      }
    }
    return { ok, skipped };
  }

  return { list, purgeByOrigin, removeEach, serialize, apply, allStores };
}
