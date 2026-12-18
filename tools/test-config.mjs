#!/usr/bin/env node
/* ============================================================================
 * tools/test-config.mjs —— 配置流水线自检
 *
 * 从 multiple-pip 的 tools/test-config.mjs 移植并改造。覆盖四件容易被改坏、
 * 又不该靠肉眼确认的事：
 *   1. 自写的 TOML 解析器（tools/lib/toml.mjs）—— 语法子集 + 报错行为
 *   2. 配置合并 / 占位符渲染 / manifest 合成（tools/lib/config.mjs）
 *   3. **两份配置的边界**：工具链的段不许回流 login.config.toml
 *   4. **源码里出现的每一个 __CG_XXX__ 都能被配置填上**
 *      （漏一个的表现是打包直接退出，或者更糟：把一个占位串发到线上）
 *
 * 用法： node tools/test-config.mjs      （全部通过退出码 0，否则 1）
 * ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseToml } from './lib/toml.mjs';
import {
  DEFAULT_CONFIG_FILE,
  DEFAULT_BUILD_FILE,
  DEFAULT_TARGET,
  resolveConfigPath,
  PRESETS,
  loadConfig,
  loadBuildConfig,
  resolveConfig,
  resolveBuild,
  resolveTarget,
  listTargets,
  listEnvs,
  buildPlaceholders,
  applyPlaceholders,
  findLeftoverPlaceholders,
  buildManifest,
  resolvePreset,
  obfuscateEnabled,
  deepMerge,
  MANIFEST_MSG,
} from './lib/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, '..');

let failures = 0;
const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const pass = a === e;
  if (!pass) failures++;
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${pass ? '' : `\n        got      ${a}\n        expected ${e}`}`);
};
const ok = (name, cond) => {
  if (!cond) failures++;
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}`);
};
const throws = (name, fn) => {
  let threw = false;
  try { fn(); } catch { threw = true; }
  if (!threw) failures++;
  console.log(`  ${threw ? 'PASS' : 'FAIL'}  ${name}`);
};

/* ---------------------------------------------------------------- 1. TOML */
console.log('\n===== 1. TOML 解析器 =====');

const fixture = `
# 注释
title = "hi"          # 行尾注释
literal = 'C:\\path\\no\\escape'
multi = """
line1
line2
"""
multiLiteral = '''
raw \\n stays
'''
int = 42
neg = -7
under = 1_000_000
hex = 0x1F
float = 3.14
exp = 1e3
yes = true
no = false

arr = [
  "p",
  "q",   # 尾逗号 + 跨行
]

[a.b]
x = 1
"quoted key" = 2

[[items]]
name = "one"
tags = ["a", "b"]

[[items]]
name = "two"
nested = { k = "v", n = 3 }
`;
const t = parseToml(fixture);
eq('基本字符串 + 行尾注释', t.title, 'hi');
eq('字面量字符串不转义', t.literal, 'C:\\path\\no\\escape');
eq('多行基本字符串', t.multi, 'line1\nline2\n');
eq('多行字面量字符串', t.multiLiteral, 'raw \\n stays\n');
eq('整数 / 负数 / 下划线 / 十六进制', [t.int, t.neg, t.under, t.hex], [42, -7, 1000000, 31]);
eq('浮点 / 科学计数', [t.float, t.exp], [3.14, 1000]);
eq('布尔', [t.yes, t.no], [true, false]);
eq('嵌套表 + 带引号的键', [t.a.b.x, t.a.b['quoted key']], [1, 2]);
eq('数组表', [t.items.length, t.items[0].name, t.items[1].name], [2, 'one', 'two']);
eq('数组表内联表', t.items[1].nested, { k: 'v', n: 3 });
eq('跨行数组 + 尾逗号', t.arr, ['p', 'q']);

throws('重复键报错', () => parseToml('a = 1\na = 2\n'));
throws('字符串未闭合报错', () => parseToml('a = "oops\n'));
throws('缺少 = 报错', () => parseToml('a 1\n'));

/* ---------------------------------------------------------------- 2. 合并 */
console.log('\n===== 2. 深合并 =====');
eq('嵌套覆盖，未提及的键保留',
  deepMerge({ a: { x: 1, y: 2 }, z: 9 }, { a: { y: 3 } }),
  { a: { x: 1, y: 3 }, z: 9 });
eq('数组整体替换（不拼接）', deepMerge({ a: [1, 2] }, { a: [3] }), { a: [3] });

