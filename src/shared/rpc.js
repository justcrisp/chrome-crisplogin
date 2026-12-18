/** Messaging and formatting helpers shared by popup and options. */
import { t } from './i18n.js';

export async function send(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (!res) throw new Error(t('err.noResponse'));
  if (!res.ok) {
    const err = new Error(res.error || t('err.generic'));
    err.code = res.code;
    throw err;
  }
  return res.data;
}

export function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtSize(n) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 统一的"按钮忙碌态"包装，返回 null 表示出错（已提示）。 */
export async function withBusy(btn, busyText, fn, onError) {
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyText;
  try {
    return await fn();
  } catch (e) {
    if (onError) onError(e);
    return null;
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

/** 下载一个 JSON 文件。 */
export function downloadJSON(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
