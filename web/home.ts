// "/": a one-screen explainer (nothing secret is served), plus the groups this phone already knows.
// Also the plain message screen used for broken links.
import { brandBar, button, h, icon, replaceKids, stamp, type Kid } from "./dom.ts";
import { dashboardUrl, fmtDay, tabUrl } from "./links.ts";
import { getConfig } from "./api.ts";
import { GroupData } from "./groupdata.ts";
import { listAll, listGroups, loadGroup, saveGroup, type GroupStore } from "./store.ts";
import { homeSummary, otherOf, tabMemo } from "./tab-view.ts";

/**
 * "/". With tabs about (this phone knows one, or the server makes them): People (each friend you keep a tab with) and
 * Groups, each with where you stand as last seen, then refreshed in the background; closed and hidden ones in a quiet
 * fold. Otherwise exactly the page it always was.
 */
export function renderHome(root: HTMLElement): void {
  const all = listAll();
  if (all.some((g) => g.store.tab)) {
    splitHome(root, false);
    void getConfig().then((c) => c.member_tabs && splitHome(root, true));
    return;
  }
  classicHome(root);
  // the server makes tabs: People and Groups, for someone who has a group here already (a first visit keeps the
  // explainer)
  void getConfig().then((c) => {
    if (c.tabs && all.length) splitHome(root, c.member_tabs);
  });
}

function classicHome(root: HTMLElement): void {
  const mine = listGroups();
  const steps: Array<[string, Kid]> = [
    ["One person makes a group", "and sends each friend a join link."],
    ["Everyone connects their own Claude", h("span", null, "and logs receipts by chat:", h("span", "bubble", "with tip 140k ARS, I had the empanadas, the rest is Ben and Cy"))],
    ["This page shows who owes whom", "per currency or in one, with every entry checked on your phone."],
  ];
  // someone who already has groups came for them: they go first, the explainer after. No groups yet: one quiet line
  // in that place says where a group comes from (a link someone sends).
  const groups = mine.length
      ? h(
          "section",
          "sec",
          h("h2", null, "Your groups"), h("p", "muted", "The ones this phone has opened."),
          h(
            "ul",
            "card grouplist",
            ...mine.map((g) =>
              h("li", null, h("a", { class: "grouplink", attrs: { href: dashboardUrl(location.origin, g.group, g.viewKey) } }, h("span", null, g.name), icon("arrow"))),
            ),
          ),
        )
      : h(
          "p",
          "home-first",
          "Got an invite link? Open it on this phone. A link to start your own group works the same way, or ",
          h("a", { attrs: { href: "/new" } }, "paste its code here"),
          ".",
        );
  replaceKids(
    root,
    brandBar(),
    groups,
    h("h1", "hero", "Tell your Claude what happened. It keeps the books."),
    h("p", "lede", "An agent-first expense splitter for a few friends on the road."),
    h("ol", "how", ...steps.map(([a, b], i) => h("li", null, h("span", "num", String(i + 1)), h("div", null, h("p", "how-a", a), h("p", "how-b", b))))),
    h(
      "div",
      "card trust",
      stamp("signed"),
      h("p", null, "Every entry is signed by a person's passkey or their Claude key. Nothing is edited or deleted: a fix is a new entry. Your phone re-checks all of it."),
    ),
    mine.length ? h("p", "muted center", "Got a link? Open it as you got it. No link? Ask the person who runs your group.") : null,
  );
}

/** A tab is quiet (in the fold) when closed, or hidden by hand with nothing new since. */
function quiet(s: GroupStore): boolean {
  return !!s.tab?.closed || (s.hidden !== undefined && (s.summary?.seq ?? 0) <= s.hidden);
}

let refreshed = false;
/** "+ With a friend" is offered (the server lets members start tabs): kept for the redraw after the refresh */
let startable = false;

function splitHome(root: HTMLElement, canStart: boolean): void {
  startable ||= canStart;
  canStart = startable;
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
  const groupSec = groups.length ? h("section", "sec home-groups", h("h2", null, "Groups"), h("ul", "card grouplist", ...groups.map(row))) : null;
  replaceKids(
    root,
    brandBar(),
    people,
    groupSec,
    h("p", "muted center", groups.length ? "Got a link? Open it as you got it." : "Got an invite link? Open it on this phone."),
  );
  if (!refreshed) {
    refreshed = true;
    void refreshTabs(root, canStart);
  }
}

/** In the background: each tab's record, checked again, and where this phone's person stands now. */
async function refreshTabs(root: HTMLElement, canStart: boolean): Promise<void> {
  let changed = false;
  for (const g of listAll().filter((x) => x.store.tab)) {
    const data = new GroupData(g.group, g.viewKey);
    try {
      await data.loadAll();
    } catch {
      continue; // offline: the last summary stays
    }
    const st = data.state;
    if (!st || !data.ok) continue;
    const me = loadGroup(g.group)?.me?.member ?? null;
    const o = otherOf(st, me);
    if (!o) continue;
    const text = me ? homeSummary(st, me, o.name, fmtDay) : "";
    const before = g.store.summary?.text;
    const hidden = g.store.hidden !== undefined && st.head.seq > g.store.hidden ? undefined : g.store.hidden;
    saveGroup(g.group, { view_key: g.viewKey, tab: tabMemo(st, o.name), summary: { text, seq: st.head.seq }, hidden });
    if (before !== text || hidden !== g.store.hidden || !!st.closed !== !!g.store.tab?.closed) changed = true;
  }
  if (changed && document.body.contains(root) && location.pathname === "/") splitHome(root, startable);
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
