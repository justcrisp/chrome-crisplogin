/**
 * Browsing history layer.
 *
 * Why not browsingData.history?
 *   The official docs state that the origins filter does not support history.
 *   Passing it clears the entire browser history. Clearing history per domain
 *   therefore has to go through history.search plus history.deleteUrl.
 */
import { hostMatches, hostOf } from './policy.js';

const PAGE = 2000;
const MAX_ROUNDS = 20;

export function createHistory(chrome) {
  /** 搜索该域的条目，只保留 host 真正匹配的（search 的 text 会命中标题里的字样）。 */
  async function find(domain, limit = PAGE) {
    let items = [];
    try {
      items = await chrome.history.search({ text: domain, startTime: 0, maxResults: limit });
    } catch {
      return [];
    }
    return (items || []).filter((it) => {
      const h = hostOf(it.url);
      return h && hostMatches(h, domain);
    });
  }

  /** 清空该域历史，返回删除条数。分批删，直到没有命中。 */
  async function purge(domain) {
    let deleted = 0;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const hits = await find(domain);
      if (!hits.length) break;
      let progressed = 0;
      for (const it of hits) {
        try {
          await chrome.history.deleteUrl({ url: it.url });
          deleted++;
          progressed++;
        } catch {
          /* 单条失败继续 */
        }
      }
      if (!progressed) break; // 一条都删不掉，避免死循环
      if (hits.length < PAGE) break;
    }
    return deleted;
  }

  /** 统计条数（上限 500，够 UI 展示，避免大历史卡住）。 */
  async function count(domain) {
    const hits = await find(domain, 500);
    return { count: hits.length, capped: hits.length >= 500 };
  }

  /** 单条删除，用于 onVisited 实时清理。 */
  async function dropUrl(url) {
    try {
      await chrome.history.deleteUrl({ url });
      return true;
    } catch {
      return false;
    }
  }

  return { find, purge, count, dropUrl };
}
