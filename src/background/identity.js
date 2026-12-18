/**
 * Account identity detection. Pure functions, heuristic guesses only.
 *
 * Why it exists: if the snapshot list only shows "Snapshot 1 / Snapshot 2",
 * switching accounts is a blind click. We want to show "alice@example.com".
 *
 * Why it is not guaranteed accurate: browsers expose no API for the current signed-in
 * user. We can only look in localStorage for values that look like an email or a
 * nickname. If none is found we fall back to the name the user chose. A wrong guess
 * is worse than showing nothing, so this returns empty rather than guess.
 */
import { t } from '../shared/i18n.js';

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const EMAIL_KEY_RE = /(^|[_.-])(email|mail|e-mail|user_?mail|account_?email)([_.-]|$)/i;
const NAME_KEY_RE = /(^|[_.-])(nick|nickname|display_?name|user_?name|username|user_?name|login|account|screen_?name|name)([_.-]|$)/i;

/** 看起来像人名/账号名的值：不含空格的控制符，长度合理，不是 JSON/URL。 */
function plausibleName(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (s.length < 2 || s.length > 40) return '';
  if (/^[{[]/.test(s) || /^(https?:)?\/\//.test(s)) return '';
  if (/\s{2,}/.test(s)) return '';
  return s;
}

/** 在任意 JSON 字符串里挖一层 email。 */
function digJson(value) {
  if (typeof value !== 'string' || value.length > 4000) return null;
  const t = value.trim();
  if (!/^[{[]/.test(t)) return null;
  try {
    const obj = JSON.parse(t);
    const out = { email: '', name: '' };
    const walk = (node, depth) => {
      if (!node || depth > 2) return;
      if (typeof node === 'string') {
        if (!out.email) {
          const m = node.match(EMAIL_RE);
          if (m) out.email = m[0];
        }
        return;
      }
      if (typeof node !== 'object') return;
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === 'string') {
          if (!out.email && EMAIL_KEY_RE.test(k)) {
            const m = v.match(EMAIL_RE);
            if (m) out.email = m[0];
          }
          if (!out.name && NAME_KEY_RE.test(k)) {
            const n = plausibleName(v);
            if (n && !EMAIL_RE.test(n)) out.name = n;
          }
        } else {
          walk(v, depth + 1);
        }
      }
    };
    walk(obj, 0);
    return out.email || out.name ? out : null;
  } catch {
    return null;
  }
}

/**
 * 从快照的 origins 里猜身份。
 * @param {Record<string, {localStorage?: Record<string,string>}>} origins
 * @returns {{email: string, name: string}}
 */
export function guessIdentity(origins) {
  const out = { email: '', name: '' };
  if (!origins || typeof origins !== 'object') return out;

  let budget = 400; // 防止超大 localStorage 拖慢切号
  for (const data of Object.values(origins)) {
    const ls = (data && data.localStorage) || {};
    for (const [k, v] of Object.entries(ls)) {
      if (budget-- <= 0) break;

      if (!out.email && EMAIL_KEY_RE.test(k)) {
        const m = String(v).match(EMAIL_RE);
        if (m) out.email = m[0];
      }
      if (!out.email) {
        const m = String(v).match(EMAIL_RE);
        // 只在键名也可疑时才采信裸值，避免把 "contact@site.com" 当成用户
        if (m && /user|account|login|profile|auth|session|me\b/i.test(k)) out.email = m[0];
      }
      if (!out.name && NAME_KEY_RE.test(k)) {
        const n = plausibleName(v);
        if (n && !EMAIL_RE.test(n) && !/^(true|false|null|undefined|\d+)$/i.test(n)) out.name = n;
      }

      const dug = digJson(v);
      if (dug) {
        if (!out.email && dug.email) out.email = dug.email;
        if (!out.name && dug.name) out.name = dug.name;
      }
      if (out.email && out.name) return out;
    }
  }
  return out;
}

/**
 * 快照显示名：优先用户起的名字（默认就是「快照 1」），其次邮箱 / 昵称。
 * 默认名必须可见 —— 否则列表里全是邮箱，就看不出「快照」这套命名了。
 */
export function displayName(entry) {
  const label = (entry && entry.label) || '';
  if (label) return label;
  const id = entry && entry.identity;
  if (id && id.email) return id.email;
  if (id && id.name) return id.name;
  return t('identity.unnamed');
}

/** 头像里的首字母。 */
export function initials(name) {
  const s = String(name || '').trim();
  if (!s) return '?';
  const ch = s[0];
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

/*
 * 这里原来有一个 `avatarHue(seed)`：按快照 id 哈希出六个色相之一，
 * 用来给头像上底色。已经删掉 —— 颜色只有落在"容器"这个真实维度上才有含义，
 * 随机色相既不表达任何信息，又和容器圆点抢注意力。
 * 现在头像底色取所属容器的颜色（`--ava`，见 ui.css 的 .ava）。
 */
