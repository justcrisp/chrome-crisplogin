/* ============================================================================
 * tools/lib/check.mjs —— `build.mjs --check`：配置与仓库的一致性校验
 *
 * 拦的都是**打包看起来完全成功、装上去才出事**的漂移：
 *   1. manifest.json（镜像）与 login.config.toml 的 [manifest] + [app] 不一致
 *      → 装上去还是旧版本号 / 旧权限，商店审核与用户报障都被带偏；
 *   2. 身份字段不是 __MSG_*，或那个 msg key 词典里根本没有
 *      → chrome://extensions 显示成字面量 `__MSG_extName__`；
 *   3. 版本号不是点分数字 → Chrome 直接拒绝加载；
 *   4. package.json 的 name / version 与配置不一致；
 *   5. 授权服务地址与 Worker 的 SITE_URL + BASE_PATH 对不上
 *      → **所有人激活不了**；
 *   6. 公钥没填 → 验签必然失败（production 算硬错误，staging 只警告）；
 *   7. 评价地址全空 → 那个功能静默不显示（还没上架时正常，发版前该知道）；
 *   8. 页脚三个入口（官网 / 反馈 / 隐私）空着或不是 http(s) / mailto。
 *
 * 注意：**只校验，不产出**。CI 里跑它，比跑一次完整打包快得多。
 * ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import { parseToml } from './toml.mjs';
import { buildManifest, MANIFEST_MSG } from './config.mjs';
import { LOCALE_MESSAGES, readI18n } from '../locales.mjs';

/** 稳定序列化：对象键排序，避免「内容一样、键序不同」被误判成漂移。 */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Chrome 只接受 1~4 段点分数字。 */
const VERSION_RE = /^\d+(\.\d+){0,3}$/;

/**
 * @param {object} opts
 * @param {string} opts.extDir   扩展根目录
 * @param {object} opts.resolved 已按「环境 + 目标」合并好的配置（resolveConfig 的返回值）
 * @param {string} opts.envName  环境名
 * @returns {Promise<{ problems: string[], warnings: string[] }>}
 */