/* ------------------------------------------------------- 3. 真实配置文件 */
console.log(`\n===== 3. 真实业务配置（${path.relative(EXT_DIR, resolveConfigPath(EXT_DIR))}）=====`);
const CONFIG_PATH = resolveConfigPath(EXT_DIR);
const BUILD_PATH = path.join(EXT_DIR, DEFAULT_BUILD_FILE);
const cfg = loadConfig(CONFIG_PATH);
const buildCfg = loadBuildConfig(BUILD_PATH);

ok('包含 staging 与 production',
  listEnvs(cfg, buildCfg).includes('staging') && listEnvs(cfg, buildCfg).includes('production'));

const staging = resolveConfig(cfg, buildCfg, 'staging', 'chrome');
const prod = resolveConfig(cfg, buildCfg, 'production', 'chrome');

ok('staging 有 api_base', !!staging.deploy.api_base);
ok('staging 有 base_path（站点路径前缀）', String(staging.deploy.base_path).startsWith('/'));
ok('production 有 base_path（与 Worker 的 BASE_PATH 一致）', String(prod.deploy.base_path).startsWith('/'));
// api_base 只填 origin，前缀由 base_path 提供（否则会拼成 /login-expert/login-expert）
ok('api_base 不带路径前缀',
  !String(staging.deploy.api_base).endsWith(staging.deploy.base_path)
  && !String(prod.deploy.api_base).endsWith(prod.deploy.base_path));

// 协议常量必须两环境一致（改错了扩展就和 Worker 对不上）
eq('alarm 是共享的协议常量', staging.license.alarm, prod.license.alarm);
ok('两环境都配了心跳（正数）',
  staging.license.refresh_minutes > 0 && prod.license.refresh_minutes > 0);
ok('两环境都配了宽限期（非负）',
  staging.license.grace_days >= 0 && prod.license.grace_days >= 0);

// 两环境的 [license] 差异**只允许**出现在「指向哪套服务」上；协议常量不许分叉。
// 不写死具体数值 —— staging 的域名/心跳本来就该能随便调。
eq('两环境的 license 完全一致（协议常量不许分叉）', staging.license, prod.license);
eq('production 环境名', prod.env, 'production');

/* ---- 页脚三个入口 ---------------------------------------------------- */
for (const key of ['site_url', 'feedback_url', 'privacy_url']) {
  ok(`[deploy] ${key} 两环境都填了（空 = 页脚少一个入口）`,
    !!String(staging.deploy[key] || '').trim() && !!String(prod.deploy[key] || '').trim());
}
// 隐私政策页挂在 Worker 的 BASE_PATH 下（法律页只有英文一份，路径不带语言段）
ok('privacy_url 落在 api_base + base_path 下',
  String(prod.deploy.privacy_url).startsWith(`${prod.deploy.api_base}${prod.deploy.base_path}/`));
ok('site_url 落在 api_base 下',
  String(prod.deploy.site_url).startsWith(`${prod.deploy.api_base}${prod.deploy.base_path}/`));
ok('feedback_url 是可用的形态（http(s) 或 mailto）',
  /^(https?:\/\/|mailto:)/i.test(String(prod.deploy.feedback_url)));

/* ---- 免费档额度 ------------------------------------------------------ */
for (const key of ['free_max_containers', 'free_max_snapshots', 'free_max_proxies']) {
  ok(`[behavior] ${key} 是数字（0 = 不限）`, Number.isFinite(Number(prod.behavior[key])));
}

/* ------------------------------------------------------- 4. 两份配置的边界 */
console.log('\n===== 4. 两份配置的边界（工具链不许回流业务配置）=====');

/* 这一节是这次拆分的**核心断言**：工具链的段出现在 login.config.toml 里，
   说明有人又把它们搬回去了 —— 那正是用户明确否掉的方向。 */
for (const section of ['build', 'target', 'obfuscate']) {
  ok(`${DEFAULT_CONFIG_FILE} 里没有 [${section}]`, cfg[section] === undefined);
}
for (const section of ['app', 'manifest', 'license', 'behavior', 'analytics', 'deploy']) {
  ok(`${DEFAULT_BUILD_FILE} 里没有 [${section}]`, buildCfg[section] === undefined);
}
// [env.*] 也得分家：业务侧不许出现 build / obfuscate 子表
const bizEnvKeys = new Set();
for (const env of Object.keys(cfg.env || {})) {
  for (const k of Object.keys(cfg.env[env])) bizEnvKeys.add(k);
}
eq('业务配置的 [env.*] 只写业务段', [...bizEnvKeys].sort(), ['analytics', 'deploy', 'license']);

