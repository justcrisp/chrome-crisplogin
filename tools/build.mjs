#!/usr/bin/env node
/* ============================================================================
 * tools/build.mjs —— CrispLogin 扩展构建 / 打包脚本（chrome / edge 多目标）
 *
 * 从 multiple-pip 的 tools/build.mjs 移植并改造。流程骨架一模一样：
 *   配置 → manifest → 复制源码 → 占位符注入 → 压缩 / 混淆 → 打 zip
 * 改造点：
 *   1. **两份配置**：login.config.toml 管业务（身份 / manifest / 授权 / 统计 /
 *      部署地址），tools/build.toml 管工具链（输出 / 文件集合 / 目标 / 混淆）。
 *      环境名是两者唯一的交点，合并时按名字拼起来。
 *   2. manifest.json **入库但只是镜像**：产物里的那份由 [manifest] 合成，
 *      `--check` 比对两者、`--sync-manifest` 回写（测试与真机冒烟直接加载根目录）。
 *   3. _locales/ 是**产物**（由 src/shared/i18n-dict.js 生成），必须在这里写进 dist。
 *
 * 用法：
 *   node tools/build.mjs                        # 默认环境 + 全部目标 + 打 zip
 *   node tools/build.mjs --env=staging          # 指定环境
 *   node tools/build.mjs --target=chrome        # 只构建 Chrome
 *   node tools/build.mjs --target=edge          # 只构建 Edge
 *   node tools/build.mjs --no-zip               # 只产出目录，不打 zip
 *   node tools/build.mjs --preset=minify        # none | minify | balanced | strong
 *   node tools/build.mjs --no-obfuscate         # 本次强制不混淆（不改压缩档位）
 *   node tools/build.mjs --drop-console         # 顺带删掉 console.* 调用
 *   node tools/build.mjs --keep-comments        # 保留注释（调试用）
 *   node tools/build.mjs --out=/tmp/x           # 自定义输出根（默认取 [build].out）
 *   node tools/build.mjs --check                # 只校验配置，不产出（CI 用）
 *   node tools/build.mjs --sync-manifest        # 把 [manifest] 回写成 manifest.json
 *   node tools/build.mjs --list-envs            # 列出配置里的环境
 *   node tools/build.mjs --list-targets         # 列出配置里的构建目标
 *   node tools/build.mjs --help
 *   兼容旧写法：-e/--env、-t/--target；环境变量 CG_ENV / CG_TARGET
 *
 * 输出布局（模板在 [build].out + [target.<名>].out_subdir）：
 *   dist/<channel>/<目标>/<环境>/                          ← 「加载已解压的扩展程序」选这里
 *   dist/<channel>/<zip_prefix>-<channel>-<环境>-v<版本>.zip ← 商店上传用
 *   channel = master（内部）/ public（公开），按当前分支自动判定，可用 --channel 覆盖
 *
 * 关键约束（改脚本时务必遵守）：
 *   · 绝不开 property 混淆（transformObjectKeys / mangle.properties）——
 *     页面与 SW 靠 { type: 'XXX' } 字符串通信，改键名直接断联。
 *   · 绝不 renameGlobals —— 跨文件共享的是 window.__crisplogin__ 与
 *     root.CgOnlineLicense 这类**约定名**，改名就找不到了。
 *   · 关掉 selfDefending / debugProtection —— 它们会用到 Function/eval，
 *     MV3 的 CSP 下会被拦，且代码一旦被格式化就自毁。
 *   · 占位符必须在**混淆之前**替换（混淆会把字符串搬进编码过的 string array）。
 *   · 输出目录必须落在扩展根目录里面（脚本会先 rm -rf 再重建），
 *     assertSafeOut() 守着这条线，别绕过它。
 * ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CONFIG_FILE,
  EXAMPLE_CONFIG_FILE,
  DEFAULT_BUILD_FILE,
  resolveConfigPath,
  loadConfig,
  loadBuildConfig,
  resolveConfig,
  resolveBuild,
  resolveVersion,
  resolvePreset,
  obfuscateEnabled,
  buildPlaceholders,
  applyPlaceholders,
  findLeftoverPlaceholders,
  buildManifest,
  listEnvs,
  listTargets,
} from './lib/config.mjs';
import { checkConfig } from './lib/check.mjs';
import { localeFiles } from './locales.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ---------------------------------------------------------------------------
 * 0. 参数解析
 * ------------------------------------------------------------------------- */
