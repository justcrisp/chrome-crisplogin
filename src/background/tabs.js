/**
 * 标签页层：找到某域的标签页、冻结、重新打开。
 *
 * 为什么要"冻结"（先导航到 about:blank）？
 *   抹 cookie 的那一刻，页面里的 JS 还在跑。有心跳/埋点的站点会立刻把 cookie
 *   重新写回去（尤其是短周期的 token 刷新），于是"刚清完就又被写回来了"。
 *   先把标签页导航到 about:blank 把页面的 JS 上下文干掉，再清，才干净。
 */
import { hostMatches, hostOf } from './policy.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 在页面上下文里执行：清掉"标签页级"的痕迹。
 *
 * 为什么单独处理这两样？
 *  - sessionStorage **不在** browsingData 的支持列表里，而且它跟着标签页跨导航存活 ——
 *    我们"跳到空白页再跳回来"的流程正好会把它原样保住，不清就等于没清。
 *  - window.name 同样跨导航存活，是经典的 evercookie 载体。
 * 必须自包含，不能引用外部变量。
 */
function clearTabState() {
  try {
    window.name = '';
  } catch (e) {
    /* ignore */
  }
  try {
    sessionStorage.clear();
  } catch (e) {
    /* 存储被禁用 */
  }
}

export function createTabs(chrome) {
  async function listFor(domain) {
    let all = [];
    try {
      all = await chrome.tabs.query({});
    } catch {
      return [];
    }
    return (all || []).filter((t) => {
      const h = hostOf(t.url || '');
      return h && hostMatches(h, domain);
    });
  }

  async function queryAll() {
    try {
      return (await chrome.tabs.query({})) || [];
    } catch {
      return [];
    }
  }

  /** 等待标签页真的落到 about:blank（最多 600ms，避免无限等待）。 */
  async function waitForBlank(tabIds) {
    const deadline = Date.now() + 600;
    let pending = new Set(tabIds);
    while (pending.size && Date.now() < deadline) {
      for (const id of [...pending]) {
        try {
          const t = await chrome.tabs.get(id);
          if (!t || !t.url || t.url.startsWith('about:blank')) pending.delete(id);
        } catch {
          pending.delete(id); // 标签页已关闭，无需等待
        }
      }
      if (pending.size) await sleep(25);
    }
  }

  /**
   * 冻结一批标签页，返回 [{tabId, url}] 以便稍后恢复。
   * 只处理 http(s) 页面；chrome:// 之类跳过。
   */
  async function freeze(tabs) {
    const frozen = [];
    for (const t of tabs) {
      const url = t.url || '';
      if (!/^https?:/i.test(url)) continue;

      // 先清标签页级痕迹（sessionStorage / window.name），再冻结
      try {
        await chrome.scripting.executeScript({ target: { tabId: t.id }, func: clearTabState });
      } catch {
        /* 页面还没加载完 / 被策略阻止，跳过这一步，后面仍会清 cookie 与站点数据 */
      }

      try {
        await chrome.tabs.update(t.id, { url: 'about:blank' });
        frozen.push({ tabId: t.id, url });
      } catch {
        /* 标签页可能已被关闭 */
      }
    }
    await waitForBlank(frozen.map((f) => f.tabId));
    return frozen;
  }

  /** 把冻结的标签页导航回原地址。mapUrl 用于自定义容器给 URL 加容器标记。 */
  async function reopen(frozen, mapUrl = null) {
    for (const f of frozen || []) {
      try {
        const url = mapUrl ? mapUrl(f.url) : f.url;
        await chrome.tabs.update(f.tabId, { url });
      } catch {
        /* 标签页已关闭 */
      }
    }
  }

  /**
   * 开一个新标签页。
   *
   * `index` 是"插在第几个位置"（0 基，按窗口算）——「临近 Tab」就靠它：
   * 不传的话 Chrome 把新标签页放到标签栏最末尾，跨过好几个别的容器的标签页。
   */
  async function openUrl(url, { windowId, active = true, index } = {}) {
    const props = { url, active };
    if (windowId) props.windowId = windowId;
    if (Number.isFinite(index) && index >= 0) props.index = Math.trunc(index);
    try {
      return await chrome.tabs.create(props);
    } catch {
      return null;
    }
  }

  async function listWindow(windowId) {
    try {
      return await chrome.tabs.query({ windowId });
    } catch {
      return [];
    }
  }

  async function remove(tabId) {
    try {
      await chrome.tabs.remove(tabId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 把一个标签页加进容器的标签组。
   * groupId 属于某个窗口，所以容器用 { windowId: groupId } 记录。
   */
  async function groupTab(tab, groupId, { createWindowId, title, color } = {}) {
    if (!tab || tab.pinned) return -1;
    const tabIds = [tab.id];
    let target = Number.isFinite(groupId) && groupId >= 0 ? groupId : -1;

    if (target >= 0) {
      try {
        await chrome.tabs.group({ tabIds, groupId: target });
      } catch {
        target = -1;
      }
    }
    if (target < 0) {
      try {
        target = await chrome.tabs.group({
          tabIds,
          createProperties: { windowId: createWindowId || tab.windowId },
        });
      } catch {
        return -1;
      }
    }
    try {
      if (title && chrome.tabGroups && chrome.tabGroups.update) {
        await chrome.tabGroups.update(target, {
          title,
          color: color || 'blue',
          collapsed: false,
        });
      }
    } catch {
      /* 组可能刚被用户合并 / 删除 */
    }
    return target;
  }

  async function ungroup(tabIds) {
    if (!tabIds || !tabIds.length || !chrome.tabs.ungroup) return;
    try {
      await chrome.tabs.ungroup(tabIds);
    } catch {
      /* ignore */
    }
  }

  return { listFor, queryAll, listWindow, freeze, reopen, openUrl, remove, groupTab, ungroup };
}
