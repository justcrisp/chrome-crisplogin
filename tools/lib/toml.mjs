/* ============================================================================
 * tools/lib/toml.mjs —— 零依赖 TOML 解析器（TOML 1.0 的实用子集）
 *
 * 从 multiple-pip 的 tools/lib/toml.mjs 原样移植（那份是这套工具链的原型）。
 *
 * 为什么自己写：打包脚本必须能在**只有 node 的环境**里跑 —— 沙箱里装不了
 * npm 依赖，CI 上也不该为一个配置文件多引一个包。所以配置解析不引入
 * @iarna/toml 之类的库。
 *
 * 与 source/scripts/lib/toml-lite.mjs 的分工：
 *   · toml-lite 只认「按段扁平解析 + 值都是字符串」，够官网/Worker 那套用；
 *   · 这一份是**完整 TOML**（真数组 / 真数字 / 真布尔 / 数组表 / 内联表），
 *     因为 login.config.toml 与 build.toml 里既有 `targets = ["chrome"]`
 *     这样的真数组，也有 [obfuscate.options] 这种嵌套表，toml-lite 表达不了。
 *   · 两份**互不替代**：不要把 tools/ 这边的 import 改回 toml-lite
 *     （改回去的表现是 include 变成字符串 "[\"src/**\"]"，打出一个空包）。
 *
 * 支持（覆盖 login.config.toml / build.toml 用到的全部语法，外加常用扩展）：
 *   · 注释 # ...
 *   · 键值对  key = value / 点号键 a.b.c = 1
 *   · 表头    [a.b]        （普通表）
 *   · 数组表  [[a.b]]      （数组里的表，如 [[manifest.content_scripts]]）
 *   · 字符串  基本 "..."、字面量 '...'、多行 """...""" / '''...'''
 *   · 转义    \n \t \r \b \f \" \\ \uXXXX \UXXXXXXXX，以及多行串的行尾反斜杠续行
 *   · 数字    十进制 / 下划线分隔 / 0x 0o 0b / 浮点 / inf nan
 *   · 布尔    true / false
 *   · 数组    [1, 2, 3]（可跨行、可尾逗号、可嵌套）
 *   · 内联表  { a = 1, b = "x" }
 *
 * 不支持（本项目用不到，遇到会按原样当字符串/报错，不会静默出错）：
 *   · 日期时间（会被当成原始字符串返回）
 *   · 多行内联表、数组表内联定义
 * ========================================================================== */

const BARE_KEY_RE = /[A-Za-z0-9_-]/;
const WS = ' \t';
const NL = '\n\r';

class TomlError extends Error {
  constructor(message, src, index) {
    const upto = src.slice(0, index);
    const line = upto.split('\n').length;
    const col = index - upto.lastIndexOf('\n');
    super(`TOML 解析错误 (行 ${line}, 列 ${col}): ${message}`);
    this.name = 'TomlError';
    this.line = line;
    this.col = col;
  }
}

/**
 * 解析 TOML 文本。
 * @param {string} input
 * @returns {Record<string, any>}
 */
