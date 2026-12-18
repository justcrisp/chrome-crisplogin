/**
 * Naming and badges. Pure functions so they are easy to unit test.
 *
 * Default names follow the extension's own UI language (no longer a choice between
 * Chinese and English):
 *   zh-CN → 快照 1 / 容器 1 / 容器0
 *   ja    → スナップショット 1 / コンテナ 1 / コンテナ0
 * Once the user renames something, the name is just a name and no longer takes part
 * in number derivation.
 *
 * Why "container" rather than "session": it holds a complete signed-in state for
 * one identity on one site, not a session with a duration. Calling it a session
 * reads as a cookie session or login session, which does not match what it really
 * is: a named work container that can be switched and cleaned up independently.
 *
 * Why the default container is "Container 0" rather than "Default container": the
 * title row already shows the name, and repeating "default" in the subtitle is
 * redundant. "Default" is only there to say that it uses real cookies.
 */
import { tAll, tIn } from '../shared/i18n.js';

/** 老版本用的前缀。只参与编号推导，不再出现在界面上 —— 所以不进词典。 */
const LEGACY_CONTAINER_PREFIX = { zh: '会话', en: 'Session' };
/**
 * 老版本的默认名：只用来把存量数据改过来，不再出现在界面上。
 *
 * 三次改名都在这儿留了痕：「普通会话」→「会话0」→「容器0」。
 * 少留一个，老用户库里那条默认容器的名字就永远停在旧名上，
 * 看起来像"多出来一个不知道哪来的容器"。
 *
 * 这些是**数据**（要匹配库里存着的旧字符串），不是文案，绝不能翻译。
 */
const LEGACY_NORMAL_NAMES = ['普通会话', '会话0', 'Normal', 'Session 0'];
/**
 * 默认容器的自动生成名，**51 门语言各一份**。
 *
 * 为什么不是只认当前语言那一条：名字是落盘的，而界面语言现在可以在设置里换。
 * 中文环境装、后来换成英文的人，库里存的还是「容器0」；只按当前语言比对，
 * 就会认不出它是系统起的名字，于是标题栏里孤零零一句「容器0」跟着一辈子 ——
 * 而周围每一个字都已经变成英文了。
 *
 * 反过来说，用户真把默认容器改成「我的主号」，那个名字不在这个集合里，
 * 换语言也不会被动（名字是名字，改了就是改了）。
 */
const AUTO_NORMAL_NAMES = new Set(tAll('name.containerZero').filter(Boolean));

export function isChinese(locale) {
  return /^zh\b|^zh-/i.test(String(locale || ''));
}

/** 默认「快照」前缀。 */
export function snapshotPrefix(locale) {
  return tIn(locale, 'name.snapshot');
}

/** 默认「容器」前缀。 */
export function containerPrefix(locale) {
  return tIn(locale, 'name.container');
}

/** 老版本的容器前缀（「会话」/「Session」）。 */
export function legacyContainerPrefix(locale) {
  return isChinese(locale) ? LEGACY_CONTAINER_PREFIX.zh : LEGACY_CONTAINER_PREFIX.en;
}

export function normalContainerName(locale) {
  return tIn(locale, 'name.containerZero');
}

/**
 * 这个名字是不是**系统自动起的默认名**（旧版本的，或任何一门语言下的）。
 *
 * 只用来决定要不要跟着界面语言重算：默认容器从「普通会话」改成「会话0」，
 * 再改成「容器0」；现在还能在设置里换语言。这几种情况下库里存的都是
 * "上一次自动生成的值"，不是用户的输入 —— 重算它不会抹掉任何人的意图。
 *
 * 用户自己改过的名字不能碰，所以判断依据只有"命中已知的自动生成值"。
 */
export function isAutoNormalName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  return LEGACY_NORMAL_NAMES.includes(s) || AUTO_NORMAL_NAMES.has(s);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * names 里已经用掉的最大编号 + 1。没有同前缀名字时从 1 开始。
 *
 * `prefix` 可以是数组：改前缀那一版（会话 → 容器）之后，库里既有
 * 「会话 1」也有「容器 1」，只按新前缀数就会再从 1 开始，撞出一个重名。
 */
export function nextIndex(names, prefix) {
  const prefixes = (Array.isArray(prefix) ? prefix : [prefix]).filter(Boolean);
  const res = prefixes.map((p) => new RegExp(`^${escapeRe(p)}\\s*(\\d+)$`, 'i'));
  let max = 0;
  for (const name of names || []) {
    const text = String(name || '').trim();
    for (const re of res) {
      const m = text.match(re);
      if (m) max = Math.max(max, Number(m[1]) || 0);
    }
  }
  return max + 1;
}

/** 默认快照名：快照 1 / Snapshot 1。 */
export function defaultSnapshotName(names, locale) {
  const prefix = snapshotPrefix(locale);
  return `${prefix} ${nextIndex(names, prefix)}`;
}

/** 默认容器名：容器 1 / Container 1。老前缀也算进编号，避免重名。 */
export function defaultContainerName(names, locale) {
  const prefix = containerPrefix(locale);
  const legacy = legacyContainerPrefix(locale);
  return `${prefix} ${nextIndex(names, [prefix, legacy])}`;
}

/**
 * 按**字素簇**（grapheme cluster）切，不是按 UTF-16 码元。
 *
 * `Array.from()` 只按码点切：`👨‍👩‍👧` 会被切出半个表情（还带着零宽连接符），
 * 天城文 / 泰文 / 阿拉伯文的"一个字"也常常是基字 + 组合符号好几个码点，
 * 截出来是一个缺胳膊少腿的符号。`Intl.Segmenter` 在 Chrome 87+ 就有，
 * 没有（或抛错）才退回按码点切。
 */
let segmenter;
function graphemes(s) {
  if (segmenter === undefined) {
    try {
      segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    } catch {
      segmenter = null;
    }
  }
  if (!segmenter) return Array.from(String(s));
  return Array.from(segmenter.segment(String(s)), (part) => part.segment);
}

/**
 * action badge 上的文字：名称的**第一个字** + 末尾编号。
 *
 * 为什么不是"前 3 个字符"：自动生成的容器叫 `Container 0 / 1 / 2`，
 * 前 3 个字符全是 `CON` —— 切了容器徽标一个字都不变，等于没显示。
 * 取首字 + 编号之后是 `C0 / C1 / C2`，切过去一眼就能看出来。
 *
 * 编号只在名字以数字结尾时追加，整串**不超过 3 个字**：
 * 徽标就一个 16px 的方块，再长就开始挤成一团。
 * 纯数字名（`2024`）没有"编号"可言，按普通名字取首字。
 *
 * 截断也按字素簇走 —— 否则 `👨‍👩‍👧` 这种名字会被 `.slice(0,3)` 从中间切断，
 * 徽标上留下半个表情加几个不可见的连接符。
 */
export function badgeText(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  const m = s.match(/^(.*?)(\d+)$/);
  const head = m ? m[1].trim() : '';
  const digits = m && head ? m[2] : '';
  const first = graphemes(head || s)[0] || '';
  return graphemes(first + digits)
    .slice(0, 3)
    .join('')
    .toUpperCase();
}