const argv = process.argv.slice(2);
const flag = (name) => argv.includes('--' + name);
/** 取 --name=值；短名用 alias（-e / -t）。 */
const opt = (name, def, alias) => {
  const hit = argv.find((a) => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  if (alias) {
    const i = argv.indexOf(alias);
    if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('-')) return argv[i + 1];
  }
  return def;
};

const EXT_DIR = path.resolve(__dirname, '..');                       // client/chrome/
const PUBLIC_MODE = flag('public')
  || process.env.CRISP_PUBLIC === '1' || process.env.CRISP_PUBLIC === 'true';
const CONFIG_ARG = opt('config', undefined);
let CONFIG_PATH;
const BUILD_PATH = path.resolve(EXT_DIR, DEFAULT_BUILD_FILE);

/** 当前 git 分支名（非 git 目录 / 旧版 git 失败时返回空串）。 */
function currentBranch() {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: EXT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/** 产物通道：--channel / CG_CHANNEL > 公开模式 public > 当前分支（master / public）> master。 */
function resolveChannel() {
  const explicit = opt('channel', process.env.CG_CHANNEL);
  let ch = explicit;
  if (!ch) {
    if (PUBLIC_MODE) ch = 'public';
    else {
      const b = currentBranch();
      ch = b === 'public' || b === 'main' ? 'public' : 'master';
    }
  }
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(ch)) {
    console.error(`✗ --channel 只接受字母数字/下划线/连字符，收到：${ch}`);
    process.exit(1);
  }
  return ch.toLowerCase();
}
const CHANNEL = resolveChannel();

function printHelp() {
  console.log(`用法：node tools/build.mjs [选项]

选项：
  -e, --env=<名>     选择环境（对应 [env.<名>]），默认取 tools/build.toml 的 [build].default_env
  -t, --target=<名>  选择构建目标（chrome | edge | all，可逗号分隔），默认取 [build].targets
      --no-zip       只产出目录，不打 zip
      --zip          强制打 zip（覆盖 [build].zip = false）
      --preset=<名>  none | minify | balanced | strong（默认取 [build].preset / 环境段）
      --no-obfuscate 本次强制不混淆（不改压缩档位）
      --drop-console 删掉 console.* 调用
      --keep-comments 保留注释（调试用）
      --out=<目录>   自定义输出根（默认 [build].out，即 dist）
      --config=<路径> 业务配置路径（默认 private/login.config.toml）
      --public       公开模式：强制读取 login.config.example.toml（CI / 公开构建用）
      --channel=<名> 产物通道目录（默认按当前分支：master / public）
      --check        只校验配置与 manifest.json / package.json / Worker 是否一致，不产出
      --sync-manifest 把 [manifest] 合成结果回写成仓库里的 manifest.json
      --list-envs    列出配置里所有环境后退出
      --list-targets 列出配置里所有构建目标后退出
      --help         显示本帮助

环境变量：CG_ENV=<名> 等价于 --env；CG_TARGET=<名> 等价于 --target
         CRISP_CONFIG=<路径> 等价于 --config；CRISP_PUBLIC=1 等价于 --public
         CG_CHANNEL=<名> 等价于 --channel

配置分两份：
  ${DEFAULT_CONFIG_FILE}   业务（身份 / manifest / 授权 / 统计 / 部署地址）—— 默认从 private/ 或 --config 读取，不入库
  ${EXAMPLE_CONFIG_FILE}   公开示例（不含真实密钥，--public / CI 使用）
  ${DEFAULT_BUILD_FILE}   工具链（输出 / 文件集合 / 目标 / 压缩混淆）

输出布局（模板在 [build].out + [target.<名>].out_subdir）：
  dist/<channel>/chrome/<环境>/   ← Chrome 商店包（其它 Chromium 分支也能直接加载）
  dist/<channel>/edge/<环境>/     ← Edge 加载项包
  dist/<channel>/*.zip            ← 商店上传用（<zip_prefix>-<channel>-<环境>-v<版本>.zip）
  channel = master / public（默认按当前分支判定，--channel 可覆盖）`);
}

if (flag('help') || flag('h')) { printHelp(); process.exit(0); }

/* ---------------------------------------------------------------------------
 * 0.1 读配置
 * ------------------------------------------------------------------------- */
let cfg;
let buildCfg;
try {
  CONFIG_PATH = resolveConfigPath(EXT_DIR, { explicit: CONFIG_ARG, publicMode: PUBLIC_MODE });
  cfg = loadConfig(CONFIG_PATH);
  buildCfg = loadBuildConfig(BUILD_PATH);
} catch (e) {
  console.error('✗ 读取配置失败');
  console.error('  ' + (e && e.message ? e.message : e));
  process.exit(1);
}

