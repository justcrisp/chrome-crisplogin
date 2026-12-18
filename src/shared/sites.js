/**
 * 「这个容器里有哪些站点」—— popup 与侧边栏共用。
 *
 * 解决的问题：容器列表只说明"有这么一个容器"，但容器里到底装了哪些号、
 * 分别在哪几个站上，只能一个一个站切过去看。这个菜单把它摊开：
 * 一行 = 一个站上的一个号，点一下就在这个容器里把它开出来。
 *
 * 两件事必须做对：
 *   1. **点的是哪一行，就灌哪一条快照。** 同一个站存了两个号时，两行的网址
 *      一模一样，差别全在快照 id 上 —— 行里不带 id，点哪行都一样，
 *      等于把"选号"变成了"随机选"。
 *   2. **已经生效的号不再重灌。** 灌快照要抹掉容器里这个站的现状再写回去，
 *      代价是页面重载；用户只是想"打开这一页"时不该付这个代价。
 *      这件事由后台的 `openSiteInSession` 判断（靠收据），这里不重复判断。
 *
 * 只负责"问"和"发消息"，toast 和刷新留给页面自己 —— 两个页面的按钮形态不同。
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
