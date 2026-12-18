/**
 * "Which sites are in this container", shared by popup and side panel.
 *
 * The problem: the container list says a container exists, but which accounts are in
 * it and on which sites can only be found by switching through sites one at a time.
 * This menu lays it out: one row is one account on one site, and clicking it opens
 * that account in this container.
 *
 * Two things must be right:
 *   1. **Click the row, load that snapshot.** When a site has two accounts, both rows
 *      have the same URL and differ only in snapshot id. Without an id in the row,
 *      every row would do the same thing, turning "choose an account" into "pick a
 *      random one".
 *   2. **Do not reload an account that is already active.** Loading a snapshot wipes
 *      the container's current state for the site and writes it back, at the cost of
 *      a page reload. A user who only wants to "open this page" should not pay that
 *      cost. The background's `openSiteInSession` decides this (using a receipt);
 *      this module does not duplicate the check.
 *
 * It only asks and sends messages. Toasts and refreshes belong to each page, because
 * the buttons differ between the two pages.
 */
import { send } from './rpc.js';
import { openMenu } from './menu.js';
import { t } from './i18n.js';

/**
 * 一行文案：站点名照常，号的名字浅一档（句子里唯一的变量）。
 *
 * 按 `{name}` 把译文切成两段，而不是整句一个颜色 —— 名字单独一档是这个菜单
 * 唯一的层级信号。切完再把 `{domain}` 填进去：两段各自保留自己那半边的语序，
 * 换个语言（动词在前在后、RTL）也不用改代码。
 */
function rowLabel(row) {
  if (!row.name) return t('site.rowPlain', { domain: row.domain });
  const [before, after = ''] = t('site.rowNamed').split('{name}');
  return [
    before.replace('{domain}', row.domain),
    { text: row.name, muted: true },
    after.replace('{domain}', row.domain),
  ];
}

/**
 * 弹出「这个容器里的站点」列表。
 *
 * @returns {Promise<object|null>} 后台的 openSiteInSession 结果；取消返回 null
 */
export async function chooseSiteAndOpen(anchor, session) {
  const data = await send({ type: 'SESSION_SITES', id: session.id });
  const sites = (data && data.sites) || [];

  if (!sites.length) {
    // 空列表也要弹：什么都不发生的话，用户分不清"没有站点"和"点了没反应"
    await openMenu(anchor, {
      ariaLabel: t('site.emptyAria', { name: session.name }),
      items: [{ value: 'none', label: t('site.emptyItem'), disabled: true }],
    });
    return null;
  }

  const byIndex = new Map(sites.map((row, i) => [String(i), row]));
  const picked = await openMenu(anchor, {
    ariaLabel: t('site.listAria', { name: session.name }),
    items: sites.map((row, i) => ({
      value: String(i),
      label: rowLabel(row),
    })),
  });
  if (!picked) return null;

  const row = byIndex.get(picked);
  if (!row) return null;

  const report = await send({
    type: 'OPEN_SITE_IN_SESSION',
    id: session.id,
    domain: row.domain,
    url: row.url,
    snapshotId: row.snapshotId || '',
  });
  return { ...report, row };
}

/** 打开之后该说的一句话。 */
export function siteOpenedMessage(session, result) {
  const domain = (result && result.domain) || (result && result.row && result.row.domain) || '';
  const container = session.name;
  if (result && result.appliedSnapshot) {
    const name = result.row && result.row.name;
    return name
      ? t('site.openedWith', { domain, container, snapshot: name })
      : t('site.openedApplied', { domain, container });
  }
  return t('site.opened', { domain, container });
}
