/**
 * 容器快照库（Vault）。
 *
 * 一条快照 = 该域的全部 cookie + 每个 origin 的 localStorage / sessionStorage。
 * 结构：
 *   { id, owner, label, createdAt, size, payload }        // 未设口令
 *   { id, owner, label, createdAt, size, enc: {iv,ct} }   // 设了口令
 *
 * **owner 是容器 id，一条快照只从属于一个容器。** 这是硬约束，不是展示过滤：
 * 别的容器来读、改、删，这里直接抛错（见 assertOwner）。列表也只在同 owner 里找，
 * 所以"共享一份快照"这件事在数据层就不存在，不需要锁来协调。
 *
 * 注意：label 始终是明文（列表要在锁定状态下也能显示）。
 * 不要把敏感信息写进 label。
 */
import { KEYS } from './store.js';
import { t } from '../shared/i18n.js';
import {
  encryptJSON,
  decryptJSON,
  encryptWithKey,
  decryptWithKey,
  deriveKey,
  exportKey,
  importKey,
  randomBytes,
  toB64,
  VERIFIER_TEXT,
} from './crypto.js';

export const VAULT_LOCKED = 'VAULT_LOCKED';
const MAX_ENTRY_BYTES = 8 * 1024 * 1024; // 单条 8MB 上限

function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function byteSize(obj) {
  try {
    return new Blob([JSON.stringify(obj)]).size;
  } catch {
    return JSON.stringify(obj).length;
  }
}

/**
 * 从载荷里取"存这条时停在哪一页"，只留 http(s)、截断到合理长度。
 *
 * 存在元数据里（明文、不解密），因为它要回答的是"这个容器有哪些站点"，
 * 而不是任何秘密 —— 网址本身在历史记录里也是明文。
 */
function startUrlOf(payload) {
  const u = payload && payload.startUrl;
  if (typeof u !== 'string' || !/^https?:/i.test(u)) return '';
  return u.slice(0, 2000);
}

/**
 * 归属校验。
 *
 * owner 为空表示"调用方没有容器上下文"（导出、维护脚本、老数据），此时不拦 ——
 * 拦了就没有任何入口能处理孤儿数据了。只要给了 owner，就必须严格相等。
 */
function assertOwner(entry, owner) {
  if (!owner) return;
  if ((entry.owner || '') !== owner) throw new Error(t('err.snapNotOwned'));
}

