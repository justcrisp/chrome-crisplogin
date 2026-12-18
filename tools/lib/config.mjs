/* ============================================================================
 * tools/lib/config.mjs —— 两份配置的加载 / 合并 / 占位符渲染 / manifest 合成
 *
 * ── 两份配置，各管一半 ─────────────────────────────────────────────────
 *   login.config.toml（业务）        tools/build.toml（工具链）
 *   ─────────────────────────────    ──────────────────────────────
 *   [app]        身份                [build]        默认环境 / 档位 / 输出 / 目标
 *   [manifest]   完整 manifest        [target.<名>]  浏览器分支（产物目录 / zip 前缀 /
 *   [license]    授权协议参数                        剔除哪些 manifest 键）
 *   [behavior]   运行时开关           [obfuscate]    压缩混淆白名单 + 选项
 *   [analytics]  匿名统计
 *   [deploy]     部署地址 + 页脚入口
 *   [env.<名>]   业务侧环境覆盖        [env.<名>]     工具链侧环境覆盖
 *
 * 为什么分：改业务值的人（填公钥、换域名、调免费额度）不该被混淆选项挡住；
 * 改工具链的人也不该在业务配置里翻。两份文件唯一的交点是**环境名** ——
 * 合并时按名字把 [env.staging.deploy] 和 [env.staging.build] 拼起来。
 *
 * ── 合并顺序 ───────────────────────────────────────────────────────────
 *   业务：[段] → [env.<环境>.<段>] → [target.<目标>.<段>]
 *         （目标级覆盖只对 app / manifest 生效，别让目标偷偷改部署地址）
 *   工具链：[段] → [env.<环境>.<段>]
 *
 * ── 占位符 ─────────────────────────────────────────────────────────────
 * 源码里写 __CG_XXX__，打包时按 buildPlaceholders() 换成值：
 *   kind: 'jsstr' —— 值转义后填进源码**自己带的引号**里（源码写 '__CG_X__'）
 *   kind: 'json'  —— 值按 JS 字面量序列化，源码里**不带引号**（数字 / 布尔 / 对象）
 *   kind: 'text'  —— 原样注入（模板字符串 / 非 JS 文本）
 * 新增一个占位符 = 在 buildPlaceholders() 里加一行 + 在源码里用它。
 * 源码用了配置里没有的名字 → 打包**直接报错**（见 build.mjs 的 renderPlaceholders）。
 * ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import { parseToml } from './toml.mjs';

/** 业务配置文件名（真实配置放在 private/ 或外部目录，不入库）。 */
export const DEFAULT_CONFIG_FILE = 'login.config.toml';
/** 公开示例配置（入库，供公开构建 / CI 使用）。 */
export const EXAMPLE_CONFIG_FILE = 'login.config.example.toml';
/** 仓库内嵌的私有配置目录（被 .gitignore 忽略，自身是独立仓库）。 */
export const PRIVATE_CONFIG_DIR = 'private';
/** 工具链配置（相对扩展根目录）。 */
export const DEFAULT_BUILD_FILE = 'tools/build.toml';
/** 没配 [build].targets 时的兜底目标。 */
export const DEFAULT_TARGET = 'chrome';

/**
 * 解析业务配置路径。顺序：
 *   1. --config=<路径> 或 CRISP_CONFIG
 *   2. --public / CRISP_PUBLIC=1 → 强制 login.config.example.toml
 *   3. CRISP_CONFIG_DIR/login.config.toml
 *   4. <extDir>/private/login.config.toml
 *   5. <extDir>/login.config.local.toml
 * 找不到就抛错，不静默回退到示例配置（避免把占位地址打进正式包）。
 */