const toolEnvKeys = new Set();
for (const env of Object.keys(buildCfg.env || {})) {
  for (const k of Object.keys(buildCfg.env[env])) toolEnvKeys.add(k);
}
eq('工具链配置的 [env.*] 只写工具链段', [...toolEnvKeys].sort(), ['build', 'obfuscate']);

/* ------------------------------------------------------- 5. 构建配置 */
console.log(`\n===== 5. 真实 ${DEFAULT_BUILD_FILE}（工具链）=====`);
const buildParams = resolveBuild(buildCfg, 'staging');
ok('默认环境是已声明的环境之一', listEnvs(cfg, buildCfg).includes(buildParams.default_env));
ok('输出根不是绝对路径（必须落在扩展目录里）', !path.isAbsolute(buildParams.out));
ok('include 非空（空 = 打出一个空包）', buildParams.include.length > 0);
ok('include 覆盖 manifest.json', buildParams.include.includes('manifest.json'));
ok('include 覆盖 lib/（授权原语，漏了页面 import 404）',
  buildParams.include.some((g) => g.startsWith('lib/')));
ok('include 覆盖 assets/（图标）', buildParams.include.some((g) => g.startsWith('assets/')));
ok('exclude 排掉 tools / test / docs / dist',
  ['tools/**', 'test/**', 'docs/**', 'dist/**'].every((g) => buildParams.exclude.includes(g)));
/* .toml 一条同时挡住两份配置：里面有内网域名和公钥，装到用户机器上只会白送一份地图 */
ok('exclude 排掉配置文件（*.toml）', buildParams.exclude.includes('**/*.toml'));

/* ------------------------------------------------------- 6. 构建目标 */
console.log('\n===== 6. 构建目标（chrome / edge） =====');
const TARGETS = listTargets(buildCfg);
ok('声明了 chrome 与 edge 两个目标', TARGETS.includes('chrome') && TARGETS.includes('edge'));
eq('没配 [target.*] 时兜底 chrome', DEFAULT_TARGET, 'chrome');
throws('未知目标直接报错（不静默跳过）', () => resolveTarget(buildCfg, 'firefox'));

const tChrome = resolveTarget(buildCfg, 'chrome');
const tEdge = resolveTarget(buildCfg, 'edge');
/* zip 名靠 zip_prefix 区分（crisplogin-staging-v4.3.0 / crisplogin-edge-staging-v4.3.0）。
   以前是在 [target.edge].en 上再叠一个 -edge，结果打出
   crisplogin-edge-staging-edge-v4.3.0（2026-11-01 踩过）。 */
ok('两个目标的 zip_prefix 不同', tChrome.zip_prefix !== tEdge.zip_prefix);
ok('zip_prefix 里不含 {env} / {target} 之类的模板（环境由 build.mjs 拼）',
  !tChrome.zip_prefix.includes('{') && !tEdge.zip_prefix.includes('{'));
ok('out_subdir 带 {channel}（master / public 的包能同时留在 dist 下）',
  tChrome.out_subdir.includes('{channel}') && tEdge.out_subdir.includes('{channel}'));
ok('out_subdir 带 {env}（两个环境的包能同时留在本地比）',
  tChrome.out_subdir.includes('{env}') && tEdge.out_subdir.includes('{env}'));
eq('目标不影响授权参数',
  resolveConfig(cfg, buildCfg, 'staging', 'edge').license,
  resolveConfig(cfg, buildCfg, 'staging', 'chrome').license);
eq('目标不影响部署地址（别让浏览器偷偷换域名）',
  resolveConfig(cfg, buildCfg, 'staging', 'edge').deploy,
  resolveConfig(cfg, buildCfg, 'staging', 'chrome').deploy);

/* ------------------------------------------------------- 7. 占位符 */
console.log('\n===== 7. 占位符 =====');
const ph = buildPlaceholders(staging);

/* 最重要的一条：源码里出现的每个 __CG_XXX__ 都必须在配置里存在。
   漏了的表现是 build.mjs 直接退出（好）；但如果有人把它写成字符串常量
   绕过检查，线上就会带着 __CG_XXX__ 跑。 */
