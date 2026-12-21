// "/": a one-screen explainer (nothing secret is served), plus the groups this phone already knows.
// Also the plain message screen used for broken links.
import type { MemberId, State } from "../src/core/types.ts";
import { brandBar, button, h, icon, replaceKids, runBusy, stamp, statusLine, type Kid } from "./dom.ts";
import { dashboardUrl, fmtDay, justNow, tabUrl } from "./links.ts";
import { getConfig } from "./api.ts";
import { GroupData } from "./groupdata.ts";
import { dayRates, groupSummary, HomeStats, type Loaded } from "./home-stats.ts";
import { canFindTabs, dropIfGone, findMyTabs, syncMyTabs } from "./mytabs.ts";
import { invitesSection, refreshInvites } from "./invites.ts";
import { listAll, loadGroup, saveGroup, type GroupStore } from "./store.ts";
import { homeSummary, otherOf, tabMemo } from "./tab-view.ts";
import { waysOffered, waysSpot } from "./ways-all.ts";

/**
 * "/". With tabs about (this phone knows one, or the server makes them): People (each friend you keep a tab with) and
 * Groups, each with where you stand as last seen, then refreshed in the background; closed and hidden ones in a quiet
 * fold. Above them where you stand across all of it, under them what you spent (web/home-stats.ts). Otherwise exactly
 * the page it always was.
 */
export function renderHome(root: HTMLElement): void {
  const all = listAll();
  // which page: People and Groups when this phone knows a tab, or when the server makes tabs and this phone has a
  // group; otherwise the explainer. What the server allows is remembered, so the page is drawn once, right, without
  // first showing the other one; a first visit waits for the server's answer (briefly; "Loading…" until then).
  const which = (c: HomeConfig | null): string =>
    (all.some((g) => g.store.tab) || (c?.tabs && all.length) ? `split:${c?.member_tabs === true}:${c?.member_tabs === true && c.tick_sync}` : "classic") + `:${c?.pay_to === true}`;
  let shown = "";
  const show = (c: HomeConfig | null) => {
    const w = which(c);
    if (w === shown) return;
    shown = w;
    waysOn = c?.pay_to === true;
    if (w.startsWith("classic")) classicHome(root);
    else {
      const [, start, find] = w.split(":");
      findable = find === "true";
      splitHome(root, start === "true");
    }
  };
  const kept = keptConfig();
  if (kept) show(kept);
  const wait = kept ? null : setTimeout(() => show(null), 1500);
  void getConfig().then((c) => {
    if (wait) clearTimeout(wait);
    // offline: the page as remembered (or the explainer on a first visit), nothing kept
    if (!c.reached) return show(kept);
    keepConfig({ tabs: c.tabs, member_tabs: c.member_tabs, tick_sync: c.tick_sync, pay_to: c.pay_to });
    show(c);
  });
  // coming back to the page (a Home Screen app stays open for days): what was started elsewhere meanwhile
  const again = () => {
    if (document.visibilityState !== "visible" || !shown.startsWith("split")) return;
    redraw();
    // back from a group with a new entry: at once, whatever was looked at a moment ago
    if (!justNow(refreshedAt, 5_000) || listAll().some((g) => unseen(g) || stats?.behind(g))) void refreshAll(root);
  };
  // what this page lists was changed on another page or in another window ("Not you?", a tab started or closed)
  const redraw = () => {
    if (shown.startsWith("split") && listed() !== listedAs) splitHome(root, startable);
  };
  document.addEventListener("visibilitychange", again);
  window.addEventListener("storage", (e) => {
    if (e.key !== null && !e.key.startsWith("chit:g:")) return;
    redraw();
    // someone is known now in a record this page hasn't looked at: its numbers belong in the total
    const now = new Set(listAll().map(lookedKey));
    for (const k of looked) if (!now.has(k)) looked.delete(k);
    if (refreshedAt && shown.startsWith("split") && listAll().some(unseen)) void refreshAll(root);
  });
  window.addEventListener("pageshow", (e) => e.persisted && again());
}

type HomeConfig = { tabs: boolean; member_tabs: boolean; tick_sync: boolean; pay_to: boolean };
const HOME_CONFIG_KEY = "chit:home-config";

