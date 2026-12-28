// The usage counts' page, /stats#<STATS_KEY> (src/server/usage.ts): for whoever runs the server, how much it is used,
// never by whom. The key stays in the fragment, so it never reaches the server's logs or a Referer; it is sent only as
// x-stats-key. Totals first, then a column a day for the last 30 days, then what is counted and what never is.
import { ApiError, getUsage, type Usage, type UsageDay } from "./api.ts";
import { brandBar, h, replaceKids } from "./dom.ts";
import { messageView } from "./home.ts";
import { fmtDay } from "./links.ts";

const num = (n: number) => n.toLocaleString("en");

export async function renderUsage(root: HTMLElement, key: string): Promise<void> {
  document.title = "Chit · usage";
  if (!key) {
    messageView(root, "No key in this link", "Open /stats#<STATS_KEY>: the server's stats key after the #.");
    return;
  }
  replaceKids(root, brandBar(), h("p", "loading", h("span", "spinner", ""), "Loading the counts…"));
  let got: Usage | "refused";
  try {
    got = await getUsage(key);
  } catch (err) {
    messageView(root, "Something went wrong", err instanceof ApiError ? err.message : String(err), true);
    return;
  }
  if (got === "refused") {
    messageView(root, "This key doesn't open the counts", "Check that the link holds the whole STATS_KEY after the #.");
    return;
  }
  const u = got;
  const sum = (f: (d: UsageDay) => number) => u.days.reduce((n, d) => n + f(d), 0);
  const tile = (label: string, n: number) => h("div", "card usage-tile", h("p", "hs-k", label), h("p", "usage-num", num(n)));
  const sample = u.showcase === 1 ? "The sample group" : "The sample groups";
  const started = (d: UsageDay) => d.by_key + d.by_code + d.by_member + d.tabs;
  replaceKids(
    root,
    brandBar(),
    h("h1", null, "Usage"),
    h("p", "lede", "Page opens are live. Other counts can be up to five minutes old."),
    h(
      "div",
      "usage-tiles",
      tile("Groups", u.totals.groups),
      tile("Tabs", u.totals.tabs),
      tile("Members", u.totals.members),
      tile("Entries", u.totals.entries),
    ),
    h("p", "muted small", "Members: people who joined, once in each group or tab they are in."),
    h("h2", "sec", "The last 30 days"),
    u.landing ? series("Landing page visits", u.days, (d) => d.landing, "the public page, including reloads") : null,
    u.showcase > 0 ? series(`${sample}, opened`, u.days, (d) => d.showcase_opens, `${num(sum((d) => d.showcase_new))} on a device new to it`) : null,
    series("Pages opened", u.days, (d) => d.opens, "all groups and tabs, including reloads"),
    series("Groups and tabs started", u.days, started, [
      `${num(sum((d) => d.by_key))} with the create key`,
      `${num(sum((d) => d.by_code))} with a code`,
      `${num(sum((d) => d.by_member))} by members`,
      `${num(sum((d) => d.tabs))} tabs`,
    ].join(" · ")),
    series("Joins", u.days, (d) => d.joins, "people who joined a group or a tab"),
    series("Entries", u.days, (d) => d.entries, "everything written into a record: expenses, payments, joins, notes, links"),
    h(
      "p",
      "muted small usage-foot",
      "Counted on purpose: page opens, one number a day for all groups and tabs together",
      u.showcase > 0 ? `, and one for ${sample.toLowerCase()}` : "",
      u.landing ? "; and landing page visits, one number a day" : "",
      ". Days are UTC. Opens count from the day the stats key was set. The counts include no names, group ids, device ids, IP addresses or times of day.",
      " On a small server, a day's exact count can point to one group's activity.",
    ),
  );
}

/** One count a day: the 30 days' total, a line under it, and a column a day. A finger or the arrow keys read a day out. */
function series(title: string, days: UsageDay[], of: (d: UsageDay) => number, note: string): HTMLElement {
  const values = days.map(of);
  const total = values.reduce((a, b) => a + b, 0);
  const top = Math.max(0, ...values);
  const max = Math.max(top, 1);
  const k = h("p", "hs-k");
  const big = h("p", "hs-total");
  const sub = h("p", "hs-sub");
  const say = (i: number) => {
    if (i < 0) {
      k.textContent = title;
      big.textContent = num(total);
      sub.textContent = note;
    } else {
      k.textContent = `${title}, ${fmtDay(days[i]!.day)}`;
      big.textContent = num(values[i]!);
      sub.textContent = i === days.length - 1 ? "today so far (UTC)" : "that day (UTC)";
    }
  };
  say(-1);
  const cols = values.map((v) => {
    const bar = h("i", "hs-col-bar");
    bar.style.height = v > 0 ? `${Math.max(1.5, (v / max) * 100)}%` : "0";
    return h("span", "hs-col", bar);
  });
  const peak = values.indexOf(top);
  const most = total ? `, most on ${fmtDay(days[peak]!.day)} (${num(top)})` : "";
  const box = h(
    "div",
    {
      class: "hs-cols many",
      attrs: {
        tabindex: "0",
        role: "group",
        "aria-label": `${title}, a column a day: ${num(total)} in 30 days${most}. The left and right arrow keys read each day.`,
      },
    },
    ...cols,
  );
  let at = -1;
  const go = (i: number) => {
    if (i === at) return;
    cols[at]?.classList.remove("hit");
    at = i;
    cols[i]?.classList.add("hit");
    box.classList.toggle("reading", i >= 0);
    say(i);
  };
  const under = (x: number) => {
    const r = box.getBoundingClientRect();
    return Math.min(cols.length - 1, Math.max(0, Math.floor(((x - r.left) / r.width) * cols.length)));
  };
  box.addEventListener("pointermove", (e) => go(under(e.clientX)));
  box.addEventListener("pointerdown", (e) => {
    box.focus({ preventScroll: true });
    go(under(e.clientX));
  });
  box.addEventListener("pointerleave", (e) => e.pointerType === "mouse" && go(-1));
  box.addEventListener("blur", () => go(-1));
  box.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (step) {
      e.preventDefault();
      go(at < 0 ? (step > 0 ? 0 : cols.length - 1) : Math.min(cols.length - 1, Math.max(0, at + step)));
    } else if (e.key === "Escape") go(-1);
  });
  return h(
    "section",
    "card hs-card usage-series",
    h("div", "hs-read", k, big, sub),
    h(
      "div",
      "hs-cols-box",
      h("p", "hs-cols-top", `${num(top)} on the busiest day`),
      box,
      h("p", "hs-cols-x", h("span", null, fmtDay(days[0]!.day)), h("span", null, "today")),
    ),
  );
}
