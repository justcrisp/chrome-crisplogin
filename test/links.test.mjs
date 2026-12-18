/**
 * links.test.mjs —— 设置页页脚那三个入口（官网 / 反馈 / 隐私政策）
 *
 * 钉的是「留空就不显示」这条判据。它不是洁癖：
 *   · 地址还没配就画一个按钮，用户点了没反应（或者跳到一个 __CG_ 开头的地址），
 *     这是最容易在发版前漏掉、又最容易被用户当成"扩展坏了"的一类问题；
 *   · 反过来，把空串当成"没配"而**不**渲染整行，页脚就少一块 —— 这件事
 *     没人会报障，但审核会看隐私政策入口在不在。
 *
 * 所以两个方向都要测：全填 → 三条都在；一条都不填 → 空数组；只填一条 → 只出现那一条。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadInjected, loadVerbatim } from './inject.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LINKS_SRC = join(ROOT, 'src', 'shared', 'links.js');

const cfg = (site, feedback, privacy) => ({
  CG_SITE_URL: { kind: 'jsstr', value: site },
  CG_FEEDBACK_URL: { kind: 'jsstr', value: feedback },
  CG_PRIVACY_URL: { kind: 'jsstr', value: privacy },
});

test('links：没打包（占位串还在）时一条都不给', async () => {
  const mod = await loadVerbatim(LINKS_SRC);
  assert.deepEqual(mod.footerLinks(), [],
    '源码状态下占位串不匹配 http(s) / mailto，必须判成"没配"');
});

test('links：三个地址都填了 → 按 官网 / 反馈 / 隐私 的顺序返回', async () => {
  const mod = await loadInjected(LINKS_SRC, cfg(
    'https://example.com/en/',
    'mailto:support@example.com',
    'https://example.com/legal/privacy/',
  ));
  const got = mod.footerLinks();
  assert.deepEqual(got.map((l) => l.id), ['site', 'feedback', 'privacy']);
  assert.deepEqual(got.map((l) => l.key), ['ft.site', 'ft.feedback', 'ft.privacy']);
  assert.equal(got[2].url, 'https://example.com/legal/privacy/');
});

test('links：只填了反馈 → 只出现反馈（空的那两个整块不渲染）', async () => {
  const mod = await loadInjected(LINKS_SRC, cfg('', 'mailto:support@example.com', ''));
  const got = mod.footerLinks();
  assert.equal(got.length, 1);
  assert.equal(got[0].id, 'feedback');
});

test('links：不是 http(s) / mailto 的值被过滤（不给点了没反应的链接）', async () => {
  const mod = await loadInjected(LINKS_SRC, cfg(
    'example.com/en/',            // 少了协议：浏览器会当成相对路径
    'javascript:alert(1)',        // 危险协议
    '  https://ok.example/p  ',   // 前后空白要 trim 掉
  ));
  const got = mod.footerLinks();
  assert.deepEqual(got.map((l) => l.id), ['privacy']);
  assert.equal(got[0].url, 'https://ok.example/p');
});

test('links：mailto 不开新标签页，http(s) 开', async () => {
  const mod = await loadInjected(LINKS_SRC, cfg('https://a.example/', 'mailto:x@y.z', ''));
  assert.equal(mod.opensNewTab('https://a.example/'), true);
  assert.equal(mod.opensNewTab('mailto:x@y.z'), false,
    'mailto 开新标签页只会留下一个空白页');
});