if (flag('list-envs')) {
  const envs = listEnvs(cfg, buildCfg);
  const def = (buildCfg.build && buildCfg.build.default_env) || '(未设置)';
  console.log(`业务配置：${CONFIG_PATH}`);
  console.log(`构建配置：${BUILD_PATH}`);
  console.log(`默认环境：${def}`);
  console.log('可用环境：');
  for (const name of envs) {
    // 标注这个环境在哪份文件里声明了内容 —— 只改档位的环境容易让人以为配置丢了
    const inBiz = !!(cfg.env && cfg.env[name]);
    const inBuild = !!(buildCfg.env && buildCfg.env[name]);
    const where = inBiz && inBuild ? '业务 + 工具链' : inBiz ? '仅业务' : '仅工具链';
    console.log(`  · ${name}${name === def ? '  (默认)' : ''}   [${where}]`);
  }
  process.exit(0);
}

if (flag('list-targets')) {
  const declared = listTargets(buildCfg);
  console.log(`构建配置：${BUILD_PATH}`);
  console.log(`默认目标：${declared.join(', ')}`);
  console.log(`输出根：${(buildCfg.build && buildCfg.build.out) || 'dist'}/<out_subdir>/（含 {channel}）`);
  console.log('可用目标：');
  for (const name of declared) {
    const t = (buildCfg.target || {})[name] || {};
    console.log(`  · ${name}`);
    console.log(`      浏览器 ${t.browser || name} · 输出 ${t.out_subdir || `{channel}/${name}/{env}`}/` +
      ` · zip 前缀 ${t.zip_prefix || name}` +
      (Array.isArray(t.drop_manifest_keys) && t.drop_manifest_keys.length
        ? ` · 剔除 manifest 键 ${t.drop_manifest_keys.join('/')}` : ''));
  }
  process.exit(0);
}

const envName = opt('env', process.env.CG_ENV || (buildCfg.build && buildCfg.build.default_env) || 'staging', '-e');

/* ---------------------------------------------------------------------------
 * 0.2 构建目标（--target=chrome / edge / all，可逗号分隔）
 * ------------------------------------------------------------------------- */
const targetOpt = opt('target', process.env.CG_TARGET || '', '-t');
const declaredTargets = listTargets(buildCfg);
let targetNames = (!targetOpt || targetOpt === 'all')
  ? declaredTargets
  : String(targetOpt).split(',').map((s) => s.trim()).filter(Boolean);
if (!targetNames.length) targetNames = declaredTargets;
targetNames = [...new Set(targetNames)];

const resolvedByTarget = new Map();
try {
  for (const name of targetNames) {
    resolvedByTarget.set(name, resolveConfig(cfg, buildCfg, envName, name));
  }
} catch (e) {
  console.error('✗ ' + (e && e.message ? e.message : e));
  process.exit(1);
}

/* ---------------------------------------------------------------------------
 * 0.3 --check / --sync-manifest：只碰 manifest，不产出
 *     · 身份四项与目标无关，两个目标的 manifest 只差 drop_manifest_keys，
 *       所以校验/回写一律用默认目标（chrome）算出来的那份。
 * ------------------------------------------------------------------------- */
if (flag('check') || flag('sync-manifest')) {
  /* 校验/回写一律用**默认目标**算出来的那份：身份四项与目标无关，
     两个目标的 manifest 只差 drop_manifest_keys，而镜像里保留哪一版由默认目标决定。
     不用 resolvedByTarget —— `--check --target=edge` 会拿到剔了键的版本，
     跟镜像一比就报一个假的漂移。 */
  let resolved;
  try {
    resolved = resolveConfig(cfg, buildCfg, envName, declaredTargets[0]);
  } catch (e) {
    console.error('✗ ' + (e && e.message ? e.message : e));
    process.exit(1);
  }

  if (flag('sync-manifest')) {
    const file = path.join(EXT_DIR, 'manifest.json');
    const next = JSON.stringify(buildManifest(resolved), null, 2) + '\n';
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (prev === next) {
      console.log('✓ manifest.json 已经与配置一致，未改动');
      process.exit(0);
    }
    fs.writeFileSync(file, next);
    console.log(`✓ 已回写 manifest.json（真源：${path.relative(EXT_DIR, CONFIG_PATH)} 的 [manifest] + [app]）`);
    process.exit(0);
  }

  const { problems, warnings } = await checkConfig({
    extDir: EXT_DIR,
    resolved,
    cfg,
    envName,
    publicMode: PUBLIC_MODE || path.basename(CONFIG_PATH) === EXAMPLE_CONFIG_FILE,
  });
  for (const w of warnings) console.warn(`⚠  ${w}`);
  if (problems.length) {
    console.error('✗ 配置与仓库不一致：');
    for (const p of problems) console.error(`  · ${p}`);
    console.error(`\n改 ${path.relative(EXT_DIR, CONFIG_PATH)}，或把 manifest.json / package.json 对齐到它`
      + '（manifest 可以 `node tools/build.mjs --sync-manifest` 回写）。');
    process.exit(1);
  }
  console.log(`✓ 配置一致（env=${envName}，version=${(resolved.app || {}).version}）`);
  process.exit(0);
}