export function resolveConfigPath(extDir, opts = {}) {
  const env = opts.env || process.env;
  const publicMode = opts.publicMode === true
    || (opts.publicMode === undefined && (env.CRISP_PUBLIC === '1' || env.CRISP_PUBLIC === 'true'));
  const explicit = opts.explicit || env.CRISP_CONFIG;
  if (explicit) {
    const p = path.isAbsolute(explicit) ? explicit : path.resolve(extDir, explicit);
    if (!fs.existsSync(p)) throw new Error(`找不到业务配置（--config / CRISP_CONFIG）：${p}`);
    return p;
  }
  if (publicMode) {
    const p = path.join(extDir, EXAMPLE_CONFIG_FILE);
    if (!fs.existsSync(p)) throw new Error(`公开模式找不到示例配置：${p}`);
    return p;
  }
  const candidates = [];
  if (env.CRISP_CONFIG_DIR) candidates.push(path.join(path.resolve(env.CRISP_CONFIG_DIR), DEFAULT_CONFIG_FILE));
  candidates.push(path.join(extDir, PRIVATE_CONFIG_DIR, DEFAULT_CONFIG_FILE));
  candidates.push(path.join(extDir, 'login.config.local.toml'));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(
    '找不到业务配置。已查找：\n'
    + candidates.map((p) => `  · ${p}`).join('\n') + '\n'
    + `请复制 ${EXAMPLE_CONFIG_FILE} 到 ${PRIVATE_CONFIG_DIR}/${DEFAULT_CONFIG_FILE} 并填写，`
    + '或用 --config=<路径> / CRISP_CONFIG_DIR=<目录> 指定。'
  );
}

/* ------------------------------------------------------------------ 加载 */

function loadToml(configPath, what) {
  if (!fs.existsSync(configPath)) throw new Error(`找不到${what}：${configPath}`);
  let cfg;
  try {
    cfg = parseToml(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`${what}解析失败（${configPath}）：${e && e.message ? e.message : e}`);
  }
  if (!cfg || typeof cfg !== 'object' || !Object.keys(cfg).length) {
    throw new Error(`${what}为空或格式错误：${configPath}`);
  }
  return cfg;
}

/** 读 login.config.toml（身份 / manifest / 授权 / 运行时 / 统计 / 部署）。 */
export function loadConfig(configPath) {
  return loadToml(configPath, '业务配置');
}

/** 读 tools/build.toml（输出 / 文件集合 / 目标 / 压缩混淆）。 */
export function loadBuildConfig(buildPath) {
  return loadToml(buildPath, '构建配置');
}

/**
 * 配置里声明过的环境名。
 *
 * 两份文件都可能声明环境（业务侧写 [env.staging.deploy]，工具链侧写
 * [env.staging.build]），所以取**并集**：业务侧顺序在前，工具链独有的接在后面。
 * 只在一边声明也是合法的 —— 比如某个环境只改了档位、没改部署地址。
 */
export function listEnvs(cfg, buildCfg) {
  const out = Object.keys((cfg || {}).env || {});
  for (const name of Object.keys((buildCfg || {}).env || {})) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/* ------------------------------------------------------------------ 小工具 */

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const bool = (v, fallback) => {
  if (v === true || v === false) return v;
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'true') return true;
  if (s === 'false') return false;
  return fallback;
};

/** 数字型配置：写成 `0` 是合法值，不能被 `|| 默认值` 吃掉。 */
const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const strList = (v) => (Array.isArray(v) ? v.map(String) : []);

/** 递归深合并：数组整体替换（不拼接），标量覆盖。 */
export function deepMerge(base, override) {
  if (!isPlainObject(base)) return override === undefined ? base : override;
  if (!isPlainObject(override)) return override === undefined ? base : override;
  const out = { ...base };
  for (const key of Object.keys(override)) {
    out[key] = isPlainObject(base[key]) && isPlainObject(override[key])
      ? deepMerge(base[key], override[key])
      : override[key];
  }
  return out;
}

/* ------------------------------------------------------------------ 目标 */

/** 配置里声明的构建目标（tools/build.toml 的 [build].targets），保持声明顺序。 */
export function listTargets(buildCfg) {
  const list = ((buildCfg || {}).build || {}).targets;
  return Array.isArray(list) && list.length ? list.map(String) : [DEFAULT_TARGET];
}