/** What the server allowed last time (tabs), for drawing "/" at once. */
function keptConfig(): HomeConfig | null {
  try {
    const v = JSON.parse(localStorage.getItem(HOME_CONFIG_KEY) ?? "null") as unknown;
    if (v && typeof v === "object" && typeof (v as HomeConfig).tabs === "boolean" && typeof (v as HomeConfig).member_tabs === "boolean") return { ...(v as HomeConfig), tick_sync: (v as HomeConfig).tick_sync === true, pay_to: (v as HomeConfig).pay_to === true };
  } catch {
    /* none */
  }
  return null;
}

function keepConfig(c: HomeConfig): void {
  try {
    localStorage.setItem(HOME_CONFIG_KEY, JSON.stringify(c));
  } catch {
    /* drawn again next time */
  }
}

/** "Ways to pay me" for all groups at once: offered when the server takes it (PAY_TO_WRITES) and this device knows the
 * person somewhere; made once per visit, so a redraw of the lists keeps what is typed and ticked there. */
let waysOn = false;
let waysEl: HTMLElement | null = null;
const ways = (): HTMLElement | null => (waysOffered(waysOn) ? (waysEl ??= waysSpot()) : null);

/** A group archived (as this phone last saw it on its page) goes under Archived, out of the way. */
function archivedFold(list: Array<{ group: string; name: string; viewKey: string }>): HTMLElement | null {
  if (!list.length) return null;
  return h(
    "details",
    "fold quiet-fold arch-fold",
    h("summary", null, `Archived (${list.length})`),
    h("ul", "card grouplist", ...list.map((g) => h("li", null, h("a", { class: "grouplink", attrs: { href: dashboardUrl(location.origin, g.group, g.viewKey) } }, h("span", null, g.name), icon("arrow"))))),
  );
}

function classicHome(root: HTMLElement): void {
  const all = listAll();
  const mine = all.filter((g) => g.store.archived === undefined);
  const old = all.filter((g) => g.store.archived !== undefined);
  const steps: Array<[string, Kid]> = [
    ["One person makes a group", "and sends each friend a join link."],
    ["Everyone connects their own Claude", h("span", null, "and logs receipts by chat:", h("span", "bubble", "with tip 140k ARS, I had the empanadas, the rest is Ben and Cy"))],
    ["This page shows who owes whom", "per currency or in one, with every entry checked on your phone."],
  ];
  // someone who already has groups came for them: they go first, the explainer after. No groups yet: one quiet line
  // in that place says where a group comes from (a link someone sends).
  const groups = all.length
      ? h(
          "section",
          "sec",
          h("h2", null, "Your groups"), h("p", "muted", "The ones this phone has opened."),
          mine.length
            ? h(
                "ul",
                "card grouplist",
                ...mine.map((g) =>
                  h("li", null, h("a", { class: "grouplink", attrs: { href: dashboardUrl(location.origin, g.group, g.viewKey) } }, h("span", null, g.name), icon("arrow"))),
                ),
              )
            : null,
          archivedFold(old),
        )
      : h(
          "p",
          "home-first",
          "Got an invite link? Open it on this phone. A link to start your own group works the same way, or ",
          h("a", { attrs: { href: "/new" } }, "paste its code here"),
          ".",
        );
  // MEMBER_GROUPS: "Ana added you to Rio Carnival · Join", when the server has any for this device's person
  const added = invitesSection(() => classicHome(root));
  void refreshInvites().then((changed) => changed && document.body.contains(root) && location.pathname === "/" && classicHome(root));
  replaceKids(
    root,
    brandBar(),
    added,
    groups,
    ways(),
    h("h1", "hero", "Tell your Claude what happened. It keeps the books."),
    h("p", "lede", "An agent-first expense splitter for a few friends on the road."),
    h("ol", "how", ...steps.map(([a, b], i) => h("li", null, h("span", "num", String(i + 1)), h("div", null, h("p", "how-a", a), h("p", "how-b", b))))),
    h(
      "div",
      "card trust",
      stamp("signed"),
      h("p", null, "Every entry is signed by a person's passkey or their Claude key. Nothing is edited or deleted: a fix is a new entry. Your phone re-checks all of it."),
    ),
    all.length ? h("p", "muted center", "Got a link? Open it as you got it. No link? Ask the person who runs your group.") : null,
  );
}