export function parseToml(input) {
  const src = String(input).replace(/^\uFEFF/, '');
  const n = src.length;
  let i = 0;

  const root = {};
  let current = root;          // 当前表（key = value 落在它身上）

  const isWs = (c) => c === ' ' || c === '\t';
  const isNl = (c) => c === '\n' || c === '\r';
  const fail = (msg) => { throw new TomlError(msg, src, i); };

  function skipInlineWs() { while (i < n && isWs(src[i])) i++; }
  function skipCommentIfAny() { if (src[i] === '#') { while (i < n && !isNl(src[i])) i++; } }

  /** 跳过空白 / 注释 / 换行（数组与表之间用） */
  function skipBlank() {
    for (;;) {
      skipInlineWs();
      if (src[i] === '#') { skipCommentIfAny(); continue; }
      if (src[i] === '\n') { i++; continue; }
      if (src[i] === '\r') { i++; if (src[i] === '\n') i++; continue; }
      break;
    }
  }

  // ---------------------------------------------------------------- 字符串
  function readEscape() {
    i++;                                  // 吃掉 '\'
    const c = src[i++];
    switch (c) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case 'b': return '\b';
      case 'f': return '\f';
      case '"': return '"';
      case '\\': return '\\';
      case 'u': { const h = src.slice(i, i + 4); i += 4; return String.fromCharCode(parseInt(h, 16)); }
      case 'U': { const h = src.slice(i, i + 8); i += 8; return String.fromCodePoint(parseInt(h, 16)); }
      default: fail('未知转义序列 \\' + c);
    }
  }

  function readMultiline(q) {
    i += 3;                               // 吃掉开引号
    // 紧跟开引号的第一个换行要丢掉
    if (src[i] === '\r') { i++; if (src[i] === '\n') i++; }
    else if (src[i] === '\n') i++;

    let out = '';
    while (i < n) {
      if (src[i] === q) {
        let count = 0;
        while (src[i + count] === q) count++;
        if (count >= 3) {                 // 收尾；最多允许 5 个引号（多出的算内容）
          const extra = Math.min(count - 3, 2);
          out += q.repeat(extra);
          i += 3 + extra;
          return out;
        }
        out += q.repeat(count);
        i += count;
        continue;
      }
      if (q === '"' && src[i] === '\\') {
        // 行尾反斜杠 → 吃掉换行及其后所有空白（含空行）
        let j = i + 1;
        while (j < n && isWs(src[j])) j++;
        if (src[j] === '\n' || src[j] === '\r') {
          i = j;
          if (src[i] === '\r') { i++; if (src[i] === '\n') i++; } else i++;
          while (i < n && (isWs(src[i]) || isNl(src[i]))) i++;
          continue;
        }
        out += readEscape();
        continue;
      }
      out += src[i++];
    }
    fail('多行字符串未闭合');
  }

  function readString() {
    const q = src[i];
    if (src.slice(i, i + 3) === q + q + q) return readMultiline(q);
    i++;                                  // 吃掉开引号
    let out = '';
    while (i < n) {
      const c = src[i];
      if (c === q) { i++; return out; }
      if (isNl(c)) fail('单行字符串中不能出现换行');
      if (q === '"' && c === '\\') { out += readEscape(); continue; }
      out += src[i++];
    }
    fail('字符串未闭合');
  }

  // ---------------------------------------------------------------- 键
  function parseBareKey() {
    const start = i;
    while (i < n && BARE_KEY_RE.test(src[i])) i++;
    if (i === start) fail('期望键名');
    return src.slice(start, i);
  }

  function parseKeyPath() {
    const parts = [];
    for (;;) {
      skipInlineWs();
      const c = src[i];
      if (c === '"' || c === "'") parts.push(readString());
      else parts.push(parseBareKey());
      skipInlineWs();
      if (src[i] === '.') { i++; continue; }
      break;
    }
    return parts;
  }

  // ---------------------------------------------------------------- 值
  function parseBareValue() {
    const start = i;
    while (i < n) {
      const c = src[i];
      if (isNl(c) || c === ',' || c === ']' || c === '}' || c === '#' || isWs(c)) break;
      i++;
    }
    const raw = src.slice(start, i);
    if (!raw) fail('缺少值');
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (raw === 'inf' || raw === '+inf') return Infinity;
    if (raw === '-inf') return -Infinity;
    if (/^[+-]?nan$/.test(raw)) return NaN;

    const t = raw.replace(/_/g, '');
    if (/^[+-]?0x[0-9a-fA-F]+$/.test(t)) return parseInt(t.replace(/^([+-]?)0x/, '$1'), 16);
    if (/^[+-]?0o[0-7]+$/.test(t)) return parseInt(t.replace(/^([+-]?)0o/, '$1'), 8);
    if (/^[+-]?0b[01]+$/.test(t)) return parseInt(t.replace(/^([+-]?)0b/, '$1'), 2);
    if (/^[+-]?\d+$/.test(t)) return Number(t);
    if (/^[+-]?(\d+\.\d+|\.\d+|\d+)([eE][+-]?\d+)?$/.test(t)) return Number(t);
    return raw;                           // 日期时间等：原样返回
  }

  function parseValue() {
    skipInlineWs();
    const c = src[i];
    if (c === undefined) fail('缺少值');
    if (c === '"' || c === "'") return readString();
    if (c === '[') return parseArray();
    if (c === '{') return parseInlineTable();
    return parseBareValue();
  }

  function parseArray() {
    i++;                                  // '['
    const arr = [];
    for (;;) {
      skipBlank();
      if (src[i] === ']') { i++; return arr; }
      if (i >= n) fail('数组未闭合');
      arr.push(parseValue());
      skipBlank();
      if (src[i] === ',') { i++; continue; }
      if (src[i] === ']') { i++; return arr; }
      fail('数组中缺少 "," 或 "]"');
    }
  }

  function parseInlineTable() {
    i++;                                  // '{'
    const obj = {};
    for (;;) {
      skipInlineWs();
      if (src[i] === '}') { i++; return obj; }
      if (i >= n) fail('内联表未闭合');
      const path = parseKeyPath();
      skipInlineWs();
      if (src[i] !== '=') fail('内联表中缺少 "="');
      i++;
      assignPath(obj, path, parseValue(), true);
      skipInlineWs();
      if (src[i] === ',') { i++; continue; }
      if (src[i] === '}') { i++; return obj; }
      fail('内联表中缺少 "," 或 "}"');
    }
  }

  // ---------------------------------------------------------------- 落表
  function navigate(node, key) {
    const cur = node[key];
    if (cur === undefined) { node[key] = {}; return node[key]; }
    if (Array.isArray(cur)) return cur[cur.length - 1];   // 数组表 → 最后一个元素
    if (cur && typeof cur === 'object') return cur;
    fail(`键冲突：${key} 已被定义为标量`);
  }

  function assignPath(obj, path, value, allowOverwrite) {
    let node = obj;
    for (let k = 0; k < path.length - 1; k++) node = navigate(node, path[k]);
    const last = path[path.length - 1];
    if (!allowOverwrite && Object.prototype.hasOwnProperty.call(node, last)) {
      fail(`重复键：${path.join('.')}`);
    }
    node[last] = value;
  }

  function defineTable(path) {
    let node = root;
    for (const key of path) {
      const cur = node[key];
      if (cur === undefined) { node[key] = {}; }
      else if (Array.isArray(cur)) { node = cur[cur.length - 1]; continue; }
      else if (typeof cur !== 'object' || cur === null) fail(`表名冲突：${key}`);
      node = node[key];
    }
    return node;
  }

  function defineArrayTable(path) {
    let node = root;
    for (let k = 0; k < path.length - 1; k++) node = navigate(node, path[k]);
    const last = path[path.length - 1];
    if (node[last] === undefined) node[last] = [];
    if (!Array.isArray(node[last])) fail(`数组表名冲突：${path.join('.')}`);
    const item = {};
    node[last].push(item);
    return item;
  }

  // ---------------------------------------------------------------- 主循环
  skipBlank();
  while (i < n) {
    if (src[i] === '[') {
      const isArrayTable = src[i + 1] === '[';
      i += isArrayTable ? 2 : 1;
      const path = parseKeyPath();
      skipInlineWs();
      if (src[i] !== ']') fail('表头缺少 "]"');
      i++;
      if (isArrayTable) {
        if (src[i] !== ']') fail('数组表头缺少 "]]"');
        i++;
      }
      skipInlineWs();
      skipCommentIfAny();
      if (i < n && !isNl(src[i])) fail('表头后有多余内容');
      current = isArrayTable ? defineArrayTable(path) : defineTable(path);
      skipBlank();
      continue;
    }

    const path = parseKeyPath();
    skipInlineWs();
    if (src[i] !== '=') fail('键值对缺少 "="');
    i++;
    assignPath(current, path, parseValue(), false);
    skipInlineWs();
    skipCommentIfAny();
    if (i < n && !isNl(src[i])) fail('键值对后有多余内容');
    skipBlank();
  }

  return root;
}

export { TomlError };