export async function checkConfig({ extDir, resolved, envName, publicMode = false }) {
  const problems = [];
  const warnings = [];

  const manifestPath = path.join(extDir, 'manifest.json');
  const pkgPath = path.join(extDir, 'package.json');
  if (!fs.existsSync(manifestPath)) throw new Error(`找不到 manifest.json：${manifestPath}`);
  const mirror = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const app = resolved.app || {};

  /* ---- 1. 镜像 vs 配置 ------------------------------------------------ */
  const generated = buildManifest(resolved);
  if (stable(generated) !== stable(mirror)) {
    problems.push('manifest.json 与配置的 [manifest] + [app] 不一致'
      + '（回写：node tools/build.mjs --sync-manifest）');
    const keys = new Set([...Object.keys(generated), ...Object.keys(mirror)]);
    for (const key of keys) {
      if (stable(generated[key]) === stable(mirror[key])) continue;
      problems.push(`  · ${key}：配置 ${stable(generated[key])} / 镜像 ${stable(mirror[key])}`);
    }
  }

  /* ---- 2. 身份字段必须是词典里真有的 __MSG_ key ------------------------ */
  const msgNames = new Set(LOCALE_MESSAGES.map((m) => m.name));
  for (const [field, msg] of Object.entries(MANIFEST_MSG)) {
    const value = String(generated[field] || '');
    if (value !== msg.placeholder) {
      problems.push(`${field} 必须是 ${msg.placeholder}（走 _locales 才能跟语言变），实际是 ${JSON.stringify(value)}`);
    }
    const name = msg.placeholder.replace(/^__MSG_|__$/g, '');
    if (!msgNames.has(name)) {
      problems.push(`${msg.placeholder} 在 tools/locales.mjs 的 LOCALE_MESSAGES 里没有对应项 —— 产物 _locales 里不会有这个 key`);
    }
  }

  /* 词典里那三条都得有值（buildMessages 会逐语言拦空段，这里先看总表） */
  const { raw: I18N_RAW } = await readI18n(extDir);
  for (const { i18nKey, name } of LOCALE_MESSAGES) {
    if (typeof I18N_RAW[i18nKey] !== 'string') {
      problems.push(`词典里缺 ${i18nKey}（_locales 的 ${name} 取不到值）`);
    }
  }

  /* ---- 3. 版本号形状 --------------------------------------------------- */
  if (!VERSION_RE.test(String(app.version || ''))) {
    problems.push(`[app].version 是 ${JSON.stringify(app.version)} —— Chrome 只接受点分数字（如 4.3.0），带后缀会直接装不上`);
  }
  if (generated.default_locale !== 'en') {
    problems.push('manifest 必须有 default_locale = "en"（有 _locales 目录时是硬性要求）');
  }

  /* ---- 4. package.json ------------------------------------------------- */
  if (pkg.version !== app.version) {
    problems.push(`package.json 的 version 是 ${pkg.version}，配置里是 ${app.version}`);
  }
  if (pkg.name !== app.id) {
    problems.push(`package.json 的 name 是 ${pkg.name}，配置里 [app].id 是 ${app.id}`);
  }

  /* ---- 5. 授权地址必须与 Worker 对得上 -------------------------------- */
  const deploy = resolved.deploy || {};
  if (!publicMode) {
    const workerCandidates = [
      process.env.CRISP_WORKER_CONFIG,
      path.join(extDir, 'private', 'login.worker.config.toml'),
      path.resolve(extDir, '../../login.worker.config.toml'),
    ].filter(Boolean);
    const workerToml = workerCandidates.find((p) => fs.existsSync(p));
    if (workerToml) {
      const w = parseToml(fs.readFileSync(workerToml, 'utf8'));
      const wv = (w.env && w.env[envName] && w.env[envName].vars) || {};
      const base = w.vars || {};
      const site = String(wv.SITE_URL || base.SITE_URL || '').replace(/\/+$/, '');
      const prefix = String(wv.BASE_PATH || base.BASE_PATH || '').replace(/\/+$/, '');
      const want = `${site}${prefix}`;
      const got = `${String(deploy.api_base || '').replace(/\/+$/, '')}${String(deploy.base_path || '').replace(/\/+$/, '')}`;
      if (site && want !== got) {
        problems.push(`[deploy] 指向 ${got}，但 Worker 的 ${envName} 是 ${want}`);
      }
    }
  }

  /* ---- 6. 公钥 --------------------------------------------------------- */
  /* 留空 = 扩展无法验签，所有激活都会失败。但「还没生成钥匙」是**开发早期**的
     正常状态，所以分环境处理：production 硬错误，staging 只警告。 */
  if (!String(deploy.jwt_public_key_pem || '').includes('BEGIN PUBLIC KEY')) {
    const msg = '[deploy] jwt_public_key_pem 是空的或不是 PEM —— 扩展无法验签，所有激活都会失败'
      + '（生成：node scripts/gen-keys.mjs）';
    if (envName === 'production') problems.push(msg);
    else warnings.push(msg);
  }

  /* ---- 7. 评价入口 ----------------------------------------------------- */
  /* 两个地址都空着是**合法的**（还没上架），但那时候 popup 里那块提示永远不显示
     （storeUrl() 返回空串）。它不会报错，只会安静地少一个功能。 */
  const urls = [String(deploy.store_url_chrome || ''), String(deploy.store_url_edge || '')].filter(Boolean);
  if (!urls.length) {
    warnings.push('[deploy] store_url_chrome / store_url_edge 都是空的 —— 评价提示不会显示（没上架时正常）');
  } else if (urls.length === 1) {
    warnings.push('[deploy] 只填了一个商店地址 —— 另一个浏览器上点「去写评价」会被送到错的商店');
  }

  /* ---- 8. 设置页页脚的三个入口 ----------------------------------------- */
  /* 三个都是「留空 = 整块不显示」。这里只警告，不报错 —— 少一个链接不是故障。
     但 privacy_url 空着要单独说一句：上架审核会看隐私政策入口，用户找不到
     它也是真的会来问。 */
  const footer = [
    ['site_url', '官网'],
    ['feedback_url', '反馈'],
    ['privacy_url', '隐私政策'],
  ];
  for (const [key, label] of footer) {
    const v = String(deploy[key] || '').trim();
    if (!v) {
      warnings.push(`[deploy] ${key} 是空的 —— 设置页页脚不会出现「${label}」入口`);
    } else if (!/^(https?:\/\/|mailto:)/i.test(v)) {
      problems.push(`[deploy] ${key} 是 ${JSON.stringify(v)} —— 只接受 http(s):// 或 mailto:，`
        + '否则页脚会出现一个点了没反应的链接');
    }
  }

  return { problems, warnings };
}