/** A tab is quiet (in the fold) when closed, or hidden by hand with nothing new since. */
function quiet(s: GroupStore): boolean {
  return !!s.tab?.closed || (s.hidden !== undefined && (s.summary?.seq ?? 0) <= s.hidden);
}

let refreshedAt = 0;
/** the groups' records are longer than a tab's: coming back to the page looks at them again after a minute */
let groupsAt = 0;
const GROUPS_EVERY_MS = 60_000;
/** what the rows were drawn from, to see whether another window changed it */
const listed = () => JSON.stringify(listAll().map(({ group, name, store: s }) => [group, name, s.me?.cred, s.summary?.text, s.tab, s.archived, s.hidden, s.tabs_link?.token, s.tick_link?.token]));
let listedAs = "";
/** the records looked at in this visit, each with who is known here in it */
const looked = new Set<string>();
const lookedKey = (g: ReturnType<typeof listAll>[number]) => `${g.group} ${g.store.me?.cred ?? ""}`;
const unseen = (g: ReturnType<typeof listAll>[number]) => !!g.store.me && !looked.has(lookedKey(g));
/** the person's numbers across all of it: one pair of elements for the whole visit, whatever is redrawn around them */
let stats: HomeStats | null = null;
/** "Find my tabs" is offered (the server keeps device proofs and lets members start tabs) */
let findable = false;
/** what the last "Find my tabs" came to, when nothing new did */
let foundNote = "";
/** "+ With a friend" is offered (the server lets members start tabs): kept for the redraw after the refresh */
let startable = false;

function splitHome(root: HTMLElement, canStart: boolean): void {
  startable ||= canStart;
  canStart = startable;
  listedAs = listed();
  stats ??= new HomeStats(() => {
    groupsAt = 0;
    void refreshAll(root);
  });
  stats.draw();
  const all = listAll();
  const tabs = all.filter((g) => g.store.tab);
  const groups = all.filter((g) => !g.store.tab);
  const open = tabs.filter((g) => !quiet(g.store));
  const folded = tabs.filter((g) => quiet(g.store));
  // only someone in a group (with their passkey on this phone) can start one
  const start = canStart && groups.some((g) => g.store.me) ? h("a", { class: "btn small with-friend", attrs: { href: tabUrl(location.origin, "") } }, icon("plus", "icon sm"), h("span", null, "With a friend")) : null;
  const row = (g: (typeof all)[number]) =>
    h(
      "li",
      { attrs: { "data-g": g.group } },
      h(
        "a",
        { class: "grouplink", attrs: { href: dashboardUrl(location.origin, g.group, g.viewKey) } },
        h("span", "gl-main", h("span", "gl-name", g.name), g.store.summary?.text ? h("span", "gl-sum", g.store.summary.text) : null),
        icon("arrow"),
      ),
    );
  const people = h(
    "section",
    "sec home-people",
    h("div", "home-head", h("h2", null, "People"), start),
    open.length ? h("ul", "card grouplist", ...open.map(row)) : h("p", "muted", start ? "Splitting with one friend? Tap “With a friend”." : "Nobody yet. A friend's link brings them here."),
    folded.length ? h("details", "fold quiet-fold", h("summary", null, `Closed and hidden (${folded.length})`), h("ul", "card grouplist", ...folded.map(row))) : null,
  );
  people.append(...findRow(root));
  const live = groups.filter((g) => g.store.archived === undefined);
  const groupSec = groups.length
    ? h("section", "sec home-groups", h("h2", null, "Groups"), live.length ? h("ul", "card grouplist", ...live.map(row)) : null, archivedFold(groups.filter((g) => g.store.archived !== undefined)))
    : null;
  // a device that knows nobody yet (a group only looked at here): where the numbers would come from
  const hint = !stats.on && live.length ? h("p", "muted small home-hint", "Your totals show here once this device knows you: open a group and tap “This is me”.") : null;
  root.classList.add("home");
  replaceKids(
    root,
    brandBar(stats.on ? stats.tool : null, stats.on ? stats.band : null),
    h("div", "home-grid", h("div", "home-lists", invitesSection(() => splitHome(root, startable)), people, groupSec, hint, ways()), stats.on ? stats.card : null),
    h("p", "muted center", groups.length ? "Got a link? Open it as you got it." : "Got an invite link? Open it on this phone."),
  );
  if (!refreshedAt) void refreshAll(root);
}

