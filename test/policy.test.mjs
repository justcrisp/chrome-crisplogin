import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  registrableDomain,
  hostMatches,
  hostOf,
  originsFor,
  normalizePolicy,
  makePolicy,
  shouldWipeOnClose,
  shouldWipeOnStartup,
  shouldAutoRestore,
  shouldAutoSwitch,
} from '../src/background/policy.js';

test('registrableDomain：主域与子域归到同一作用域', () => {
  assert.equal(registrableDomain('mail.google.com'), 'google.com');
  assert.equal(registrableDomain('google.com'), 'google.com');
  assert.equal(registrableDomain('a.b.c.example.co.uk'), 'example.co.uk');
  assert.equal(registrableDomain('www.example.com.cn'), 'example.com.cn');
  assert.equal(registrableDomain('x.y.example.com.cn'), 'example.com.cn');
});

test('registrableDomain：托管平台每个用户站点独立', () => {
  assert.equal(registrableDomain('alice.github.io'), 'alice.github.io');
  assert.equal(registrableDomain('a.bob.github.io'), 'bob.github.io');
  assert.equal(registrableDomain('proj.vercel.app'), 'proj.vercel.app');
});

test('registrableDomain：IP 与 localhost 原样返回', () => {
  assert.equal(registrableDomain('127.0.0.1'), '127.0.0.1');
  assert.equal(registrableDomain('localhost'), 'localhost');
  assert.equal(registrableDomain('[::1]'), '[::1]');
  assert.equal(registrableDomain(''), '');
});

test('hostMatches：不做字符串后缀误判', () => {
  assert.equal(hostMatches('example.com', 'example.com'), true);
  assert.equal(hostMatches('a.example.com', 'example.com'), true);
  assert.equal(hostMatches('notexample.com', 'example.com'), false);
  assert.equal(hostMatches('example.com.evil.com', 'example.com'), false);
});

test('hostOf：只认 http/https', () => {
  assert.equal(hostOf('https://A.Example.com/x'), 'a.example.com');
  assert.equal(hostOf('chrome://settings'), '');
  assert.equal(hostOf('about:blank'), '');
  assert.equal(hostOf('not a url'), '');
});

test('originsFor：覆盖 http/https 与子域，且不越界', () => {
  const list = originsFor('example.com', ['app.example.com', 'evil.com', 'example.com']);
  assert.ok(list.includes('https://example.com'));
  assert.ok(list.includes('http://example.com'));
  assert.ok(list.includes('https://app.example.com'));
  assert.ok(!list.some((o) => o.includes('evil.com')));
});

test('originsFor：非默认端口的精确 origin 必须原样保留', () => {
  // localStorage 按完整 origin 存，http://127.0.0.1:3000 与 http://127.0.0.1 是两个桶
  const list = originsFor('127.0.0.1', [], ['http://127.0.0.1:3000']);
  assert.ok(list.includes('http://127.0.0.1:3000'), '带端口的 origin 不能丢');
  assert.ok(list.includes('http://127.0.0.1'), '默认端口也要覆盖');

  const list2 = originsFor('example.com', [], ['https://app.example.com:8443']);
  assert.ok(list2.includes('https://app.example.com:8443'));
  assert.ok(list2.includes('https://app.example.com'), '同时保留默认端口形态');
});

test('originsFor：不属于该域的精确 origin 要丢掉', () => {
  const list = originsFor('example.com', [], ['https://evil.com:8443']);
  assert.ok(!list.some((o) => o.includes('evil.com')));
});

test('shouldWipeOnClose：只剩 0 个标签页才清', () => {
  const pol = makePolicy('example.com', { autoWipe: true });
  assert.equal(shouldWipeOnClose(pol, 0), true);
  assert.equal(shouldWipeOnClose(pol, 1), false);
  assert.equal(shouldWipeOnClose(pol, 3), false);
  assert.equal(shouldWipeOnClose(null, 0), false);
  assert.equal(shouldWipeOnClose(makePolicy('x.com', { autoWipe: false }), 0), false);
});

test('shouldWipeOnStartup：恢复过的容器不许被清', () => {
  const pol = makePolicy('example.com', { wipeOnStartup: true, intentional: true });
  assert.equal(shouldWipeOnStartup(pol), false);
  const pol2 = makePolicy('example.com', { wipeOnStartup: true, intentional: false });
  assert.equal(shouldWipeOnStartup(pol2), true);
  assert.equal(shouldWipeOnStartup(null), false);
});

test('normalizePolicy：丢弃未知字段、修正类型', () => {
  const p = normalizePolicy({
    domain: 'Example.com',
    autoWipe: 'yes',
    wipeHistory: 0,
    evil: 'drop me',
    createdAt: 123,
  });
  assert.equal(p.domain, 'example.com');
  assert.equal(p.autoWipe, true);
  assert.equal(p.wipeHistory, false);
  assert.equal(p.evil, undefined);
  assert.equal(p.createdAt, 123);
});

test('shouldAutoRestore：只有开关开着、记得上次用的快照、且本容器还没用快照时才恢复', () => {
  const on = makePolicy('example.com', { autoSnapshot: true });
  assert.equal(shouldAutoRestore(on, '', 'p1'), true, '本容器还没用快照 → 接着上次用');
  assert.equal(shouldAutoRestore(on, 'p1', 'p1'), false, '已经在用它了，不要反复冻结重载');
  assert.equal(shouldAutoRestore(on, 'p2', 'p1'), false, '本容器已经用了别的号，不许抢');

  assert.equal(shouldAutoRestore(makePolicy('example.com'), '', 'p1'), false);
  assert.equal(shouldAutoRestore(makePolicy('example.com', { autoSnapshot: true }), '', ''), false);
  assert.equal(shouldAutoRestore(null, '', 'p1'), false);
});

test('shouldAutoSwitch：按当前容器的快照判断，别拿域级字段猜', () => {
  const on = makePolicy('example.com', { autoSwitch: true, autoProfile: 'p1' });
  assert.equal(shouldAutoSwitch(on, ''), true);
  assert.equal(shouldAutoSwitch(on, 'p1'), false, '这个容器已经切过去了');
  assert.equal(shouldAutoSwitch(on, 'p2'), true, '别的容器用的是别的号，仍要切');
  assert.equal(shouldAutoSwitch(makePolicy('example.com', { autoProfile: 'p1' }), ''), false);
  assert.equal(shouldAutoSwitch(makePolicy('example.com', { autoSwitch: true }), ''), false);
  assert.equal(shouldAutoSwitch(null, ''), false);
});
