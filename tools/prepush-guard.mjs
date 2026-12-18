#!/usr/bin/env node
/* ============================================================================
 * tools/prepush-guard.mjs —— 公开仓库推送闸门（pre-push 的实现 + 本地预览）
 *
 * 两种用法：
 *   1. 钩子模式（由 .githooks/pre-push 调用）：
 *        node tools/prepush-guard.mjs <remote-name> <remote-url> < refs
 *      只有目标是 github 时才校验；推 origin（Bitbucket 内部仓库）直接放行。
 *   2. 预览模式（push 前先看本地 commit log 会不会被拦）：
 *        node tools/prepush-guard.mjs --check [--branch=public] [--remote=github]
 *
 * 校验规则（对每个待推送提交）：
 *   · 标题符合 Conventional Commits：type(scope): summary，≤72 字符
 *   · 作者 / 提交者邮箱是允许的 noreply 身份（noreply-crisplogin@crispcrisp.cc 等）
 *   · 提交信息不含内部路径 / 托管地址
 *   · 变更文件不含 private/、真实 *.config.toml、dist/、*.zip、诊断 profile 等
 * ========================================================================== */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const isCheck = argv.includes('--check');
const getOpt = (n, d) => {
  const hit = argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};

const ALLOWED_EMAILS = [
  /^noreply-crisplogin@crispcrisp\.cc$/i,
  /^noreply@/i,
  /@users\.noreply\.github\.com$/i,
];
const SUBJECT_RE = /^(feat|fix|docs|refactor|test|chore|perf|build|ci|revert)(\([a-z0-9._-]+\))?: .{1,72}$/;
const REAL_CONFIGS = new Set(['login.config.toml', 'keym.config.toml', 'pip.config.toml']);

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function forbiddenFile(f) {
  if (f.startsWith('private/') || f.startsWith('.diag-out/') || f.startsWith('.diag-profile/')) return true;
  if (f.startsWith('dist/') || /^dist[-_]/.test(f)) return true;
  if (f.endsWith('.zip') || f === '.DS_Store' || f.endsWith('.config.local.toml')) return true;
  return REAL_CONFIGS.has(f.split('/').pop());
}

function validateCommit(sha) {
  const raw = git(['log', '-1', '--format=%s%x00%b%x00%ae%x00%ce', sha]);
  const [subjectRaw, body = '', ae = '', ce = ''] = raw.split('\0');
  const subject = subjectRaw.trim();
  const reasons = [];

  if (!SUBJECT_RE.test(subject)) {
    reasons.push({ short: '标题不合规', msg: `提交标题不符合 Conventional Commits（≤72 字符）：${subject}` });
  }
  if (!ALLOWED_EMAILS.some((re) => re.test(ae.trim()))) {
    reasons.push({ short: '作者邮箱非 noreply', msg: `作者邮箱不是允许的 noreply 身份：${ae.trim()}` });
  }
  if (!ALLOWED_EMAILS.some((re) => re.test(ce.trim()))) {
    reasons.push({ short: '提交者邮箱非 noreply', msg: `提交者邮箱不是允许的 noreply 身份：${ce.trim()}` });
  }
  if (/\/Users\/|\/home\/[a-z]|Dropbox|bitbucket\.org|gitee\.com/i.test(body)) {
    reasons.push({ short: '含内部路径/地址', msg: '提交信息包含内部路径或托管地址' });
  }
  const files = git(['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', sha])
    .split('\n').map((s) => s.trim()).filter(Boolean);
  const bad = files.filter(forbiddenFile);
  if (bad.length) {
    reasons.push({
      short: `含禁止文件(${bad[0]}${bad.length > 1 ? ` 等${bad.length}个` : ''})`,
      msg: `包含禁止文件：${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` 等 ${bad.length} 个` : ''}`,
    });
  }
  return { sha, subject, author: ae.trim(), reasons };
}

function commitRange(localSha, remoteSha) {
  if (!remoteSha || /^0+$/.test(remoteSha)) return localSha;
  try {
    git(['cat-file', '-e', `${remoteSha}^{commit}`]);
    return `${remoteSha}..${localSha}`;
  } catch {
    return localSha;
  }
}

function revList(range) {
  try {
    return git(['rev-list', range]).split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/* ---------------------------------------------------------------- 预览模式 */

if (isCheck) {
  const remote = getOpt('remote', 'github');
  const branch = getOpt('branch', git(['rev-parse', '--abbrev-ref', 'HEAD']).trim());
  if (!/github/i.test(remote)) {
    console.log(`目标 ${remote}（内部仓库）：不做公开规范校验，放行。`);
    process.exit(0);
  }
  const shas = revList(branch).reverse();          // 旧 → 新
  console.log(`目标：${remote}（模拟推送） · 分支：${branch} · 待推送提交：${shas.length}`);
  let bad = 0;
  for (const sha of shas) {
    const r = validateCommit(sha);
    if (!r.reasons.length) {
      console.log(`  ✓ ${sha.slice(0, 7)} ${r.subject}`);
    } else {
      bad++;
      const title = r.subject.length > 56 ? `${r.subject.slice(0, 55)}…` : r.subject;
      console.log(`  ✗ ${sha.slice(0, 7)} ${title}  ← ${r.reasons.map((x) => x.short).join(' / ')}`);
    }
  }
  console.log(bad
    ? `\n结论：阻止 push（${bad}/${shas.length} 个提交不合格）`
    : `\n结论：允许 push（${shas.length} 个提交全部合格）`);
  process.exit(bad ? 1 : 0);
}

/* ---------------------------------------------------------------- 钩子模式 */

const remoteName = argv[0] || '';
const remoteUrl = argv[1] || '';
if (!/github/i.test(`${remoteName} ${remoteUrl}`)) process.exit(0);

let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* ignore */ }
const refLines = stdin.split('\n').map((s) => s.trim()).filter(Boolean);
if (!refLines.length) process.exit(0);

const seen = new Set();
let failed = 0;
for (const line of refLines) {
  const [, localSha, , remoteSha] = line.split(/\s+/);
  if (!localSha || /^0+$/.test(localSha)) continue;
  for (const sha of revList(commitRange(localSha, remoteSha))) {
    if (seen.has(sha)) continue;
    seen.add(sha);
    const r = validateCommit(sha);
    if (!r.reasons.length) continue;
    failed++;
    console.error(`✗ [${sha.slice(0, 8)}] ${r.subject}`);
    for (const x of r.reasons) console.error(`    - ${x.msg}`);
  }
}

if (failed) {
  console.error(`\n推送已阻止：目标 ${remoteName}（${remoteUrl}），${failed} 个提交不合格。`);
  console.error('先运行 node tools/prepush-guard.mjs --check 预览；内部历史不要推到 GitHub。');
  process.exit(1);
}
process.exit(0);