/** A tab started on another device or in another browser is not here until this one is proved the person's: one quiet
 * line and a button, gone once it is (they then come over by themselves). */
function findRow(root: HTMLElement): HTMLElement[] {
  if (!findable || !canFindTabs()) return foundNote ? [h("p", "muted small find-tabs", foundNote)] : [];
  const status = statusLine();
  const btn = button("Find my tabs", "btn small", "key");
  btn.addEventListener("click", () => {
    void runBusy(
      btn,
      status,
      async (step) => {
        const n = await findMyTabs(step);
        foundNote = n ? "" : "No others: every tab of yours is here.";
        splitHome(root, startable);
        void refreshAll(root);
      },
      (err) => (err instanceof Error ? err.message : String(err)),
    );
  });
  return [h("div", "find-tabs", h("p", "muted small", "Started one on another device or in another browser?"), btn, status)];
}

/** In the background: the person's tabs from their other devices, then every record here that is someone's, checked
 * again: where they stand in each now, and the numbers across all of it. The page is redrawn only for what changed. */
function refreshAll(root: HTMLElement): Promise<void> {
  // one at a time: one asked for meanwhile follows
  return (refreshing = (refreshing ?? Promise.resolve()).then(() => refresh(root)).catch(() => undefined));
}
let refreshing: Promise<void> | null = null;

async function refresh(root: HTMLElement): Promise<void> {
  refreshedAt = Date.now();
  dayRates.retry();
  const onPage = () => document.body.contains(root) && location.pathname === "/";
  if ((await syncMyTabs()) && onPage()) splitHome(root, startable);
  if ((await refreshInvites()) && onPage()) splitHome(root, startable);
  const groupsToo = !justNow(groupsAt, GROUPS_EVERY_MS);
  if (groupsToo) groupsAt = Date.now();
  const list = listAll().filter((g) => g.store.tab || (g.store.me && (groupsToo || unseen(g) || stats?.behind(g))));
  for (const g of list) looked.add(lookedKey(g));
  const loaded = new Map<string, Loaded>();
  const nobody = new Set<string>();
  let changed = false;
  for (let i = 0; i < list.length; i += 4) {
    const some = await Promise.all(list.slice(i, i + 4).map((g) => refreshOne(g, loaded, nobody)));
    changed ||= some.includes(true);
  }
  // the groups not loaded again now: a rate may be there that wasn't, and the row goes with the total
  for (const g of listAll()) {
    const l = g.store.tab || list.some((x) => x.group === g.group) ? null : stats?.has(g);
    if (l && (await groupRow(g, l.st, l.me.member))) changed = true;
  }
  if (changed && onPage()) splitHome(root, startable);
  if (onPage()) await stats?.update(loaded, nobody);
}

/** One record, loaded and checked: its line on the page as of now, and itself for the numbers when someone here is in
 * it (`nobody`: no one is any more). Whether its row changed. */
