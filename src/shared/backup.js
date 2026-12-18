/**
 * 加密备份文件（.json）—— 格式定义 + 加解密。
 *
 * 为什么要单独一份，不复用快照库的 `crypto.js`：
 *   快照库的口令是**长期**的（存在库里、能改、能关），备份文件的口令是**一次性的**
 *   （导出时现设、导入时现填，不落盘）。两者的 KDF 参数一旦被绑在一起，
 *   以后想调其中一个的迭代次数，就会把另一边的旧文件全变成"解不开"。
 *   所以信封自己带着 `kdf` 参数 —— 读文件时按**文件里写的**参数派生，
 *   以后换参数只影响新文件，旧文件照样能开。
 *
 * ── 扩展指纹（fp）────
 * 三道，全部围绕同一个常量 `BACKUP_FP`：
 *   1. 顶层 `fp` 字段：不是这个值 → 立刻报"这不是 CrispLogin 的备份"，
 *      连口令都不试（也就不会把用户的密码喂给一个来路不明的文件）；
 *   2. 派生密钥时的盐 = `utf8(fp) || salt`：拿口令单独去派生（openssl、别的工具、
 *      别的扩展）得到的是**另一把钥匙**；
 *   3. AES-GCM 的 additionalData = `utf8(fp)`：密文与这个格式绑死，
 *      换一个 AAD 解出来是认证失败，而不是一段看起来像 JSON 的乱码。
 *
 * ⚠ 指纹**不是保密手段**。源码是公开的，谁都能照着复现这三道。它保证的是
 *   「这份文件只被本扩展的格式接受」：别的工具解不开、用户不会把明文误传出去、
 *   手滑选错文件时能立刻说清是哪一步不对。真正的保密强度全部来自口令本身 ——
 *   所以这里用 PBKDF2-SHA256 310k 次（与 OWASP 2023 对 PBKDF2-SHA256 的建议一致）。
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