/* ---------------------------------------------------------------------------
 * 0.4 打包参数（命令行 > 配置 > 默认）
 * ------------------------------------------------------------------------- */
const build = resolveBuild(buildCfg, envName);

let preset;
try {
  preset = resolvePreset(buildCfg, envName, opt('preset', null));
} catch (e) {
  console.error('✗ ' + (e && e.message ? e.message : e));
  process.exit(1);
}
/* --no-obfuscate 只关混淆，**不**改压缩档位：staging（preset = none）加了它
   不该突然变成 minify —— 「只是不想混淆」不该顺带压一遍。 */
const NO_OBFUSCATE = flag('no-obfuscate');
const DO_OBFUSCATE = !NO_OBFUSCATE && obfuscateEnabled(buildCfg, envName, preset);

/* --out 覆盖 [build].out（输出根），产物仍是 <out>/<out_subdir> */
const OUT_ARG = opt('out', null);
const OUT_ROOT = path.resolve(EXT_DIR, OUT_ARG || build.out);
const DO_ZIP = flag('no-zip') ? false : (flag('zip') ? true : build.zip);
const KEEP_COMMENTS = flag('keep-comments');
const DROP_CONSOLE = flag('drop-console');

/**
 * 输出目录必须是扩展根目录的**子目录**。
 * 脚本会 rm -rf 输出目录再重建 —— 万一 --out 指到扩展根目录（或更上层），
 * 一条命令就能把源码删干净。这条线不能松。
 */
function assertSafeOut(outRoot) {
  const rel = path.relative(EXT_DIR, outRoot);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    console.error(`✗ --out 必须指向 ${EXT_DIR} 的子目录，收到：${outRoot}`);
    console.error('  例：--out=dist / --out=build（会生成 dist/chrome/<环境>）');
    process.exit(1);
  }
}
assertSafeOut(OUT_ROOT);

/* ---------------------------------------------------------------------------
 * 1.1 文件集合：**以 tools/build.toml 的 include / exclude 为准**
 *
 * include 是白名单（空 = 全都行），exclude 是黑名单。glob 只支持 ** / * / ?，
 * 见 globToRe()。
 *
 * HARD_SKIP_DIRS 是**地板**，不参与配置：版本库目录、依赖目录、输出目录
 * 永远不该进包，哪怕谁把 include 写成「匹配一切」。这几条属于「写错了会
 * 把整个 node_modules 打进 zip」的量级，不给配置留口子。
 * ------------------------------------------------------------------------- */
const HARD_SKIP_DIRS = new Set(['.git', '.workbuddy-ai', 'node_modules']);

const includeRes = build.include.map((g) => globToRe(g));
const excludeRes = build.exclude.map((g) => globToRe(g));

function wanted(rel) {
  if (includeRes.length && !includeRes.some((re) => re.test(rel))) return false;
  return !excludeRes.some((re) => re.test(rel));
}

/* ---------------------------------------------------------------------------
 * 1.2 依赖加载：优先本地 node_modules，其次托管工作区
 *    （本机 node 是隔离安装的，包都装在 node/workspace/node_modules 里）
 * ------------------------------------------------------------------------- */
const NODE_BIN = path.dirname(process.execPath);
const CANDIDATE_MODULE_DIRS = [
  process.env.CG_NODE_MODULES,                                    // 显式指定优先
  path.resolve(NODE_BIN, '../../../workspace/node_modules'),      // 托管布局（…/node/workspace）
  path.resolve(NODE_BIN, '../../workspace/node_modules'),
  path.resolve(NODE_BIN, '../workspace/node_modules'),
].filter(Boolean);

function loadDep(name) {
  try {
    return require(name);                                         // 本地 node_modules
  } catch {
    /* 继续尝试其它候选目录 */
  }
  for (const dir of CANDIDATE_MODULE_DIRS) {
    try {
      return require(path.join(dir, name));
    } catch {
      /* 换下一个 */
    }
  }
  return null;
}