async function refreshOne(g: ReturnType<typeof listAll>[number], loaded: Map<string, Loaded>, nobody: Set<string>): Promise<boolean> {
  const data = new GroupData(g.group, g.viewKey);
  data.known = true;
  try {
    await data.loadAll();
  } catch {
    return dropIfGone(g, data); // offline: the last summary stays
  }
  if (dropIfGone(g, data)) return true;
  const st = data.state;
  if (!st || !data.ok) return false;
  let now = loadGroup(g.group);
  if (!now || !!now.tab !== !!g.store.tab || now.me?.cred !== g.store.me?.cred) return false; // unlinked meanwhile
  // offline, with an older copy than what this phone noted last: the last summary stays
  if (data.offline && st.head.seq < Math.max(g.store.head?.seq ?? 0, now.summary?.seq ?? 0)) return false;
  // as on its own page: the one known here must be in the record, with that passkey, and not have left
  const m = st.members.find((x) => x.id === now?.me?.member);
  const me = m?.passkey && m.passkey.cred === now.me?.cred && m.removed_seq === null ? now.me : undefined;
  if (me) loaded.set(g.group, { st, me });
  else if (now.me) nobody.add(g.group);
  if (!g.store.tab) return groupRow(g, st, me?.member ?? null);
  const before = g.store.summary?.text;
  const o = otherOf(st, me?.member ?? null);
  if (!o) return false;
  const text = me ? homeSummary(st, me.member, o.name, fmtDay) : "";
  const hidden = g.store.hidden !== undefined && st.head.seq > g.store.hidden ? undefined : g.store.hidden;
  saveGroup(g.group, { view_key: g.viewKey, tab: tabMemo(st, o.name), summary: { text, seq: st.head.seq }, hidden });
  return before !== text || hidden !== g.store.hidden || !!st.closed !== !!g.store.tab.closed;
}

/** A group's line on the page, worked out from its record (`me` null: no one known here is in it). Whether its row changed. */
async function groupRow(g: ReturnType<typeof listAll>[number], st: State, me: MemberId | null): Promise<boolean> {
  const before = g.store.summary?.text;
  const line = me ? await groupSummary(st, me) : null;
  // the rates took a while: the person unlinked meanwhile, or another window is further on already
  const now = loadGroup(g.group);
  if (!now || now.me?.cred !== g.store.me?.cred || Math.max(now.head?.seq ?? 0, now.summary?.seq ?? 0) > st.head.seq) return false;
  // a line some rates are missing for never replaces the one this record has
  const text = line && (line.sure || now.summary?.seq !== st.head.seq || !now.summary?.text) ? line.text : null;
  const archived = st.archived?.seq;
  saveGroup(g.group, { view_key: g.viewKey, archived, ...(me ? (text === null ? {} : { summary: { text, seq: st.head.seq } }) : { summary: undefined }) });
  return (me ? text !== null && text !== before : before !== undefined) || (archived === undefined) !== (g.store.archived === undefined) || st.name !== g.store.name;
}

/** A group page opened without its key (e.g. from the home screen): let the person paste their full link. */
export function pasteLinkView(root: HTMLElement): void {
  messageView(root, "This page needs your group link", "Paste the full link you were sent (or copied from this page before). It stays on this phone.");
  const input = h("input", { class: "input", attrs: { id: "paste-link", type: "url", placeholder: `${location.origin}/g/…#…`, autocomplete: "off" } });
  const status = h("p", { class: "status", attrs: { role: "status" } });
  const go = button("Open", "btn primary");
  go.addEventListener("click", () => {
    let u: URL;
    try {
      u = new URL(input.value.trim());
    } catch {
      status.className = "status error";
      status.textContent = "That isn't a link. Paste the whole thing, starting with https://";
      return;
    }
    if (u.origin !== location.origin || !/^\/(g|join)\//.test(u.pathname) || u.hash.length < 2) {
      status.className = "status error";
      status.textContent = "That isn't a full Chit group link (it needs the part after the #).";
      return;
    }
    location.replace(u.href);
  });
  root.querySelector(".message")?.appendChild(
    h("div", "card form", h("label", { class: "field", attrs: { for: "paste-link" } }, h("span", null, "Group link"), input), go, status),
  );
}

export function messageView(root: HTMLElement, title: string, text: string, retry = false, dashboard?: string): void {
  const actions: HTMLElement[] = [];
  if (retry) {
    const b = button("Try again", "btn primary");
    b.addEventListener("click", () => location.reload());
    actions.push(b);
  }
  if (dashboard) actions.push(h("a", { class: "btn", attrs: { href: dashboard } }, "Open the group"));
  replaceKids(
    root,
    brandBar(),
    h("div", "message", icon("warn", "icon big"), h("h1", null, title), h("p", "lede", text), actions.length ? h("div", "row gap", ...actions) : null),
  );
}