/**
 * 解析单个构建目标（浏览器分支）。
 *
 * 目标只承载「构建身份」，不承载运行时行为：
 *   · out_subdir         —— 产物落在 <out>/<out_subdir>（支持 {channel} {env}）
 *   · zip_prefix         —— zip 文件名前缀
 *   · drop_manifest_keys —— 该浏览器不认的 manifest 键（Edge 会剔除 Chrome 专属项）
 * 想在某个浏览器下改变运行时逻辑，请走 [behavior]，不要往这里加开关。
 */
export function resolveTarget(buildCfg, targetName) {
  const targets = (buildCfg || {}).target || {};
  const declared = Object.keys(targets);
  const name = targetName || listTargets(buildCfg)[0] || DEFAULT_TARGET;

  /* 老配置（没有 [target.*] 段）也要能跑，但只认默认目标 ——
     否则 `--target=edge` 拼错成 `--target=edeg` 会静默产出一个 dist/edeg/。 */
  if (!declared.length) {
    if (name !== DEFAULT_TARGET) {
      throw new Error(`tools/build.toml 里没有 [target.*] 段，只能构建 "${DEFAULT_TARGET}"（收到 "${name}"）`);
    }
    return {
      name,
      browser: DEFAULT_TARGET,
      out_subdir: `{channel}/${DEFAULT_TARGET}/{env}`,
      zip_prefix: DEFAULT_TARGET,
      drop_manifest_keys: [],
      app: {},
      manifest: {},
    };
  }

  if (!Object.prototype.hasOwnProperty.call(targets, name)) {
    throw new Error(`未知构建目标 "${name}"。可选：${declared.join(', ')}`);
  }
  const t = targets[name] || {};
  const drop = t.drop_manifest_keys;
  return {
    name,
    browser: String(t.browser || name),
    out_subdir: String(t.out_subdir || `{channel}/${name}/{env}`),
    zip_prefix: String(t.zip_prefix || name),
    drop_manifest_keys: Array.isArray(drop) ? drop.map(String) : [],
    // 允许 [target.<名>.app] / [target.<名>.manifest] 做目标级覆盖（一般留空）
    app: isPlainObject(t.app) ? t.app : {},
    manifest: isPlainObject(t.manifest) ? t.manifest : {},
  };
}

/* ------------------------------------------------------------------ 合并 */

/**
 * 解析某个环境 + 某个构建目标的最终业务配置。
 * 叠加顺序：[节区基线] → [env.<环境>.<节区>] → [target.<目标>.<节区>]
 *
 * @param {object} cfg       已加载的 login.config.toml
 * @param {object} buildCfg  已加载的 tools/build.toml
 * @param {string} envName   环境名（对应 [env.<envName>]）
 * @param {string} [targetName] 构建目标，默认取 [build].targets[0]
 */
export function resolveConfig(cfg, buildCfg, envName, targetName) {
  const envs = (cfg || {}).env || {};
  const buildEnvs = (buildCfg || {}).env || {};
  if (!Object.prototype.hasOwnProperty.call(envs, envName)
    && !Object.prototype.hasOwnProperty.call(buildEnvs, envName)) {
    const avail = listEnvs(cfg, buildCfg);
    throw new Error(
      `未知环境 "${envName}"。可选：${avail.length ? avail.join(', ') : '(两份配置里都没有 [env.*] 段)'}`
    );
  }
  const envCfg = envs[envName] || {};
  const target = resolveTarget(buildCfg, targetName);
  // 目标级覆盖只对 app / manifest 生效（其余段与环境无关，别让目标偷偷改部署值）
  const merge = (section) => deepMerge(cfg[section] || {}, envCfg[section] || {});
  const mergeTarget = (section) => deepMerge(merge(section), target[section] || {});
  return {
    env: envName,
    target,
    app: mergeTarget('app'),
    manifest: mergeTarget('manifest'),
    license: merge('license'),
    behavior: merge('behavior'),
    analytics: merge('analytics'),
    deploy: merge('deploy'),
  };
}

/**
 * 构建参数（[build] + [env.<环境>.build] + [obfuscate] + [env.<环境>.obfuscate]）。
 * 与 resolveConfig 分开是因为它们与「目标」无关：一次构建所有目标共用一套参数。
 */