const terser = preset === 'none' ? null : loadDep('terser');
if (preset !== 'none' && !terser) {
  console.error('✗ 找不到 terser。请安装：npm i -D terser');
  console.error('  或指定模块目录：CG_NODE_MODULES=/path/to/node_modules node tools/build.mjs');
  process.exit(1);
}

let obfuscator = null;
if (DO_OBFUSCATE) {
  const mod = loadDep('javascript-obfuscator');
  if (mod) {
    obfuscator = mod.default || mod;
  } else {
    /* 配置说「要混淆」却装不上混淆器时**直接报错**，不静默降级 ——
       「以为混淆了其实没混淆」比报错危险得多。 */
    console.error('✗ [obfuscate] 是开的，但找不到 javascript-obfuscator。');
    console.error('  装：npm i -D javascript-obfuscator');
    console.error('  或本次先关掉：node tools/build.mjs --no-obfuscate');
    process.exit(1);
  }
}

/* 哪些文件**可以**被混淆：[obfuscate].targets 白名单减去 skip。
   没有 targets 就当「全都行」—— 与 multiple-pip 的默认一致。 */
const obfAllow = build.obfuscate.targets.length
  ? build.obfuscate.targets.map((g) => globToRe(g))
  : null;
const obfSkip = build.obfuscate.skip.map((g) => globToRe(g));
const shouldObfuscate = (rel) => !!obfuscator
  && (!obfAllow || obfAllow.some((re) => re.test(rel)))
  && !obfSkip.some((re) => re.test(rel));

/* ---------------------------------------------------------------------------
 * 2. 路径工具
 * ------------------------------------------------------------------------- */
const toPosix = (p) => p.split(path.sep).join('/');

/** 配置模板里的 {env} {target} {version} {zip_prefix} 占位符。 */
function fill(template, vars) {
  if (typeof template !== 'string') return template;
  return template.replace(/\{(\w+)\}/g, (m, key) => (key in vars ? String(vars[key]) : m));
}

