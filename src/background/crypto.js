/**
 * Snapshot encryption: PBKDF2-SHA256 derivation plus AES-256-GCM.
 *
 * Why encrypt snapshots?
 *   An account snapshot holds the container's full cookies. Whoever has it has the
 *   account. Leaving it in plaintext in chrome.storage.local is like writing your
 *   password on a sticky note. Once a passphrase is set, only ciphertext reaches
 *   disk; the derived key lives only in chrome.storage.session (memory only, gone
 *   when the browser closes).
 */

const PBKDF2_ITERATIONS = 250000;
const KEY_LEN = 256;
const SALT_BYTES = 16;
const IV_BYTES = 12;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s);
}

export function fromB64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export async function deriveKey(passphrase, saltB64) {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, [
    'deriveBits',
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: fromB64(saltB64),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    base,
    { name: 'AES-GCM', length: KEY_LEN },
    true, // 需要可导出，才能把密钥缓存进 session storage
    ['encrypt', 'decrypt']
  );
}

export async function exportKey(key) {
  const raw = await crypto.subtle.exportKey('raw', key);
  return toB64(new Uint8Array(raw));
}

export async function importKey(b64) {
  const raw = fromB64(b64);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: KEY_LEN }, true, [
    'encrypt',
    'decrypt',
  ]);
}

/** 加密任意可 JSON 化的对象，返回 {v,salt,iv,ct}。 */
export async function encryptJSON(obj, passphrase, saltB64) {
  const salt = saltB64 || toB64(randomBytes(SALT_BYTES));
  const key = await deriveKey(passphrase, salt);
  const iv = randomBytes(IV_BYTES);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    enc.encode(JSON.stringify(obj))
  );
  return { v: 1, salt, iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}

/** 用已派生的 key 加密（避免每次都跑 PBKDF2）。 */
export async function encryptWithKey(obj, key) {
  const iv = randomBytes(IV_BYTES);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return { v: 1, iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}

export async function decryptWithKey(blob, key) {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(blob.iv) },
    key,
    fromB64(blob.ct)
  );
  return JSON.parse(dec.decode(pt));
}

export async function decryptJSON(blob, passphrase) {
  const key = await deriveKey(passphrase, blob.salt);
  return decryptWithKey(blob, key);
}

/** 用口令校验串验证口令是否正确（GCM 认证失败即口令错）。 */
export const VERIFIER_TEXT = 'domain-cloak/vault/v1';