export function resolveBuild(buildCfg, envName) {
  const envCfg = ((buildCfg || {}).env || {})[envName] || {};
  const build = deepMerge(buildCfg.build || {}, envCfg.build || {});
  const obf = deepMerge(buildCfg.obfuscate || {}, envCfg.obfuscate || {});
  return {
    default_env: String(build.default_env || 'staging'),
    preset: String(build.preset || 'balanced'),
    zip: bool(build.zip, true),
    out: String(build.out || 'dist'),
    targets: listTargets(buildCfg),
    include: strList(build.include),
    exclude: strList(build.exclude),
    obfuscate: {
      enabled: bool(obf.enabled, true),
      targets: strList(obf.targets),
      // 白名单里的例外：纯数据文件（词典）混淆只会把包撑大，见 tools/build.toml
      skip: strList(obf.skip),
      options: isPlainObject(obf.options) ? { ...obf.options } : {},
    },
  };
}

/** 版本号：只有一个来源（[app].version），别在别处再写一份。 */
export function resolveVersion(resolved) {
  return String((resolved.app && resolved.app.version) || '0.0.0');
}

/* ------------------------------------------------------------------ 预设 */

export const PRESETS = ['none', 'minify', 'balanced', 'strong'];

/**
 * 本次构建用哪个预设：命令行 > [env.<环境>.build].preset > [build].preset。
 *   none     —— 原样复制（只做占位符注入 / 空行整理）：staging 用它，出问题能对着源码看
 *   minify   —— 只过 terser（去注释 + 压空白 + 换短名）
 *   balanced —— terser + 混淆器常规强度
 *   strong   —— terser + 控制流平坦化 + 死代码注入（最慢、体积最大）
 */
export function resolvePreset(buildCfg, envName, cliPreset) {
  const envBuild = (((buildCfg || {}).env || {})[envName] || {}).build || {};
  const base = (buildCfg || {}).build || {};
  const preset = String(cliPreset || envBuild.preset || base.preset || 'balanced');
  if (!PRESETS.includes(preset)) {
    throw new Error(`未知 preset "${preset}"（可选 ${PRESETS.join(' / ')}）`);
  }
  return preset;
}

/**
 * 混淆开关：预设为 none/minify 时本来就不混淆；balanced/strong 再看
 * [env.<环境>.obfuscate].enabled（没写就取 [obfuscate].enabled）。
 *
 * 为什么留这个闸门而不是只认 preset：配置里
 * `[env.staging.obfuscate] enabled = false` 是**明确的意图声明**，
 * 谁把 staging 的 preset 改成 balanced 也不该顺手把 staging 包混淆了。
 */
export function obfuscateEnabled(buildCfg, envName, preset) {
  if (preset === 'none' || preset === 'minify') return false;
  const envObf = (((buildCfg || {}).env || {})[envName] || {}).obfuscate || {};
  if (envObf.enabled != null) return bool(envObf.enabled, false);
  return bool(((buildCfg || {}).obfuscate || {}).enabled, true);
}

/* ---------------------------------------------------------------- 占位符 */