/** 极简 glob → 正则。只支持 **、*、?，够 include / exclude 用。 */
function globToRe(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` 匹配「零或多级目录」；`**` 结尾匹配任意字符
        if (glob[i + 2] === '/') { out += '(?:[^/]+/)*'; i += 2; }
        else { out += '.*'; i += 1; }
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/**
 * 收集扩展根目录下**通过 include / exclude 筛选**的文件（相对路径，posix 分隔）。
 *
 * 目录层面只挡 HARD_SKIP_DIRS 与 dist*（输出目录自己不能进包）；其余一律
 * 交给 glob 判，因为「哪些目录整个跳过」和「哪些文件进包」是同一个问题的两面，
 * 拆成两套规则迟早打架。
 */
function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (HARD_SKIP_DIRS.has(e.name)) continue;
      if (/^dist([-_.]|$)/i.test(e.name)) continue;               // dist / dist-min / dist_prod …
      walk(abs, base, out);
    } else if (e.isFile()) {
      if (e.name.startsWith('.')) continue;                       // .DS_Store / .gitignore
      const rel = toPosix(path.relative(base, abs));
      if (wanted(rel)) out.push(rel);
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * 3. 各类型文件处理
 * ------------------------------------------------------------------------- */

// —— 占位符 ——
// 源码写了配置里没有的名字 → 直接报错退出，避免把 __CG_XXX__ 发出去
function renderPlaceholders(text, rel, placeholders) {
  const { text: out, unknown } = applyPlaceholders(text, placeholders);
  if (unknown.size) {
    console.error(`✗ ${rel}: 出现配置里没有的占位符：${[...unknown].map((n) => '__' + n + '__').join(', ')}`);
    console.error(`  请在 ${path.relative(EXT_DIR, CONFIG_PATH)} / tools/lib/config.mjs 的 buildPlaceholders() 里补上，或修正源码拼写。`);
    process.exit(1);
  }
  return out;
}

// —— JS ——
/**
 * 跨文件共享的**约定名**：terser 的 mangle.reserved 用它兜底。
 * 这些名字挂在 window / self 上，被另一个文件按名字取用 —— 改了名就找不到了。
 * （content script 之间还靠 window.__crisplogin__ 这个字符串键，那是属性名，
 *   本来就不参与 mangle，不用列在这里。）
 */
const RESERVED_GLOBALS = ['CgOnlineLicense', 'chrome', 'browser'];

/** 这个文件是 ES module 吗（terser 的 module 开关决定 import/export 能不能解析）。 */
const looksLikeModule = (code) => /(^|\n)\s*(?:import|export)\s/.test(code);

/**
 * 混淆选项 = [obfuscate.options] + 预设强度 + 安全红线。
 * 红线优先于配置：谁在配置里写了 renameGlobals = true，这里也会按 false 走并告警。
 */
function obfuscatorOptions(rel) {
  const opts = { ...build.obfuscate.options };
  const forced = {
    renameGlobals: false,
    transformObjectKeys: false,
    selfDefending: false,
    debugProtection: false,
    disableConsoleOutput: false,
  };
  for (const [k, v] of Object.entries(forced)) {
    if (opts[k] !== undefined && opts[k] !== v) {
      console.warn(`⚠ [obfuscate.options] 的 ${k}=${opts[k]} 被强制改回 ${v}（见 build.mjs 文件头）`);
    }
    opts[k] = v;
  }
  if (preset === 'strong') {
    opts.deadCodeInjection = true;
    opts.deadCodeInjectionThreshold = 0.2;
    if (opts.controlFlowFlattening === undefined) opts.controlFlowFlattening = true;
    if (opts.controlFlowFlatteningThreshold === undefined) opts.controlFlowFlatteningThreshold = 0.5;
  }
  return { ...opts, compact: true, target: 'browser', log: false, inputFileName: rel };
}

async function processJs(code, rel, doObfuscate) {
  let out = code;

  if (terser) {
    const r = await terser.minify({ [rel]: out }, {
      ecma: 2022,
      module: looksLikeModule(out),
      toplevel: true,
      compress: {
        passes: 2,
        drop_debugger: true,
        // 保留 console（除非显式 --drop-console），诊断日志对排查线上问题很有用
        drop_console: DROP_CONSOLE,
      },
      mangle: {
        toplevel: true,
        reserved: RESERVED_GLOBALS,
      },
      format: {
        // false = 去掉所有注释（默认）；--keep-comments 时全部保留
        comments: KEEP_COMMENTS,
        /* ascii_only 必须保持 false。
         * multiple-pip 那边开的是 true（「非 ASCII 字符串转义，避免打包后的编码坑」），
         * 但那套只有几十条文案；这个扩展的词典是 51 门语言 × 几百条，
         * 每个中日韩字符转义成 \uXXXX 会从 3 字节涨到 6 字节 ——
         * 实测 1.6MB 的词典被撑到 2.8MB，整个包凭空大一倍。
         * 扩展资源本来就按 UTF-8 读，不需要转义。 */
        ascii_only: false,
      },
    });
    if (r.error) throw r.error;
    out = r.code;
  }

  if (doObfuscate) {
    // javascript-obfuscator 每次调用都会往 stdout 打广告横幅，临时静音掉
    const origLog = console.log;
    const origInfo = console.info;
    console.log = () => {};
    console.info = () => {};
    try {
      out = obfuscator.obfuscate(out, obfuscatorOptions(rel)).getObfuscatedCode();
    } finally {
      console.log = origLog;
      console.info = origInfo;
    }
  }
  return out;
}

// —— JSON ——（manifest.json / 其它 .json）
function processJson(code) {
  return JSON.stringify(JSON.parse(code));
}

// —— HTML ——
function processHtml(code) {
  let out = code;
  if (!KEEP_COMMENTS) {
    out = out.replace(/<!--[\s\S]*?-->/g, '');                  // 去掉 HTML 注释
    // 去掉 <style> 块里的 CSS 注释（只处理 /* */，不动 //，避免误伤 URL）
    out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, open, css, close) => {
      return open + css.replace(/\/\*[\s\S]*?\*\//g, '') + close;
    });
  }
  // 去掉行尾多余空白 + 连续空行（保守：不合并标签间空白，避免破坏 inline 布局）
  return out
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, ''))
    .filter((l, i, arr) => !(l.trim() === '' && arr[i - 1] && arr[i - 1].trim() === ''))
    .join('\n');
}

/* ---------------------------------------------------------------------------
 * 4. 自实现 ZIP 打包（store / deflate），不依赖系统 zip 命令
 *    为什么要自己写：Windows 的 PowerShell 上没有 zip，CI 镜像也不一定有；
 *    而「打包失败只在某个平台上」这种事最难查。
 * ------------------------------------------------------------------------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const data = e.data;
    const crc = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const store = deflated.length >= data.length;
    const method = store ? 0 : 8;
    const payload = store ? data : deflated;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);        // version needed
    local.writeUInt16LE(0x0800, 6);    // flag: UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);        // mod time
    local.writeUInt16LE(0x21, 12);     // mod date = 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);        // extra len
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);      // version made by
    central.writeUInt16LE(20, 6);      // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);      // extra
    central.writeUInt16LE(0, 32);      // comment
    central.writeUInt16LE(0, 34);      // disk number
    central.writeUInt16LE(0, 36);      // internal attrs
    central.writeUInt32LE(0, 38);      // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(localBuf.length, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([localBuf, centralBuf, end]);
}

/* ---------------------------------------------------------------------------
 * 5. 主流程
 * ------------------------------------------------------------------------- */
function human(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

/** 各浏览器「加载已解压的扩展程序」入口，仅用于最后的提示文案。 */
const BROWSER_EXT_PAGE = {
  chrome: 'chrome://extensions',
  edge: 'edge://extensions',
};

/**
 * 构建单个目标 → <out>/<out_subdir>/
 * 两个目标的产物除 manifest 的差异项外应当一致。
 */
async function buildTarget(targetName) {
  const resolved = resolvedByTarget.get(targetName);
  const target = resolved.target;
  const placeholders = buildPlaceholders(resolved);
  const version = resolveVersion(resolved);

  const vars = {
    env: envName,
    target: targetName,
    channel: CHANNEL,
    zip_prefix: target.zip_prefix,
    version,
  };

  const outRoot = OUT_ARG || build.out;
  const distRel = toPosix(path.join(outRoot, fill(target.out_subdir, vars)));
  const distAbs = path.resolve(EXT_DIR, distRel);
  assertSafeOut(distAbs);

  console.log(`\n───── 目标：${targetName}（${target.browser}）─────`);
  console.log(`  输出   : ${distRel}`);
  console.log(`  版本   : ${version}`);
  console.log(`  授权   : ${(resolved.deploy || {}).api_base || '(空)'}${(resolved.deploy || {}).base_path || ''}`);
  if (target.drop_manifest_keys.length) {
    console.log(`  manifest 剔除: ${target.drop_manifest_keys.join(', ')}（${target.browser} 不认这些键）`);
  }

  // 清理本目标的输出目录（只删这一层，绝不动输出根之外的任何东西）
  if (fs.existsSync(distAbs)) {
    fs.rmSync(distAbs, { recursive: true, force: true });
    console.log(`  ↺ 已清空旧的 ${distRel}/`);
  }
  fs.mkdirSync(distAbs, { recursive: true });

  const files = walk(EXT_DIR);
  if (!files.length) {
    console.error('✗ 扩展根目录里一个可打包的文件都没有 —— 检查 tools/build.toml 的 include / exclude');
    process.exit(1);
  }

  const zipEntries = [];
  const leftovers = new Set();
  let nJs = 0, nJson = 0, nHtml = 0, nOther = 0;
  let bytesIn = 0, bytesOut = 0;
  let sawManifest = false;

  const emit = (rel, data) => {
    const dest = path.join(distAbs, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    zipEntries.push({ name: rel, data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8') });
    bytesOut += Buffer.byteLength(data);
  };

  for (const rel of files) {
    const src = path.join(EXT_DIR, rel);
    const ext = path.extname(rel).toLowerCase();
    const raw = fs.readFileSync(src);
    bytesIn += raw.length;
    let data = raw;

    try {
      if (rel === 'manifest.json') {
        /* 仓库那份只是镜像；产物里的这份由配置合成（见 lib/config.mjs） */
        data = Buffer.from(JSON.stringify(buildManifest(resolved), null, 2) + '\n', 'utf8');
        sawManifest = true;
        nJson++;
      } else if (ext === '.js') {
        const code = renderPlaceholders(raw.toString('utf8'), rel, placeholders);
        data = Buffer.from(await processJs(code, rel, shouldObfuscate(rel)), 'utf8');
        nJs++;
      } else if (ext === '.json') {
        const code = renderPlaceholders(raw.toString('utf8'), rel, placeholders);
        data = Buffer.from(preset === 'none' ? code : processJson(code), 'utf8');
        nJson++;
      } else if (ext === '.html' || ext === '.htm') {
        const code = renderPlaceholders(raw.toString('utf8'), rel, placeholders);
        data = Buffer.from(preset === 'none' ? code : processHtml(code), 'utf8');
        nHtml++;
      } else {
        nOther++; // png / svg / css 等原样复制
      }
    } catch (err) {
      console.error(`✗ 处理失败: ${rel}`);
      console.error('  ' + (err && err.message ? err.message : err));
      process.exit(1);
    }

    // 兜底：产物里绝不允许残留占位符
    for (const token of findLeftoverPlaceholders(data.toString('utf8'))) leftovers.add(`${rel}: ${token}`);
    emit(rel, data);
  }

  /* _locales/<语言>/messages.json：51 门语言 × manifest 那三条。
     源码目录里不留（它是词典的产物），所以必须在这里写进 dist ——
     漏了的表现是「manifest 有 default_locale、包里没有 _locales」，扩展直接装不上。 */
  let localeCount = 0;
  for (const { rel, text } of await localeFiles(EXT_DIR)) {
    emit(rel, text);
    localeCount++;
  }

  if (leftovers.size) {
    console.error('\n✗ 产物中仍残留占位符（说明有源码写了配置里没有的键）：');
    for (const l of leftovers) console.error('  · ' + l);
    process.exit(1);
  }

  /* manifest.json 没进产物 = 这个包根本装不上。它只能因为 include 漏了它而丢失，
     而那种「打包成功、目录也生成了」的失败最难查。 */
  if (!sawManifest) {
    console.error('✗ 产物里没有 manifest.json —— tools/build.toml 的 [build].include 必须包含它');
    process.exit(1);
  }

  console.log(`\n  处理完成：JS ${nJs} · JSON ${nJson} · HTML ${nHtml} · 其它 ${nOther} · _locales ${localeCount}`);
  /* 只在真的变小的时候报百分比：_locales 是**生成**的，算进 bytesIn 会让
     staging（preset=none，不做压缩）显示成「-1.2% 缩减」，读起来像出了 bug。 */
  const cut = bytesIn ? 100 - (bytesOut / bytesIn) * 100 : 0;
  console.log(`  体积：${human(bytesIn)} → ${human(bytesOut)}` + (cut > 0 ? `  (${cut.toFixed(1)}% 缩减)` : ''));

  // 打 zip（放输出根下，不放进 <目标>/<环境>/ 里面）
  let zipPath = null;
  if (DO_ZIP) {
    /* 命名：<zip_prefix>-<channel>-<环境>-v<版本>[-min|-strong].zip。
       channel 区分 master / public，两个通道的包可以同时留在 dist 下不互相覆盖；
       非默认档位再加后缀。 */
    const suffix = preset === 'minify' ? '-min' : preset === 'strong' ? '-strong' : '';
    const zipName = `${target.zip_prefix}-${CHANNEL}-${envName}-v${version}${suffix}.zip`;
    zipPath = path.resolve(EXT_DIR, outRoot, CHANNEL, zipName);
    assertSafeOut(zipPath);
    const zipBuf = makeZip(zipEntries);
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    fs.writeFileSync(zipPath, zipBuf);
    console.log(`\n  ✔ zip: ${path.relative(EXT_DIR, zipPath)}`);
    console.log(`    ${human(zipBuf.length)} · ${zipEntries.length} 个文件`);
  } else {
    console.log('\n  （--no-zip / [build].zip = false：只产出目录，未打 zip）');
  }

  return { target, out: distAbs, distRel, zipPath, files: zipEntries.length, bytesOut, localeCount };
}

async function main() {
  const t0 = Date.now();
  console.log('▶ 打包 Chromium 扩展');
  console.log(`  源目录 : ${EXT_DIR}`);
  console.log(`  业务   : ${path.relative(EXT_DIR, CONFIG_PATH)}${PUBLIC_MODE ? '  (public 模式)' : ''}`);
  console.log(`  通道   : ${CHANNEL}`);
  console.log(`  工具链 : ${DEFAULT_BUILD_FILE}`);
  console.log(`  环境   : ${envName}${envName === build.default_env ? '  (默认)' : ''}`);
  console.log(`  目标   : ${targetNames.join(', ')}`);
  console.log(`  预设   : ${preset}${DO_OBFUSCATE ? '（含混淆）' : '（不混淆）'}`
    + `${KEEP_COMMENTS ? '  (保留注释)' : ''}${DROP_CONSOLE ? '  (删 console)' : ''}`);

  const results = [];
  for (const name of targetNames) results.push(await buildTarget(name));

  console.log(`\n✔ 完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('  产物：');
  for (const r of results) {
    const page = BROWSER_EXT_PAGE[r.target.browser] || '浏览器扩展页';
    console.log(`    · ${r.target.name.padEnd(6)} ${r.distRel}/  ${human(r.bytesOut)}` +
      (r.zipPath ? `  → ${path.basename(r.zipPath)}` : ''));
    console.log(`      「加载已解压的扩展程序」选 ${r.distRel}（${page}）`);
  }
}

main().catch((e) => {
  console.error('✗ 打包异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});
