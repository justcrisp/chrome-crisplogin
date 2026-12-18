/**
 * 「访问时不留历史」（wipeHistory）与页面前进/后退的冲突。
 *
 * 背景：`chrome.history.deleteUrl` 删的不只是历史库里那一条 —— 同一个 URL 的
 * 会话历史条目（前进/后退栈）会一起被摘掉。GSC 提交站点地图后那个 HTML 对话框
 * 靠「压一条同 URL 的 modal 条目 + 关闭时 go(-1)」实现，前一条被删掉之后
 * 一次 go(-1) 就跳到了控制台首页，再退一格直接出了站点。
 *
 * 所以规则是：**这个地址还开在某个标签页里时，一条历史都不许删。**
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';

function seedEnv() {
  return createMockChrome({
    history: [
      { url: 'https://example.com/a', title: 'a', lastVisitTime: 1 },
      { url: 'https://example.com/b', title: 'b', lastVisitTime: 2 },
      { url: 'https://other.com/c', title: 'c', lastVisitTime: 3 },
    ],
    tabs: [{ id: 1, url: 'https://example.com/a' }],
  });
}

const urls = (env) => env.history.map((h) => h.url);

test('访问清理：地址还开在标签页里时不删（删了会把前进/后退栈一起抠掉）', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeHistory: true, autoWipe: true });

  await app.handleVisit({ url: 'https://example.com/a' });

  assert.deepEqual(
    urls(env),
    ['https://example.com/a', 'https://example.com/b', 'https://other.com/c'],
    '开着的这一页一条都不能删'
  );
});

test('访问清理：没有标签页开着它时才删', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeHistory: true, autoWipe: true });

  await app.handleVisit({ url: 'https://example.com/b' });

  assert.deepEqual(urls(env), ['https://example.com/a', 'https://other.com/c']);
});

test('访问清理：标签页导航走之后，同一条历史才允许删', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeHistory: true, autoWipe: true });

  await app.handleVisit({ url: 'https://example.com/a' });
  assert.ok(urls(env).includes('https://example.com/a'), '开着的时候要保留');

  env.tabs.get(1).url = 'https://example.com/b';
  await app.handleVisit({ url: 'https://example.com/a' });
  assert.ok(!urls(env).includes('https://example.com/a'), '走开之后才删');
});

test('访问清理：wipeHistory 关着时一条都不删', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeHistory: false, autoWipe: false });

  await app.handleVisit({ url: 'https://example.com/b' });

  assert.equal(env.history.length, 3);
});

test('访问清理：查不到标签页时宁可留着历史，也不动页面的前进/后退', async () => {
  const env = seedEnv();
  const app = createApp(env.chrome);
  await app.setPolicy('example.com', { wipeHistory: true, autoWipe: true });
  env.chrome.tabs.query = async () => {
    throw new Error('boom');
  };

  await app.handleVisit({ url: 'https://example.com/b' });

  assert.ok(urls(env).includes('https://example.com/b'), '查询失败时要保守，不删');
});