const SRC_FILES = [];
(function collect(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) collect(abs);
    else if (/\.js$/.test(e.name)) SRC_FILES.push(abs);
  }
})(path.join(EXT_DIR, 'src'));
(function collectLib(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && /\.js$/.test(e.name)) SRC_FILES.push(path.join(dir, e.name));
  }
})(path.join(EXT_DIR, 'lib'));

const used = new Set();
for (const file of SRC_FILES) {
  for (const m of fs.readFileSync(file, 'utf8').matchAll(/__(CG_[A-Z0-9_]+)__/g)) used.add(m[1]);
}
ok('源码里至少用了一个占位符', used.size > 0);
eq('源码里的占位符全都有配置（漏一个就是打包失败 / 发占位串）',
  [...used].filter((name) => !(name in ph)), []);

// 关键几个必须存在 —— 删掉它们等于把地址写死回源码
for (const name of ['CG_LICENSE_API_BASE', 'CG_LICENSE_BASE_PATH', 'CG_LICENSE_PUBLIC_KEY_PEM',
  'CG_LICENSE_REFRESH_MIN', 'CG_LICENSE_GRACE_DAYS', 'CG_REVIEW_CHROME_URL', 'CG_REVIEW_EDGE_URL',
  'CG_SITE_URL', 'CG_FEEDBACK_URL', 'CG_PRIVACY_URL', 'CG_ANALYTICS_CFG']) {
  ok(`占位符 ${name} 存在`, name in ph);
}

// 渲染形状：字符串进引号内、数字裸着、多行 PEM 必须转义成一行
const rendered = applyPlaceholders([
  "const A = '__CG_LICENSE_API_BASE__';",
  'const N = __CG_LICENSE_REFRESH_MIN__;',
  "const P = '__CG_LICENSE_PUBLIC_KEY_PEM__';",
].join('\n'), ph).text;
eq('jsstr 注入到引号内', rendered.includes(`const A = '${staging.deploy.api_base}';`), true);
eq('json 数字裸注入', rendered.includes(`const N = ${staging.license.refresh_minutes};`), true);
ok('多行 PEM 不会把字符串断成两行', !/\n\s*-----BEGIN/.test(rendered.split('\n')[2] || ''));

// 单引号 / 反斜杠 / 换行必须转义，否则会把源码字符串截断
eq('jsstr 转义引号与反斜杠',
  applyPlaceholders("const S = '__CG_LICENSE_ALARM__';", {
    CG_LICENSE_ALARM: { kind: 'jsstr', value: "a'b\\c\nd" },
  }).text,
  "const S = 'a\\'b\\\\c\\nd';");

// 未知占位符必须被识别出来（否则会被静默发到线上）
const unk = applyPlaceholders('const X = __CG_NOT_A_REAL_KEY__;', ph);
eq('未知占位符被记录', [...unk.unknown], ['CG_NOT_A_REAL_KEY']);
eq('渲染后无残留占位符',
  findLeftoverPlaceholders(applyPlaceholders("const A = '__CG_LICENSE_API_BASE__';", ph).text).size, 0);

/* ---- 统计配置的注入形状 ---------------------------------------------- */
const analyticsPh = ph.CG_ANALYTICS_CFG;
eq('CG_ANALYTICS_CFG 是 json（裸对象字面量，不是字符串）', analyticsPh.kind, 'json');
ok('统计配置带 enabled 字段（false 时源码一个请求都不发）',
  typeof analyticsPh.value.enabled === 'boolean');
/* 两处地址都没填 → 必须 enabled:false。这条防的是「配了半套就开始上报」：
   id 有、secret 空时发出去的请求会被 GA4 打回 403，而本地看起来"发出去了"。 */
ok('没配测量 ID 时不启用（一个请求都不发）', analyticsPh.value.enabled === false);
eq('统计配置里的版本与 [app].version 同源',
  analyticsPh.value.app.version, staging.app.version);
eq('统计配置里的构建目标就是当前目标',
  analyticsPh.value.app.target, staging.target.name);

/* ------------------------------------------------------- 8. manifest */
console.log('\n===== 8. manifest 合成 =====');
const mStaging = buildManifest(staging);
const mProd = buildManifest(prod);

