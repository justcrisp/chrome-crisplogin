/**
 * Container snapshot vault.
 *
 * One snapshot = all cookies for the domain plus localStorage / sessionStorage for
 * each origin.
 * Shape:
 *   { id, owner, label, createdAt, size, payload }        // no passphrase
 *   { id, owner, label, createdAt, size, enc: {iv,ct} }   // passphrase set
 *
 * **owner is the container id, and each snapshot belongs to exactly one container.**
 * This is a hard constraint, not a display filter: another container trying to read,
 * modify or delete it gets an error (see assertOwner). Lookups also search only the
 * same owner, so "sharing a snapshot" does not exist at the data layer and needs no
 * locks to coordinate.
 *
 * Note: label is always plaintext (the list must show it while locked). Do not put
 * sensitive information in label.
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
 * Read "which page this snapshot was saved on" from the payload, keep only
 * http(s) and truncate to a sensible length.
 *
 * Stored in metadata in plain text, because it answers "which sites does
 * this container have", not a secret. URLs are plain text in history anyway.
 */
function startUrlOf(payload) {
  const u = payload && payload.startUrl;
  if (typeof u !== 'string' || !/^https?:/i.test(u)) return '';
  return u.slice(0, 2000);
}

/**
 * Ownership check.
 *
 * An empty owner means the caller has no container context (export,
 * maintenance scripts, old data), and the check is skipped. Blocking it
 * would leave orphan data with no entry point. When an owner is given, it
 * must match exactly.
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
   * Remove hidden entries left by auto-persisted custom containers in older
   * versions. Their kind/owner exist only in historical data; new versions do
   * not write them. Delete them on startup so they do not show up in the
   * normal snapshot list once the hidden filter is gone.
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
   * Refresh a snapshot in place. Auto save uses this path.
   *
   * Why not delete and save a new one: the snapshot id is referenced by
   * active and lastProfile in the container record, so a new id breaks the
   * binding. Auto save must be idempotent.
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
      // On overwrite the "saved on" page changes too (the same account may be
      // saved from a different entry point), so follow the payload and do not
      // keep the previous address.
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
       * The page this snapshot was saved on.
       *
       * Kept in metadata so it can be read without decrypting: the "sites in
       * this container" list builds URLs from it, and decrypting every
       * snapshot payload just to build a URL would be slow and require the
       * passphrase to be unlocked. Old entries lack this field, and callers
       * fall back to `https://<domain>/`.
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
   * Find a snapshot by account label. Used for duplicate detection on import.
   *
   * Comparison happens only inside one container: snapshots belong to
   * containers, and two containers each having a "work" account is not a
   * duplicate. With an owner the search is filtered strictly; without one it
   * searches across containers. Labels are plain text (the list shows them
   * while locked), so duplicate checks need no passphrase.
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
   * Copy a snapshot: payload is copied as is, id and timestamps are new.
   * In encrypted mode the copy is re-encrypted; decrypted plaintext is never
   * written back to disk.
   *
   * The two ownership arguments cannot be merged:
   *   - `owner` is the caller's container, used for the ownership check
   *     (assertOwner);
   *   - `to` is the owner of the copy, defaults to the source owner.
   *
   * "Copy this snapshot" (one more entry in the same container) passes only
   * `owner`. "Copy container" (move everything to another container) passes
   * `{ owner: source, to: target }`. The old code had a single owner written
   * as `src.owner || owner`, so the source owner always won and a cross
   * container copy stayed under the old container: nothing appeared in the
   * new container and the old one gained same-named snapshots.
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
   * Delete all snapshots of a container. Called when the container is
   * deleted. Snapshots belong to containers, so with the container gone they
   * have no entry point left and only take up space.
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
   * Adopt old data: entries without an owner go to the given container.
   *
   * These come from the version where a snapshot could be shared by several
   * containers and have no owner. The default container is the safest choice:
   * it is the browser's main container, and old snapshots were mostly created
   * there.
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
   * Import.
   *
   * Imported snapshots belong to the container given by owner: a file has no
   * notion of "which container to import into", and ownership is required.
   * A snapshot without a container would disappear from view.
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