export function createVault(chrome, store) {
  async function getMeta() {
    return (await store.get(KEYS.vaultMeta, null)) || { enabled: false };
  }

  async function setMeta(meta) {
    await store.set(KEYS.vaultMeta, meta);
  }

  /** 取当前容器缓存里的解钥（只存在于内存）。 */
  async function getKey() {
    const meta = await getMeta();
    if (!meta.enabled) return null;
    const cached = await store.sessionGet(KEYS.vaultKey, null);
    if (!cached) return null;
    try {
      return await importKey(cached);
    } catch {
      return null;
    }
  }

  async function cacheKey(key) {
    await store.sessionSet(KEYS.vaultKey, await exportKey(key));
  }

  async function clearKey() {
    await store.sessionDel(KEYS.vaultKey);
  }

  async function state() {
    const meta = await getMeta();
    if (!meta.enabled) return { protected: false, locked: false };
    const key = await getKey();
    return { protected: true, locked: !key };
  }

  async function readEntries(domain) {
    const list = await store.get(KEYS.vault(domain), []);
    return Array.isArray(list) ? list : [];
  }

  async function writeEntries(domain, list) {
    await store.set(KEYS.vault(domain), list);
  }

  /** 设口令：生成 salt + 校验串，并把已有明文条目重新加密。 */
  async function enable(passphrase) {
    if (!passphrase || passphrase.length < 6) throw new Error(t('err.passShort'));
    const meta = await getMeta();
    if (meta.enabled) throw new Error(t('err.passAlreadyOn'));

    const salt = toB64(randomBytes(16));
    const key = await deriveKey(passphrase, salt);
    const verifier = await encryptJSON({ t: VERIFIER_TEXT }, passphrase, salt);

    // 重新加密所有既有条目
    const domains = (await store.get(KEYS.domains, [])) || [];
    for (const d of domains) {
      const list = await readEntries(d);
      let changed = false;
      for (const e of list) {
        if (e.payload && !e.enc) {
          e.enc = await encryptWithKey(e.payload, key);
          delete e.payload;
          changed = true;
        }
      }
      if (changed) await writeEntries(d, list);
    }

    await setMeta({ enabled: true, salt, verifier, updatedAt: Date.now() });
    await cacheKey(key);
    return true;
  }

  async function unlock(passphrase) {
    const meta = await getMeta();
    if (!meta.enabled) return true;
    try {
      const key = await deriveKey(passphrase, meta.salt);
      const check = await decryptWithKey(meta.verifier, key);
      if (check.t !== VERIFIER_TEXT) throw new Error('bad verifier');
      await cacheKey(key);
      return true;
    } catch {
      throw new Error(t('err.passWrong'));
    }
  }

  /** 换口令：用旧口令解出全部，再用新 salt/key 重新加密。 */
  async function change(oldPass, newPass) {
    await unlock(oldPass);
    const oldKey = await getKey();
    const salt = toB64(randomBytes(16));
    const newKey = await deriveKey(newPass, salt);
    const verifier = await encryptJSON({ t: VERIFIER_TEXT }, newPass, salt);

    const domains = (await store.get(KEYS.domains, [])) || [];
    for (const d of domains) {
      const list = await readEntries(d);
      let changed = false;
      for (const e of list) {
        if (e.enc) {
          const payload = await decryptWithKey(e.enc, oldKey);
          e.enc = await encryptWithKey(payload, newKey);
          changed = true;
        }
      }
      if (changed) await writeEntries(d, list);
    }

    await setMeta({ enabled: true, salt, verifier, updatedAt: Date.now() });
    await cacheKey(newKey);
    return true;
  }

  /** 关闭口令保护：解出全部条目，改写为明文。 */
  async function disable(passphrase) {
    await unlock(passphrase);
    const key = await getKey();
    const domains = (await store.get(KEYS.domains, [])) || [];
    for (const d of domains) {
      const list = await readEntries(d);
      let changed = false;
      for (const e of list) {
        if (e.enc) {
          e.payload = await decryptWithKey(e.enc, key);
          delete e.enc;
          changed = true;
        }
      }
      if (changed) await writeEntries(d, list);
    }
    await setMeta({ enabled: false });
    await clearKey();
    return true;
  }

  /**
   * 清理旧版本自定义容器自动持久化留下的隐藏条目。
   *
   * 这些条目的 kind/owner 只存在于历史数据里；新版本不会再写入。启动时
   * 直接删掉，避免它们失去隐藏过滤后混进普通快照列表。
   */
  async function purgeLegacyLive() {
    const domains = (await store.get(KEYS.domains, [])) || [];
    let removed = 0;
    for (const d of domains) {
      const list = await readEntries(d);
      const next = list.filter((e) => e.kind !== 'live');
      if (next.length === list.length) continue;
      removed += list.length - next.length;
      await writeEntries(d, next);
    }
    return removed;
  }

  async function save(domain, { label, payload, identity, owner = '' }) {
    const size = byteSize(payload);
    if (size > MAX_ENTRY_BYTES) {
      throw new Error(t('err.archiveTooBig', { mb: (size / 1024 / 1024).toFixed(1) }));
    }
    const entry = {
      id: uid(),
      owner: String(owner || ''),
      label: String(label || '').slice(0, 80) || t('vault.untitled'),
      identity: identity || null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      size,
    };
    const startUrl = startUrlOf(payload);
    if (startUrl) entry.startUrl = startUrl;

    const meta = await getMeta();
    if (meta.enabled) {
      const key = await getKey();
      if (!key) throw new Error(VAULT_LOCKED);
      entry.enc = await encryptWithKey(payload, key);
    } else {
      entry.payload = payload;
    }

    const list = await readEntries(domain);
    list.unshift(entry);
    await writeEntries(domain, list);
    return metaOf(entry);
  }

  /**
   * 原地刷新一条快照 —— 自动保存走这条路。
   *
   * 为什么不用"删掉再存一条"：快照 id 会被容器记录里的 active / lastProfile 引用，
   * 换 id 等于把绑定关系打断。自动保存必须是幂等的。
   */
  async function update(domain, id, { payload, label, identity, owner = '' } = {}) {
    const list = await readEntries(domain);
    const e = list.find((x) => x.id === id);
    if (!e) return null;
    assertOwner(e, owner);

    if (payload) {
      const size = byteSize(payload);
      if (size > MAX_ENTRY_BYTES) {
        throw new Error(t('err.archiveTooBig', { mb: (size / 1024 / 1024).toFixed(1) }));
      }
      const meta = await getMeta();
      if (meta.enabled) {
        const key = await getKey();
        if (!key) throw new Error(VAULT_LOCKED);
        e.enc = await encryptWithKey(payload, key);
        delete e.payload;
      } else {
        e.payload = payload;
        delete e.enc;
      }
      e.size = size;
      // 覆盖更新时"停在哪一页"也会变（同一个号可能从不同入口存进来），
      // 跟着载荷走，别留着上一次的地址。
      const startUrl = startUrlOf(payload);
      if (startUrl) e.startUrl = startUrl;
      else delete e.startUrl;
    }
    if (label) e.label = String(label).slice(0, 80);
    if (identity) e.identity = identity;
    e.updatedAt = Date.now();

    await writeEntries(domain, list);
    return metaOf(e);
  }

  function metaOf(e) {
    return {
      id: e.id,
      owner: e.owner || '',
      label: e.label,
      identity: e.identity || null,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt || e.createdAt,
      size: e.size,
      encrypted: !!e.enc,
      /**
       * 存这条快照时停在哪一页。
       *
       * 只放在元数据里，不解密也能读 —— 「这个容器里有哪些站点」那个列表要拿它
       * 拼网址，而为了拼个网址就把每条快照的载荷解出来，既慢又要求口令已解锁。
       * 老条目没有这个字段，调用方按 `https://<domain>/` 回落。
       */
      startUrl: typeof e.startUrl === 'string' ? e.startUrl : '',
    };
  }

  /** 列快照。给了 owner 就只列这个容器自己的 —— 容器之间互相看不见。 */
  async function list(domain, { owner = '' } = {}) {
    const entries = await readEntries(domain);
    const scoped = owner ? entries.filter((e) => (e.owner || '') === owner) : entries;
    return scoped.map(metaOf);
  }

  /**
   * 按「账号名」找一条快照 —— 导入时的同名判定用它。
   *
   * 比较**只在同一个容器里**做：快照从属于容器，两个容器各有一个「工作号」
   * 是两回事，不是重名。给了 owner 就严格按 owner 过滤，没给就跨容器找。
   * 名字是明文（列表在锁定状态下也要能显示），所以判重不需要口令。
   */
  async function findByLabel(domain, label, { owner = '' } = {}) {
    const name = String(label || '').trim();
    if (!name) return null;
    const entries = await readEntries(domain);
    const hit = entries.find(
      (e) => String(e.label || '').trim() === name && (!owner || (e.owner || '') === owner)
    );
    return hit ? metaOf(hit) : null;
  }

  async function open(domain, id, { owner = '' } = {}) {
    const entries = await readEntries(domain);
    const e = entries.find((x) => x.id === id);
    if (!e) throw new Error(t('err.snapshotMissing'));
    assertOwner(e, owner);
    if (e.enc) {
      const key = await getKey();
      if (!key) throw new Error(VAULT_LOCKED);
      return await decryptWithKey(e.enc, key);
    }
    return e.payload;
  }

  async function remove(domain, id, { owner = '' } = {}) {
    const entries = await readEntries(domain);
    const target = entries.find((x) => x.id === id);
    if (!target) return false;
    assertOwner(target, owner);
    const next = entries.filter((x) => x.id !== id);
    await writeEntries(domain, next);
    return next.length !== entries.length;
  }

  /**
   * 复制一条快照：载荷原样复制，id 与时间戳全新。
   * 加密状态下重新加密（不把解出来的明文写回磁盘）。
   *
   * 两个归属参数不能合并：
   *   - `owner` 是**调用方**的容器，用来做归属校验（assertOwner）；
   *   - `to` 是**副本**归谁，不给就跟着源走。
   *
   * 「复制这条快照」（同一个容器里多存一条）只传 `owner`；
   * 「复制容器」（整份搬到另一个容器名下）要传 `{ owner: 源容器, to: 新容器 }`。
   * 以前只有一个 owner、而且写成 `src.owner || owner`，源永远有 owner，
   * 于是跨容器复制时副本还挂在老容器名下 —— 新容器里一条都看不到，
   * 老容器里凭空多出几条同名快照。
   */
  async function clone(domain, id, { label, owner = '', to = '' } = {}) {
    const entries = await readEntries(domain);
    const src = entries.find((x) => x.id === id);
    if (!src) throw new Error(t('err.snapshotMissing'));
    assertOwner(src, owner);
    const payload = src.enc ? await open(domain, id, { owner }) : src.payload;
    return save(domain, {
      label: label || t('vault.copyOf', { name: src.label }),
      payload,
      identity: src.identity || null,
      owner: to || src.owner || '',
    });
  }

  /**
   * 把一个容器名下的快照全部删掉 —— 容器被删时调用。
   * 快照从属于容器，容器没了它们就没有任何入口能再看到，留着只是占空间。
   */
  async function removeByOwner(owner) {
    if (!owner) return 0;
    const domains = (await store.get(KEYS.domains, [])) || [];
    let removed = 0;
    for (const d of domains) {
      const list = await readEntries(d);
      const next = list.filter((e) => (e.owner || '') !== owner);
      if (next.length === list.length) continue;
      removed += list.length - next.length;
      await writeEntries(d, next);
    }
    return removed;
  }

  /**
   * 老数据收编：没有 owner 的条目统一归到指定容器。
   *
   * 这些是"快照还能被多个容器共用"那一版留下的，没有归属信息。归给默认容器
   * 是最保守的选择：那是浏览器的主容器，老快照本来也多半是在它下面建的。
   */
  async function adoptOrphans(owner) {
    if (!owner) return 0;
    const domains = (await store.get(KEYS.domains, [])) || [];
    let n = 0;
    for (const d of domains) {
      const list = await readEntries(d);
      let changed = false;
      for (const e of list) {
        if (!e.owner) {
          e.owner = owner;
          changed = true;
          n++;
        }
      }
      if (changed) await writeEntries(d, list);
    }
    return n;
  }

  /** 导出：需要已解锁（或未设口令）。owner 一并导出，仅供人看，导入时不沿用。 */
  async function exportAll() {
    const domains = (await store.get(KEYS.domains, [])) || [];
    const out = [];
    for (const d of domains) {
      const entries = await readEntries(d);
      for (const e of entries) {
        const payload = e.enc ? await open(d, e.id) : e.payload;
        out.push({ domain: d, owner: e.owner || '', label: e.label, createdAt: e.createdAt, payload });
      }
    }
    return { v: 1, exportedAt: Date.now(), entries: out };
  }

  /**
   * 导入。
   *
   * 导入进来的快照归 owner 指定的容器：文件里没有"导入到哪个容器"这个概念，
   * 而归属是必填的 —— 落不到任何容器名下，导进来就等于凭空消失。
   */
  async function importAll(obj, { replace = false, owner = '' } = {}) {
    if (!obj || !Array.isArray(obj.entries)) throw new Error(t('err.badFile'));
    const domains = new Set((await store.get(KEYS.domains, [])) || []);
    const meta = await getMeta();
    const key = meta.enabled ? await getKey() : null;
    if (meta.enabled && !key) throw new Error(VAULT_LOCKED);

    // 先统一清空，避免同一个域的多条导入互相覆盖
    if (replace) {
      const touched = new Set(obj.entries.map((x) => x && x.domain).filter(Boolean));
      for (const d of touched) await writeEntries(d, []);
    }

    let n = 0;
    for (const item of obj.entries) {
      if (!item || !item.domain || !item.payload) continue;
      const entry = {
        id: uid(),
        owner: String(owner || ''),
        label: String(item.label || t('vault.imported')).slice(0, 80),
        identity: item.identity || null,
        createdAt: Number(item.createdAt) || Date.now(),
        updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
        size: byteSize(item.payload),
      };
      if (key) entry.enc = await encryptWithKey(item.payload, key);
      else entry.payload = item.payload;
      const list = await readEntries(item.domain);
      list.unshift(entry);
      await writeEntries(item.domain, list);
      domains.add(item.domain);
      n++;
    }
    await store.set(KEYS.domains, [...domains]);
    return n;
  }

  return {
    state,
    enable,
    unlock,
    change,
    disable,
    save,
    update,
    clone,
    purgeLegacyLive,
    list,
    findByLabel,
    open,
    remove,
    removeByOwner,
    adoptOrphans,
    exportAll,
    importAll,
  };
}