eq('版本来自 [app]', mStaging.version, staging.app.version);
eq('name 保留 __MSG_ 占位（走 _locales 才能跟语言变）', mStaging.name, MANIFEST_MSG.name.placeholder);
eq('short_name 保留 __MSG_ 占位', mStaging.short_name, MANIFEST_MSG.short_name.placeholder);
eq('description 保留 __MSG_ 占位', mStaging.description, MANIFEST_MSG.description.placeholder);
eq('有 _locales 就必须有 default_locale', mStaging.default_locale, 'en');
eq('manifest_version 来自 [manifest]', mStaging.manifest_version, 3);
ok('content_scripts 有 4 条（session-bridge / ua-shim / storage-shim / restore）',
  mStaging.content_scripts.length === 4);
eq('两环境 manifest 一致（差异只在注入的配置里）', mStaging, mProd);
ok('产物 manifest 里没有残留占位串', !/__CG_/.test(JSON.stringify(mStaging)));

// 剔除机制：用合成目标验（真实配置里现在只有 minimum_chrome_version 会被剔）
const synthCfg = {
  app: { version: '1.2.3' },
  env: { t: {} },
  manifest: {
    manifest_version: 3,
    update_url: 'https://x/u.xml',
    key: 'abc',
    minimum_chrome_version: '116',
  },
};
const synthBuild = {
  build: { targets: ['chrome', 'edge'] },
  target: {
    chrome: {},
    edge: { drop_manifest_keys: ['update_url', 'key', 'minimum_chrome_version'] },
  },
};
const mChromeSynth = buildManifest(resolveConfig(synthCfg, synthBuild, 't', 'chrome'));
const mEdgeSynth = buildManifest(resolveConfig(synthCfg, synthBuild, 't', 'edge'));
ok('chrome 保留 update_url / key',
  mChromeSynth.update_url === 'https://x/u.xml' && mChromeSynth.key === 'abc');
ok('edge 剔除 update_url / key / minimum_chrome_version',
  !('update_url' in mEdgeSynth) && !('key' in mEdgeSynth) && !('minimum_chrome_version' in mEdgeSynth));
eq('版本照样来自 [app]', mEdgeSynth.version, '1.2.3');

/* 环境段可以覆盖 manifest 的任意字段 —— 除了 version：
   那个只有一个真源（[app].version），见 resolveVersion 的注释。
   所以这条用 minimum_chrome_version 验覆盖，顺带钉住 version 的独占性。 */
eq('env 段覆盖 manifest 生效',
  buildManifest(resolveConfig(
    { ...synthCfg, env: { t: { manifest: { minimum_chrome_version: '120' } } } }, synthBuild, 't', 'chrome'
  )).minimum_chrome_version,
  '120');
eq('version 不受 [env.*.manifest] 影响（唯一真源是 [app].version）',
  buildManifest(resolveConfig(
    { ...synthCfg, env: { t: { manifest: { version: '9.9.9' } } } }, synthBuild, 't', 'chrome'
  )).version,
  '1.2.3');

/* ------------------------------------------------------- 9. 预设 / 混淆 */
console.log('\n===== 9. 预设与混淆开关 =====');
eq('预设全集', PRESETS, ['none', 'minify', 'balanced', 'strong']);
ok('默认预设是合法值', PRESETS.includes(resolvePreset(buildCfg, buildParams.default_env)));
eq('命令行预设优先', resolvePreset(buildCfg, 'production', 'strong'), 'strong');
throws('未知预设报错', () => resolvePreset(buildCfg, 'staging', 'turbo'));
ok('none / minify 一定不混淆',
  !obfuscateEnabled(buildCfg, 'production', 'none') && !obfuscateEnabled(buildCfg, 'production', 'minify'));
ok('production 用 balanced 时混淆', obfuscateEnabled(buildCfg, 'production', 'balanced'));
ok('staging 的 [env.staging.obfuscate] enabled = false 仍然生效',
  !obfuscateEnabled(buildCfg, 'staging', 'balanced'));
/* 词典是纯数据：混淆它只让包变大，没有任何保密收益（文案本来就是给用户看的）。
   这条断言防的是「哪天有人把 skip 删了，包悄悄涨 800KB 还没人发现」。 */
ok('词典不参与混淆（纯数据，混淆只会把包撑大）',
  buildParams.obfuscate.skip.some((g) => g.includes('i18n-dict')));
ok('混淆白名单非空（空 = 只压不混淆）', buildParams.obfuscate.targets.length > 0);

/* ---------------------------------------------------------------- 结果 */
console.log(`\n结论: ${failures === 0 ? '全部通过' : failures + ' 项失败'}`);
process.exit(failures === 0 ? 0 : 1);
