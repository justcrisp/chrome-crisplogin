/**
 * config-pipeline.test.mjs —— 扩展的「配置 → 产物」这条链路
 *
 * 这里钉的不是功能，是**几件一旦坏了就静默出事的事**：
 *   1. login.config.toml 与 manifest.json / package.json 的版本号、名字一致；
 *      漂了的表现是「装上去还是旧版本号」，商店审核与用户报障都会被带偏。
 *   2. 授权服务地址与 Worker 的 SITE_URL + BASE_PATH 对得上；
 *      漂了的表现是**所有人激活不了**，而打包看起来完全成功。
 *   3. src/shared/license.js 里不许把地址写死 —— 写死就等于打包注入失效，
 *      staging 包会去打生产接口（或者反过来）。
 *   4. lib/online-license.js 必须是**经典脚本**（不能出现 export / import）：
 *      它是 test/license-parity 与 crispip 对齐的那份，一旦改成 ESM，
 *      那层「两个产品对同一件事叫同一个名字」的保护就悄悄失效了。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('build --check：配置与 manifest.json / package.json / Worker 一致', () => {
  // 失败时 execFileSync 会抛，并把 stderr 带在 message 里 —— 不用自己拼输出
  execFileSync(process.execPath, [join(ROOT, 'tools', 'build.mjs'), '--check'], {
    cwd: ROOT,
    stdio: 'pipe',
  });
});

test('授权服务地址是占位符，不是写死的域名', () => {
  const src = readFileSync(join(ROOT, 'src', 'shared', 'license.js'), 'utf8');

  assert.ok(
    !/https?:\/\/(?!\.\.\.)/.test(src.replace(/^\s*\*.*$/gm, '')),
    'src/shared/license.js 的代码里出现了写死的 URL —— 地址必须由 tools/build.mjs 注入，'
    + '否则 staging 包会去打生产接口'
  );
  assert.match(src, /__CG_LICENSE_API_BASE__/, 'apiBase 占位符不见了');
  assert.match(src, /__CG_LICENSE_PUBLIC_KEY_PEM__/, '公钥占位符不见了');
});

test('两个数字型配置用 typeof 守卫，不裸引用占位符', () => {
  const src = readFileSync(join(ROOT, 'src', 'shared', 'license.js'), 'utf8');

  // 裸引用未声明的标识符会抛 ReferenceError，整个模块连带 popup 一起打不开
  assert.match(src, /typeof __CG_LICENSE_REFRESH_MIN__ !== 'undefined'/, 'refreshMinutes 要 typeof 守卫');
  assert.match(src, /typeof __CG_LICENSE_GRACE_DAYS__ !== 'undefined'/, 'graceDays 要 typeof 守卫');
});

test('lib/online-license.js 是经典脚本（没有 export / import）', () => {
  const src = readFileSync(join(ROOT, 'lib', 'online-license.js'), 'utf8');

  /* 它不是「风格问题」：test/license-parity.test.mjs 用 new Function 载入两边，
     出现 export 会直接 SyntaxError，那层保护就失效了。 */
  assert.ok(!/^\s*export\s/m.test(src), 'lib/online-license.js 里不能有 export');
  assert.ok(!/^\s*import\s.+from\s/m.test(src), 'lib/online-license.js 里不能有 import');
  assert.match(src, /root\.CgOnlineLicense\s*=/, '必须挂到 root.CgOnlineLicense');
});

test('授权码前缀与 Worker 签发的一致', async () => {
  const lib = readFileSync(join(ROOT, 'lib', 'online-license.js'), 'utf8');
  const m = /const KEY_PREFIXES = \[([^\]]+)\]/.exec(lib);
  assert.ok(m, '找不到 KEY_PREFIXES');
  const clientPrefixes = m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean);

  const workerPath = join(ROOT, '..', '..', 'worker', 'src', 'lib', 'license-key.js');
  if (!existsSync(workerPath)) return;   // 扩展被单独拷出去时跳过
  const svc = await import(workerPath);
  assert.deepEqual(
    [...clientPrefixes].sort(), [...svc.KEY_PREFIXES].sort(),
    '扩展认的授权码前缀与 Worker 签发的不一致 —— 那一类码会被当成无效码'
  );
});