/** 单引号 JS 字符串字面量里的安全转义（源码自己带引号，这里只转义内容）。 */
function escapeJsSingle(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderEntry(entry) {
  switch (entry.kind) {
    case 'json': return JSON.stringify(entry.value);
    case 'jsstr': return escapeJsSingle(entry.value);
    case 'text':
    default: return String(entry.value);
  }
}

/**
 * 统计配置的最终形态：enabled 但 id/secret 为空 → 仍然不发。
 *
 * `app` 那三个字段（版本 / 目标 / 环境）顺手塞进同一个对象，是为了让
 * `app_start` 事件不用再为它们单独发明三个占位符 —— 一次注入，一个真源。
 */
function analyticsOf(resolved) {
  const a = resolved.analytics || {};
  const id = String(a.ga4_measurement_id || '').trim();
  const secret = String(a.ga4_api_secret || '').trim();
  const debug = bool(a.debug, false);
  /* GA4 的测量 ID 有固定形状（G-XXXX / GT-XXXX）。配错（比如把老 UA- 填进来）
     时整段退化成 enabled:false —— 否则线上会一直往一个无效地址打请求，
     而且每打一次都是白等一个 4xx。 */
  const valid = /^(G|GT)-[A-Za-z0-9]+$/.test(id);
  return {
    enabled: !!id && !!secret && valid,
    id,
    secret,
    // debug 走另一条路径：返回的是校验结果而不是计数，只用于联调
    endpoint: debug
      ? 'https://www.google-analytics.com/debug/mp/collect'
      : 'https://www.google-analytics.com/mp/collect',
    debug,
    app: {
      version: resolveVersion(resolved),
      target: String((resolved.target && resolved.target.name) || DEFAULT_TARGET),
      env: String(resolved.env || ''),
    },
  };
}

/**
 * 依据最终配置构造占位符表。
 * 每个条目：{ kind: 'json' | 'jsstr' | 'text', value }
 */
export function buildPlaceholders(resolved) {
  const { app, deploy, license, behavior, analytics, env, target } = resolved;
  const t = target || { name: DEFAULT_TARGET, browser: DEFAULT_TARGET };
  const str = (v) => ({ kind: 'jsstr', value: v == null ? '' : String(v) });
  const json = (v) => ({ kind: 'json', value: v });

  /* 商店地址按**构建目标**选一个：
   *   chrome 版 → store_url_chrome，edge 版 → store_url_edge
   * 空串是合法值（还没上架）—— src/shared/review.js 的 storeUrl() 据此整块降级。 */
  const browser = String(t.browser || t.name || DEFAULT_TARGET).toLowerCase();
  const storeUrl = browser === 'edge'
    ? (deploy.store_url_edge || '')
    : (deploy.store_url_chrome || '');

  return {
    CG_ENV: str(env),
    CG_VERSION: str(resolveVersion(resolved)),
    CG_DEFAULT_LOCALE: str(app.default_locale || 'en'),
    // 当前构建目标（chrome / edge）。需要按浏览器微调文案时用它，
    // 但**别用它改核心逻辑**：两个目标的运行时源码应保持一致。
    CG_TARGET: str(t.name || DEFAULT_TARGET),
    CG_BROWSER: str(browser),
    // 商店详情页（分享里的安装入口、评价提示的落点）。空串 = 该目标还没上架。
    CG_STORE_URL: str(storeUrl),

    // —— 设置页页脚的三个入口 ——
    // 空串 = 那个入口整块不显示（判据在 src/shared/links.js 的 footerLinks()）。
    // 宁可少一个链接，也不要一个点了 404 的按钮。
    CG_SITE_URL: str(deploy.site_url || ''),
    CG_FEEDBACK_URL: str(deploy.feedback_url || ''),
    CG_PRIVACY_URL: str(deploy.privacy_url || ''),

    // —— 授权链路 ——
    // 地址拆成 api_base + base_path 两段：漏一个前缀的表现是「所有人都激活不了」，
    // 而打包看起来完全成功（见 tools/lib/check.mjs 对 Worker 配置的比对）。
    CG_LICENSE_API_BASE: str(deploy.api_base || ''),
    CG_LICENSE_BASE_PATH: str(deploy.base_path || ''),
    CG_LICENSE_BUY_URL: str(deploy.buy_url || ''),
    // 多行 PEM：必须走 jsstr（源码里是单引号字面量），换成 text 会注入真实换行，
    // 直接把 src/shared/license.js 断成两行 —— 整个扩展加载不起来。
    CG_LICENSE_PUBLIC_KEY_PEM: str(deploy.jwt_public_key_pem || ''),
    CG_LICENSE_ALARM: str(license.alarm || 'crisplogin-license-refresh'),
    // 心跳（分钟）与宽限（天）。源码里是 `typeof __CG_X__ !== 'undefined'` 守卫，
    // 所以这里必须是 json（裸数字），不是 jsstr。
    CG_LICENSE_REFRESH_MIN: json(Math.max(1, num(license.refresh_minutes, 360))),
    CG_LICENSE_GRACE_DAYS: json(Math.max(0, num(license.grace_days, 14))),

    // —— 运行时开关（免费档额度）——
    // 0 = 不限。后台 LIMITS.free 与界面上的 "1/1" 读的是同一份值。
    CG_FREE_MAX_CONTAINERS: json(Math.max(0, num(behavior.free_max_containers, 1))),
    CG_FREE_MAX_SNAPSHOTS: json(Math.max(0, num(behavior.free_max_snapshots, 3))),
    CG_FREE_MAX_PROXIES: json(Math.max(0, num(behavior.free_max_proxies, 1))),

    // —— 统计（GA4 测量协议）——
    // 整段注入成对象字面量，运行时直接读字段，不用 parse。
    CG_ANALYTICS_CFG: json(analyticsOf(resolved)),
    // —— 评价引导 ——
    CG_REVIEW_CHROME_URL: str(deploy.store_url_chrome || ''),
    CG_REVIEW_EDGE_URL: str(deploy.store_url_edge || ''),
  };
}

const PLACEHOLDER_RE = /__(CG_[A-Z0-9_]+)__/g;

/**
 * 把文本里的 __CG_XXX__ 替换成配置值。
 * @returns {{ text: string, unknown: Set<string>, used: Set<string> }}
 */
export function applyPlaceholders(text, placeholders) {
  const unknown = new Set();
  const used = new Set();
  const out = String(text).replace(PLACEHOLDER_RE, (match, name) => {
    if (!Object.prototype.hasOwnProperty.call(placeholders, name)) {
      unknown.add(name);
      return match;                       // 原样保留，交给调用方报错
    }
    used.add(name);
    return renderEntry(placeholders[name]);
  });
  return { text: out, unknown, used };
}

/** 渲染后仍残留的占位符（用于打包后的兜底校验）。 */
export function findLeftoverPlaceholders(text) {
  const found = new Set();
  const re = /__CG_[A-Z0-9_]+__/g;
  let m;
  while ((m = re.exec(text))) found.add(m[0]);
  return found;
}

/* ---------------------------------------------------------------- manifest */

/**
 * manifest 的 name / short_name / description **必须**是 __MSG_* 占位符：
 * manifest 是静态文件，运行时改不了，只有走 _locales 才能让
 * chrome://extensions 和应用店页面跟着用户语言变。
 * 真源因此是词典（src/shared/i18n-dict.js），配置里只写「用哪个 msg key」。
 */
export const MANIFEST_MSG = {
  name: { placeholder: '__MSG_extName__', i18nKey: 'app.storeName' },
  short_name: { placeholder: '__MSG_extShortName__', i18nKey: 'app.name' },
  description: { placeholder: '__MSG_extDescription__', i18nKey: 'app.desc' },
};

/**
 * 由 [app] + [manifest] 合成最终 manifest 对象。
 *
 * 仓库里的 manifest.json 是它的**镜像**（测试与真机冒烟直接加载扩展根目录），
 * `--check` 比对两者、`--sync-manifest` 回写。真源永远是这个函数读的配置。
 *
 * 头部五个字段按固定顺序先写（manifest_version / name / short_name /
 * default_locale / version / description），其余结构照 [manifest] 里的顺序接上 ——
 * 这样镜像文件的 diff 只反映真实改动，不会被键序抖动淹掉。
 */
export function buildManifest(resolved) {
  const app = resolved.app || {};
  const base = resolved.manifest || {};
  const out = {};

  out.manifest_version = base.manifest_version || 3;
  out.name = app.name || MANIFEST_MSG.name.placeholder;
  out.short_name = base.short_name || MANIFEST_MSG.short_name.placeholder;
  out.default_locale = app.default_locale || base.default_locale || 'en';
  out.version = resolveVersion(resolved);
  out.description = app.description || MANIFEST_MSG.description.placeholder;

  for (const key of Object.keys(base)) {
    if (!(key in out)) out[key] = base[key];
  }

  for (const key of (resolved.target && resolved.target.drop_manifest_keys) || []) delete out[key];
  return out;
}
