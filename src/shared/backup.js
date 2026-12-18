/**
 * Encrypted backup files (.json): format definition plus encryption and decryption.
 *
 * Why a separate implementation instead of reusing the vault's `crypto.js`:
 *   The vault's passphrase is long-lived (stored, changeable, can be turned off),
 *   while a backup file's passphrase is one-time (set on export, entered on import,
 *   never stored). If the KDF parameters of both were tied together, tuning the
 *   iteration count for one later would make every old file from the other
 *   undecryptable. So the envelope carries its own `kdf` parameters: reading a file
 *   derives from the parameters written in that file, and changing parameters later
 *   affects only new files while old files still open.
 *
 * -- Extension fingerprint (fp) --
 * Three checks, all built on the same constant `BACKUP_FP`:
 *   1. Top-level `fp` field: if it does not match, fail immediately with "this is
 *      not a CrispLogin backup", without even trying the passphrase (so the user's
 *      password is never fed to a file of unknown origin);
 *   2. Salt for key derivation = `utf8(fp) || salt`: deriving from the passphrase
 *      alone (openssl, other tools, other extensions) produces a different key;
 *   3. AES-GCM additionalData = `utf8(fp)`: the ciphertext is bound to this format,
 *      so a different AAD fails authentication rather than producing garbage that
 *      looks like JSON.
 *
 * ⚠ The fingerprint is not a secrecy measure. The source is public and anyone can
 *   reproduce all three checks. What it guarantees is that the file is accepted only
 *   by this extension's format: other tools cannot open it, the user cannot leak
 *   plaintext by mistake, and a mis-clicked file fails at a clear step. The real
 *   secrecy strength comes entirely from the passphrase, which is why this uses
 *   PBKDF2-SHA256 with 310k iterations (matching the OWASP 2023 recommendation for
 *   PBKDF2-SHA256).
 */
const enc = new TextEncoder();
const dec = new TextDecoder();

export const BACKUP_FORMAT = 'crisplogin-backup';
export const BACKUP_VERSION = 1;
/** 扩展指纹。改它 = 所有旧备份文件作废，别随手改。 */
export const BACKUP_FP = 'crisplogin/backup/v1';
/** 口令最短长度。备份里装的是**所有**账号的登录态，门槛比快照库（6）高一档。 */
export const BACKUP_MIN_PASS = 8;

const KDF_ITERATIONS = 310000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

/** 解不开的四种原因，界面各说一句人话（见 bk.* 词典）。 */
export class BackupError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'BackupError';
    this.code = code;
  }
}

function toB64(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s);
}

function fromB64(str) {
  const bin = atob(String(str || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/** 盐 = 指纹 || 随机盐。见文件头第 2 道。 */
function saltedFp(salt) {
  const fp = enc.encode(BACKUP_FP);
  const out = new Uint8Array(fp.length + salt.length);
  out.set(fp, 0);
  out.set(salt, fp.length);
  return out;
}

async function derive(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltedFp(salt), iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * 加密一份备份。
 *
 * @param {object} bundle 任意可 JSON 化的对象（见 app.js 的 backupBundle()）
 * @param {string} password 用户当场设的口令
 * @returns {Promise<object>} 直接写进文件的信封
 */
export async function encryptBundle(bundle, password) {
  const pass = String(password || '');
  if (pass.length < BACKUP_MIN_PASS) throw new BackupError('passShort');
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await derive(pass, salt, KDF_ITERATIONS);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(BACKUP_FP) },
    key,
    enc.encode(JSON.stringify(bundle))
  );
  return {
    format: BACKUP_FORMAT,
    v: BACKUP_VERSION,
    fp: BACKUP_FP,
    createdAt: Date.now(),
    kdf: {
      name: 'PBKDF2',
      hash: 'SHA-256',
      iterations: KDF_ITERATIONS,
      salt: toB64(salt),
    },
    iv: toB64(iv),
    ct: toB64(new Uint8Array(ct)),
    /**
     * 明文的计数摘要：导入前能先告诉用户"这份文件里有几个容器几条快照"，
     * 而不必先解密。**只放数量**，不放名字 / 域名 / 授权码。
     */
    counts: {
      containers: Number(bundle && bundle.counts && bundle.counts.containers) || 0,
      snapshots: Number(bundle && bundle.counts && bundle.counts.snapshots) || 0,
      proxies: Number(bundle && bundle.counts && bundle.counts.proxies) || 0,
    },
  };
}

/** 这个对象看起来是不是我们的信封（不试口令，只认形状）。 */
export function looksLikeBackup(obj) {
  return !!(
    obj &&
    typeof obj === 'object' &&
    obj.format === BACKUP_FORMAT &&
    typeof obj.ct === 'string' &&
    obj.kdf &&
    typeof obj.kdf.salt === 'string'
  );
}

/**
 * 解密。失败时抛 BackupError，code 是界面认的那几种：
 *   foreign  —— 不是本扩展做的（或被人改过 fp）
 *   version  —— 比这个版本新，认不了
 *   pass     —— 口令不对（GCM 认证失败；文件被改坏也是同一个结果，无法区分）
 */
export async function decryptBundle(envelope, password) {
  if (!envelope || typeof envelope !== 'object') throw new BackupError('foreign');
  if (envelope.format !== BACKUP_FORMAT || envelope.fp !== BACKUP_FP) {
    throw new BackupError('foreign');
  }
  if (!(Number(envelope.v) <= BACKUP_VERSION)) throw new BackupError('version');
  if (!looksLikeBackup(envelope) || typeof envelope.iv !== 'string') {
    throw new BackupError('foreign');
  }

  const iterations = Number(envelope.kdf.iterations) || KDF_ITERATIONS;
  const key = await derive(String(password || ''), fromB64(envelope.kdf.salt), iterations);
  let pt;
  try {
    pt = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromB64(envelope.iv),
        additionalData: enc.encode(BACKUP_FP),
      },
      key,
      fromB64(envelope.ct)
    );
  } catch {
    // 口令错 / 密文被改 / AAD 不对，在 GCM 里是同一个失败，分不开也不用分开
    throw new BackupError('pass');
  }
  let bundle;
  try {
    bundle = JSON.parse(dec.decode(pt));
  } catch {
    throw new BackupError('pass');
  }
  if (!bundle || typeof bundle !== 'object' || !bundle.data) throw new BackupError('pass');
  return bundle;
}

/** 备份里那一份数据的最低形状检查。导入前跑一遍，避免半截文件把库写坏。 */
export function assertBundle(bundle) {
  const d = bundle && bundle.data;
  if (!d || typeof d !== 'object') throw new BackupError('foreign');
  const arr = (v) => (Array.isArray(v) ? v : []);
  return {
    settings: d.settings && typeof d.settings === 'object' ? d.settings : {},
    defaults: d.defaults && typeof d.defaults === 'object' ? d.defaults : {},
    sessions: arr(d.sessions).filter((s) => s && typeof s === 'object' && s.id),
    proxies: arr(d.proxies).filter((p) => p && typeof p === 'object' && p.id),
    policies: arr(d.policies).filter((p) => p && typeof p === 'object' && p.domain),
    snapshots: arr(d.snapshots).filter(
      (s) => s && typeof s === 'object' && s.domain && s.payload
    ),
  };
}
