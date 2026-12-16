// /g/<group>#<view key>: the verified dashboard.
import { rateText } from "../src/core/show.ts";
import type { Currency, EventBodyOf, MemberId, Net, SignedEvent, State, Transfer, UnsignedEvent, Voided } from "../src/core/types.ts";
import { applyEvent, groupFingerprint, ledgerFingerprint, membershipLog } from "../src/core/chain.ts";
import { b64, nameKey, unb64 } from "../src/core/codec.ts";
import { ed25519PublicKey } from "../src/core/crypto.ts";
import { allConverted, autoFx, autoTarget, marketDays, notConverted, nothingConverts, viewIn, type DayTables, type MarketTable, type ViewIn } from "../src/core/convert.ts";
import { dayRange } from "../src/core/show.ts";
import { balances, cashLots, mainCurrencyOf, mergeNet, simplify } from "../src/core/ledger.ts";
import { apportion, parseAmount } from "../src/core/money.ts";
import { KINDS } from "../src/core/kinds.ts";
import { ApiError, StaleError, getConfig, getRates, getRatesWithin, linkInfo, postEvent } from "./api.ts";
import {
  CONNECTOR_WARNING,
  type Kid,
  append,
  brandBar,
  button,
  connectorSteps,
  copyButton,
  fieldText,
  h,
  nameText,
  icon,
  pencilLine,
  pencilTick,
  replaceKids,
  runBusy,
  secretPanel,
  setLabel,
  setStatus,
  statusLine,
  tickTarget,
} from "./dom.ts";
import { GroupData, describeError } from "./groupdata.ts";
import { addDays, cleanInput, connectorUrl, fileSlug, fmtBytes, fmtDate, fmtDay, fmtTime, joinUrl, laterIso, nextLinkLabel, nextParties, plural, revokeQuestion, seedFromConnectorLink, short } from "./links.ts";
import { linkReuseProof, newEd25519Key, passkeyErrorMessage, passkeyProblem, pickPasskey, rememberLink, signWithPasskey } from "./passkey.ts";
import {
  amountParts,
  andList,
  avatar,
  bare,
  capital,
  cashList,
  cashRow,
  entryRow,
  hasMe,
  importedTag,
  isParty,
  major,
  meKeyOf,
  memberDetails,
  memberStatus,
  money,
  nameOf,
  noteRow,
  notesList,
  notesStrip,
  partiesText,
  peopleList,
  sayName,
  tiles,
  transferList,
  verifiedBadge,
  type Mark,
  type MoneyCard,
  type RowCtx,
} from "./render.ts";
import { forgetLink, forgetMe, keepDay, keptDay, listGroups, loadGroup, loadLinks, rememberMyCurrency, saveGroup } from "./store.ts";
import { notifyCard } from "./notify.ts";
import { TabPanel, type TabHost } from "./tab.ts";
import { SPLIT4, homeSummary, otherOf, split4, split4Label, standingText, tabMemo, type Split4 } from "./tab-view.ts";
import { TICK_KEY, adoptTicks, compact, parseTicks, reconcile, seenLine, startTicks, tickAll, tickTargets, ticker, ticksText, undoTicks, withTicks, type TickRow, type Ticks } from "./ticks.ts";

const HISTORY_PAGE = 30;
/** a run of more than this many imported entries folds into one group */
const IMPORT_RUN = 5;
const SESSION_DAYS = 90;

type Me = { member: MemberId; cred: string };

/** The money as shown right now: one card per currency, or (with "show everything in") the converted card first and
 * what had no rate after it. */
interface MoneyView {
  cards: MoneyCard[];
  /** the "show everything in" currency, null when each currency is shown on its own */
  to: Currency | null;
  cv?: ViewIn;
  /** why the converted view could not be made (then each currency is shown on its own) */
  error?: string;
}

/** What the header says: the viewer's position (or the group's biggest open payment) in one line and one number. */
interface Standing {
  label: string;
  amount: { a: number; cur: Currency } | null;
  sub: string | null;
}

/** Smooth scrolling, unless the phone asks for less motion. */
function motion(): ScrollBehavior {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

/** Characters a typed note will have once signed (ends trimmed, line breaks made spaces). */
function cleanCount(s: string): number {
  return cleanInput(s, true).length;
}

/** A typed amount as parseAmount reads it: "12,000" and "1,234.50" with thousands commas, "12,50" and "1.234,50" with a
 * decimal comma. Anything else goes through as typed, and parseAmount says plainly what is wrong with it. */
function amountText(s: string): string {
  const raw = s.trim().replace(/[\s  ']/g, "");
  const comma = raw.lastIndexOf(",");
  const dot = raw.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) return comma > dot ? raw.replace(/\./g, "").replace(",", ".") : raw.replace(/,/g, "");
  if (comma >= 0) return /^\d{1,3}(,\d{3})+$/.test(raw) ? raw.replace(/,/g, "") : raw.replace(",", ".");
  return raw;
}

/** A Date as the phone's own calendar day, "2026-12-09". */
/** Said after a write that wanted the automatic rate but got no table in time (or none for that day). */
const NO_RATE_NOW = "No market rate right now: saved without a rate; it shows at that day's rate.";

function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A day as people say it: "Today", "Yesterday", else "Mon 7 Dec" (the year only when it isn't this one). */
function dayWord(day: string): string {
  const now = new Date();
  if (day === localDay(now)) return "Today";
  if (day === localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return "Yesterday";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const wd = WEEKDAYS[new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay()];
  return `${wd} ${fmtDay(day)}`;
}

/** One row of History: what it is, the day it goes under, what the tick's label calls it, how to draw it. */
type HistRow = { seq: number; day: string; imported?: string; name: string; draw: () => HTMLElement };

/** How many History rows a unit is (a row, or a folded run of imported ones). */
function unitSize(u: HistRow | HistRow[]): number {
  return Array.isArray(u) ? u.length : 1;
}

/** "5 Dec → 9 Dec" for a run of rows over several days, else null. */
function runSpan(run: HistRow[]): string | null {
  const days = run.map((r) => r.day).sort();
  return days[0] === days[days.length - 1] ? null : `${fmtDay(days[0]!)} → ${fmtDay(days[days.length - 1]!)}`;
}

/** Ticked rows grey out top to bottom, all of it within this (ms); each row's own fade is SETTLE_MS of it. */
const SETTLE_TOTAL_MS = 380;
const SETTLE_MS = 170;
/** how long "Ticked off 5 · Undo" stays (longer while a finger or the focus is on it) */
const TOAST_MS = 6000;
/** this phone has ticked something off once (any group): the first-use line under History's title is gone for good */
const TICKED_ONCE_KEY = "chit:ticked-once";

/** The add form, built once per signed-in person; `refresh` brings its lists up to date without touching what is typed. */
interface AddForm {
  det: HTMLDetailsElement;
  desc: HTMLInputElement;
  refresh: (st: State) => void;
}

class PasskeyCancelled extends Error {}

export interface DashOpts {
  data: GroupData;
  /** shown at the top once (the connector link right after create or join) */
  welcome?: HTMLElement;
  /** data is already loaded (create/join just built it) */
  preloaded?: boolean;
  /** a tab just started or joined: its steps on top (web/tab.ts tabSteps), made with the dashboard's signer */
  tabWelcome?: (host: TabHost) => HTMLElement;
}

export async function mountDashboard(root: HTMLElement, o: DashOpts): Promise<void> {
  const d = new Dashboard(root, o.data);
  await d.start(o.welcome, o.preloaded ?? false, o.tabWelcome);
}

/** per group: the highest record number this browser has shown in History ("new since you last looked") */
const SEEN_KEY = "chit:seen:";
/** History counts as looked at after it has been on screen this long */
const SEEN_AFTER_MS = 2000;
const DAY_MS = 86_400_000;
/** "Your assistant link stops working in N days" from this many days before */
const LINK_WARN_DAYS = 14;

/** "Mark paid" open on one Settle up row (its key: currency, from, to): the buttons and status survive re-renders. */
interface PayConfirm {
  key: string;
  save: HTMLButtonElement;
  cancel: HTMLButtonElement;
  status: HTMLElement;
  /** what the row says now (a refresh may change the amount) */
  t: Transfer | null;
  cur: Currency;
  /** the row as last drawn, and its place in the list: it leaves the list in an animation once saved */
  li: HTMLElement | null;
  index: number;
  /** who actually paid and who got it: a single member's side is that member; a party's side is the one picked
   * ("Who paid? Ben or Cy"), null until then */
  pick: { from: MemberId | null; to: MemberId | null };
}

/** The main currency's picker on the Group tab: open or not, and its controls (the field holds what Save signs). */
interface MainPick {
  open: boolean;
  input: HTMLInputElement;
  save: HTMLButtonElement;
  cancel: HTMLButtonElement;
  status: HTMLElement;
}

/** The confirm's save is running (its button is disabled then, but also while a pick is missing). */
function payBusy(p: PayConfirm): boolean {
  return p.save.getAttribute("aria-busy") === "true";
}

class Dashboard {
  private readonly root: HTMLElement;
  private readonly data: GroupData;
  private busy = 0;
  private showIn: Currency = "";
  /** the person tapped a "Show in" chip: their choice stays for this page; until then the page shows the group's
   * main currency */
  private showInPicked = false;

  /** The group's main currency: the one a note chose, else the fallback (ledger.mainCurrencyOf: the same rule
   * chit_balances follows). "" with nothing chosen and nothing logged. */
  private mainCur(st: State): Currency {
    return mainCurrencyOf(st)?.currency ?? "";
  }
  /** show parties split into their members */
  private perPerson = false;
  private showAll = false;
  private readonly open = new Set<number>();
  /** imported-entry groups the person opened, by their newest seq */
  private readonly openGroups = new Set<number>();
  private rec: { key: string; url: string; json: string; file: string; size: number } | null = null;
  /** why "trust the server's record" did not switch to it (acceptCurrent's answer), shown in the red banner */
  private acceptWhy: string | null = null;

  // sections re-rendered on every change
  private readonly top = h("div", "top-host");
  /** the big answer in the header: who owes whom, one number */
  private readonly heroEl = h("div", { class: "standing", attrs: { "aria-live": "polite" } });
  private readonly banner = h("div", "banners");
  /** One thing at a time: Balances (settle up, balances, cash), History (entries, notes), Group (people, links, the
   * record). Wide screens show Balances and History side by side under the first tab. */
  private tab: "money" | "history" | "group" = "history";
  private readonly tabsEl = h("nav", { class: "tabs", attrs: { role: "tablist", "aria-label": "Sections" } });
  private setTab(t: "money" | "history" | "group"): void {
    this.tab = t;
    this.root.dataset.tab = t;
    this.markTabs();
    this.renderTabs(this.data.state);
  }

  /** Wide screens show History beside Balances, with no tab of its own: the one tab there ("Balances & History") is
   * the picked one whenever either is open. The tab drawn as picked is always the one marked aria-selected, also when
   * the window is resized across the line. */
  private readonly wide = typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 1000px)") : null;
  private markTabs(): void {
    const shown = this.wide?.matches && this.tab === "history" ? "money" : this.tab;
    for (const b of this.tabsEl.querySelectorAll<HTMLElement>("button")) b.setAttribute("aria-selected", String(b.dataset.tab === shown));
  }
  /** on the tab labels: how many rows came in since History was last looked at ("History · 3", only while another
   * tab is open), a dot on Group when a link runs out soon */
  private readonly tabBadge = { history: h("span", { class: "tab-n", attrs: { hidden: "" } }), group: h("span", { class: "tab-dot", attrs: { hidden: "" } }) };

  // "new since you last looked" (chit:seen): what History last showed on this phone. It moves up once History has been
  // on screen for SEEN_AFTER_MS; the History tab counts rows above it while another tab is open. The rows themselves
  // say what is new by being not ticked off yet (web/ticks.ts), so a row never carries two signals.
  private seenBase: number | null = null;
  /** chit:seen as this phone had it when the page opened (null: none), where a first tick state starts from */
  private seenAtStart: number | null = null;
  private seenNow = 0;
  private histVisible = false;
  /** the head History was last on screen at; stored when the page goes away */
  private histViewedSeq = 0;
  private histTimer = 0;
  /** the signed-in person's links all run out within LINK_WARN_DAYS */
  private linkSoon = false;
  /** the form's "New connector link" button, for the expiry note's own copy of it */
  private newLinkBtn: HTMLButtonElement | null = null;

  private pay: PayConfirm | null = null;
  /** under the Settle up rows: "Saved: Ben paid Ana 50.00 USD. …"; kept across re-renders */
  private readonly settleStatus = statusLine();
  private fabWired = false;
  private readonly settleEl = h("section", "sec settle-sec");
  private readonly balancesEl = h("section", "sec bal-sec");
  private readonly cashEl = h("section", "sec cash-sec");
  private readonly historyEl = h("section", "sec history-sec");
  private readonly groupEl = h("section", "sec group-sec");
  private readonly membersEl = h("section", "sec sub members-sec");
  /** the group's main currency: what totals are shown in, who chose it, and (signed in) Change */
  private readonly mainCurEl = h("section", "sec sub main-cur-sec");
  /** its picker: built once, so a refresh never wipes what is typed or picked */
  private mainPick: MainPick | null = null;
  private readonly mineList = h("div", "mine-list");
  private readonly recordEl = h("section", "sec sub record-sec");
  private readonly footEl = h("footer", "foot-note");
  // sections that keep their inputs and shown-once panels across re-renders
  private readonly welcomeEl = h("div", "welcome-host");
  private readonly mineEl = h("section", "sec sub mine-sec");
  private readonly mineActions = h("div", "mine-actions");
  private readonly adminEl = h("section", "sec sub admin-sec");
  private readonly notesEl = h("section", "sec notes-sec");
  /** the check codes under the badge are open (kept across re-renders of the header) */
  private codesOpen = false;
  /** "Everyone's balances" is open */
  private everyoneOpen = false;
  private readonly notesList = h("div", "notes-host");
  private readonly noteForm = h("div", "note-form-host");
  private noteBuiltFor: string | null = null;
  private noteRefresh: ((st: State) => void) | null = null;
  private mineBuiltFor: string | null = null;
  private adminBuilt = false;
  /** join links made from Members ("New join link"): shown once, kept across re-renders */
  private readonly memberPanels = h("div", "panels");
  /** "Seal with your passkey" under Group › My links: folded away, built once (its open state and status survive
   * re-renders); the record's `confirm` event in plain words */
  private readonly seal = {
    det: h("details", "fold card seal-card"),
    info: h("div", "seal-info"),
    btn: button("Seal with my passkey", "btn", "seal"),
    status: statusLine(),
  };

  // ---------------------------------------------------------------- ticking off History (web/ticks.ts)

  /** this phone's reading marks for the group (localStorage), read when the record is first drawn */
  private ticks: Ticks | null = null;
  /** History as last drawn: its rows in display order, which are ticked, the row the seen line sits above */
  private hist: { rows: HistRow[]; ticked: boolean[]; line: number; index: Map<number, number> } | null = null;
  /** the last tick, for Undo: the state before it, and the tick to put the focus back on */
  /** the last tap's rows (Undo un-ticks exactly these, on the state as it is then) and where the keyboard goes back */
  private tickUndo: { seqs: number[]; back: number | "all" } | null = null;
  /** rows the last tap ticked: they settle (grey out, top to bottom) once, in the next drawing */
  private settling: Set<number> | null = null;
  /** where the keyboard focus goes once History is drawn again (the tapped tick is gone by then) */
  private focusAfter: number | "all" | "undo" | null = null;
  private toastTimer = 0;
  private toastHeld = false;
  /** said politely to screen readers: "Ticked off 5", "Undone" */
  private readonly tickLive = h("p", { class: "sr", attrs: { role: "status", "aria-live": "polite" } });
  private readonly toastText = h("p", "tt-main");
  private readonly toastUndo = button("Undo", "btn tt-undo");
  private readonly toast = h(
    "div",
    { class: "tick-toast", attrs: { hidden: "" } },
    h("div", "tt-text", this.toastText, h("p", "tt-sub", "Only you see your ticks")),
    this.toastUndo,
  );
  /** the group check code for the head it was computed for (async: sha256) */
  private gfp: { head: string; fp: string } | null = null;
  private gfpFor: string | null = null;
  /** this phone just changed who is in the group itself: take the new group code as seen */
  private gfpAck = false;
  /** the person edited the new link's name: stop filling in the default */
  private labelEdited = false;
  private linkLabel: HTMLInputElement | null = null;
  /** "Use my existing link here too": its card (kept across re-renders), then what it did */
  private reuseEl: HTMLElement | null = null;
  private reuseDone: HTMLElement | null = null;

  constructor(root: HTMLElement, data: GroupData) {
    this.root = root;
    this.data = data;
    // what the server allows (LINK_REUSE: the "Use my existing link here too" card; MAIN_CURRENCY_WRITES: the main
    // currency's Change button; AUTO_RATE: the add form and Mark paid record the day's market rate); off until it answers
    void getConfig().then((c) => {
      if (c.link_reuse === this.linkReuseOn && c.main_currency === this.mainCurOn && c.auto_rate === this.autoRateOn && c.market === this.marketOn && c.tabs === this.tabsOn) return;
      this.tabsOn = c.tabs;
      this.linkReuseOn = c.link_reuse;
      this.mainCurOn = c.main_currency;
      this.autoRateOn = c.auto_rate;
      this.marketOn = c.market;
      if (this.data.state) this.render();
    });
  }

  /** The server records the day's market rate on a new entry with none (AUTO_RATE): the page does the same. */
  private autoRateOn = false;
  /** The server has market rates at all (MARKET_RATES not off). Until /api/config answers: not asked for. */
  private marketOn = false;

  /** The server lets a person add the connector link they already use to this group (LINK_REUSE). */
  private linkReuseOn = false;
  /** TAB_WRITES: two people (a tab, or a group of two) get the add form's four plain choices */
  private tabsOn = false;
  /** a tab (two people, no group): its own parts (web/tab.ts); null for a group */
  private tabUi: TabPanel | null = null;
  /** a tab's own cards at the top of Settings, and its close card at the end */
  private readonly tabSetEl = h("div", "tab-set");
  private readonly tabEndEl = h("div", "tab-end");
  /** `group` on a group's screens, `tab` on a tab's (the word "group" never shows on a tab) */
  private w(group: string, tab: string): string {
    return this.tabUi ? tab : group;
  }
  /** What a tab's cards need of the dashboard. */
  private tabHost(): TabHost {
    return {
      data: this.data,
      me: () => this.me(),
      sign: (make, step) => this.sign(make, step),
      openSettings: (focus) => {
        this.setTab("group");
        const el = focus ? document.getElementById(focus) : null;
        (el ?? this.groupEl).scrollIntoView({ behavior: motion(), block: "start" });
        el?.focus({ preventScroll: true });
      },
      redraw: () => this.render(),
    };
  }
  /** The server takes a note that sets the main currency (MAIN_CURRENCY_WRITES). Off: the Change button is hidden. */
  private mainCurOn = false;

  /** Each day's market table (per 1 USD) as this page knows it: past days kept on this phone (they never change),
   * today's from the server this visit only. A view aid for entries with no rate of their own, and the automatic rate
   * of a new entry. */
  private dayTables = new Map<string, MarketTable>();
  /** days the server has no table for (or could not be reached): not asked again until then */
  private dayMissing = new Map<string, { until: number; none: boolean }>();
  private dayAsking = new Set<string>();
  /** The table of one day (core/convert.ts DayTables: the same lookup chit_balances makes on the server): a table,
   * null (the server has none for that day), undefined (not known here yet: the entry stays out, and says so). */
  private readonly dayLookup: DayTables = (day) => {
    const t = this.dayTables.get(day) ?? keptDay(day);
    if (t) {
      this.dayTables.set(day, t);
      return t;
    }
    const miss = this.dayMissing.get(day);
    return miss && miss.until > Date.now() && miss.none ? null : undefined;
  };

  /**
   * Asks the server for the day tables a view needs and this page does not have: at most 20 per round (newest first),
   * 4 at a time; the money is drawn again when they are in, which asks for the next ones. Offline: those entries stay
   * out of the total, listed, and are asked again a minute later.
   */
  private fetchDays(days: string[], after?: () => void): void {
    if (!this.marketOn) return; // the server has none (or has not said yet): nothing to ask for
    const now = Date.now();
    const todo = days.filter((d) => this.dayLookup(d) === undefined && !this.dayAsking.has(d) && !((this.dayMissing.get(d)?.until ?? 0) > now)).slice(0, 20);
    if (!todo.length) return;
    for (const d of todo) this.dayAsking.add(d);
    void (async () => {
      let changed = false;
      for (let i = 0; i < todo.length; i += 4) {
        await Promise.all(
          todo.slice(i, i + 4).map(async (d) => {
            const t = await getRates(d);
            this.dayAsking.delete(d);
            if (t) {
              this.dayTables.set(d, t);
              this.dayMissing.delete(d);
              if (t.final) keepDay(t); // a day the server has not corroborated yet is used for this visit only
              changed = true;
            } else {
              // null: the server has none for that day (asked again in 10 minutes); undefined: unreachable (1 minute)
              this.dayMissing.set(d, { until: Date.now() + (t === null ? 600_000 : 60_000), none: t === null });
              if (t === null) changed = true;
            }
          }),
        );
      }
      if (changed && this.data.state) this.renderMoney(this.data.state);
      after?.();
    })();
  }

  /**
   * The automatic rate a new entry of the page would record (AUTO_RATE on): the market rate of its day into the group's
   * main currency, when it is in another currency and the day's table is known (core/convert.ts autoTarget and autoFx,
   * the same rule the server applies to the assistant's entries). `table`: that day's, else what the page knows.
   */
  private autoFor(st: State, currency: Currency, amount: number, day: string, table?: MarketTable | null): ReturnType<typeof autoFx> {
    if (!this.autoRateOn || amount <= 0) return undefined;
    const to = autoTarget(st, { currency });
    if (!to) return undefined;
    return autoFx(table === undefined ? this.dayLookup(day) : table, currency, to, amount, day);
  }

  /** The quiet line before signing: "≈ 32.11 USD at today's market rate". Asks for the day's table when not known. */
  private autoLine(st: State, currency: Currency, amount: number | null, day: string, again?: () => void): string {
    if (!this.autoRateOn || amount === null || amount <= 0 || !autoTarget(st, { currency })) return "";
    if (this.dayLookup(day) === undefined) this.fetchDays([day], again);
    const got = this.autoFor(st, currency, amount, day);
    if (!got) return "";
    return `≈ ${money(got.converted, got.fx.to)} at ${day === localDay(new Date()) ? "today's market rate" : `the market rate of ${fmtDay(day)}`}`;
  }

  /** The table of `day` for the automatic rate: asked fresh from the server (today's may have moved since the page
   * loaded), within RATE_BUDGET_MS; a past day's kept one is used as it is. null: none, or no answer in time (the
   * entry is then signed without a rate). */
  private async tableFor(day: string): Promise<MarketTable | null> {
    const today = localDay(new Date());
    const kept = day < today ? (this.dayTables.get(day) ?? keptDay(day)) : null;
    if (kept) return kept;
    const t = await getRatesWithin(day);
    if (t) {
      this.dayTables.set(day, t);
      if (t.final) keepDay(t);
    }
    return t ?? null;
  }

  async start(welcome: HTMLElement | undefined, preloaded: boolean, tabWelcome?: (host: TabHost) => HTMLElement): Promise<void> {
    this.root.classList.add("dash");
    document.body.classList.add("dash-body");
    const progress = h("p", "loading", h("span", "spinner", ""), loadGroup(this.data.group)?.tab ? "Loading…" : "Loading the group…");
    replaceKids(this.root, progress);
    if (!preloaded) {
      try {
        await this.data.loadAll((done, total) => {
          replaceKids(progress, h("span", "spinner", ""), `Checking signatures… ${done} of ${total}`);
        });
      } catch (err) {
        const retry = button("Try again", "btn primary");
        retry.addEventListener("click", () => void this.start(welcome, false));
        replaceKids(
          this.root,
          brandBar(),
          h("div", "banner bad", icon("warn"), h("p", null, describeError(err))),
          retry,
        );
        return;
      }
    }
    if (this.data.state?.tab) {
      this.tabUi ??= new TabPanel(this.tabHost());
      this.root.classList.add("is-tab");
    }
    if (welcome) this.welcomeEl.appendChild(welcome);
    if (tabWelcome && this.tabUi) this.welcomeEl.appendChild(tabWelcome(this.tabHost()));
    // phone: one column in this order; wide screens: money on the left, history on the right (CSS grid areas)
    if (this.tabUi) replaceKids(this.groupEl, h("h2", null, "Settings"), h("div", "group-grid", this.tabSetEl, this.membersEl, this.mainCurEl, this.mineEl, this.recordEl, this.tabEndEl));
    else replaceKids(this.groupEl, h("h2", null, "Group"), h("div", "group-grid", this.mainCurEl, this.membersEl, this.adminEl, this.mineEl, this.recordEl));
    // phone notifications (web/notify.ts): shown only when the server has them; opens a tapped notification's entry
    const toEntry = (seq: number) => void this.refresh().then(() => this.jump(seq));
    this.mineEl.before(notifyCard({ group: this.data.group, viewKey: this.data.viewKey, state: () => this.data.state, place: "group", onMe: () => ((this.mineBuiltFor = null), this.render()), jump: toEntry, toGroup: () => this.setTab("group") }));
    for (const el of [this.settleEl, this.balancesEl, this.cashEl]) el.dataset.panel = "money";
    for (const el of [this.historyEl, this.notesEl]) el.dataset.panel = "history";
    this.groupEl.dataset.panel = "group";
    replaceKids(
      this.tabsEl,
      // what people open Chit for first: the list of what was spent (the header keeps who owes whom one glance away)
      ...([["history", "History"], ["money", "Balances"], ["group", this.tabUi ? "Settings" : "Group"]] as const).map(([t, label]) =>
        h(
          "button",
          { class: "tab", attrs: { type: "button", role: "tab", "data-tab": t }, onclick: () => this.setTab(t) },
          label,
          t === "money" ? h("span", "tab-wide", " & History") : null,
          t === "history" ? this.tabBadge.history : t === "group" ? this.tabBadge.group : null,
        ),
      ),
    );
    this.setTab(this.tab);
    replaceKids(
      this.root,
      this.top,
      this.banner,
      this.welcomeEl,
      this.tabsEl,
      this.addEl,
      h("div", "dash-grid", this.settleEl, this.balancesEl, this.cashEl, this.historyEl, this.notesEl),
      this.groupEl,
      this.footEl,
      this.fab,
      this.toast,
      this.tickLive,
    );
    this.fab.hidden = !this.addForm;
    this.root.addEventListener("chit:add", () => this.openAdd()); // the welcome's "Add your first expense" (welcome.ts OPEN_ADD)
    this.data.onCopy = () => this.renderFoot();
    if (this.data.state) this.loadSeen(this.data.state);
    this.render();
    if (this.fabWired) return; // "Try again" after a failed load: the listeners are there already
    this.fabWired = true;
    const onFocus = () => this.autoPull();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.autoPull();
      else this.leaveSeen();
      this.histTick();
    });
    window.addEventListener("pagehide", () => this.leaveSeen());
    // ticks made in another tab of this browser: take them over
    window.addEventListener("storage", (e) => {
      if (e.key !== this.tickKey()) return;
      const t = parseTicks(e.newValue);
      const st = this.data.state;
      if (!t || !st) return;
      this.ticks = this.ticks ? adoptTicks(t, this.ticks, this.tickRows(st).map((r) => r.seq)) : t;
      this.renderHistory(st);
    });
    this.seal.btn.addEventListener("click", () => this.sealNow());
    this.toastUndo.addEventListener("click", () => this.undoTick());
    // the toast stays while the pointer is on it, or the keyboard (a focus that shows: not one the page moved there
    // after a tap)
    const hold = (on: boolean) => {
      this.toastHeld = on;
      if (!on && !this.toast.hidden) this.toastLater(2500);
    };
    this.toast.addEventListener("pointerenter", (e) => e.pointerType === "mouse" && hold(true));
    this.toast.addEventListener("pointerleave", (e) => e.pointerType === "mouse" && hold(false));
    this.toast.addEventListener("focusin", (e) => (e.target as HTMLElement).matches(":focus-visible") && hold(true));
    this.toast.addEventListener("focusout", () => this.toastHeld && hold(false));
    this.wide?.addEventListener("change", () => this.markTabs());
    this.watchHistory();
    this.wireFab();
  }

  // ---------------------------------------------------------------- the round +, out of the way while scrolling

  /** Scrolling down hides the +, so it never sits on an amount being read; scrolling up, or a moment's rest, brings
   * it back. (The motion itself is CSS, and none under reduced motion.) */
  private wireFab(): void {
    // while the inline "Add an expense" card is on screen the + only repeats it: it shows once the card is scrolled away
    if (typeof IntersectionObserver === "function") {
      new IntersectionObserver((list) => {
        for (const e of list) this.root.classList.toggle("add-in-view", e.isIntersecting);
      }).observe(this.addEl);
    }
    let lastY = window.scrollY;
    let rest = 0;
    const away = (on: boolean) => this.root.classList.toggle("fab-away", on);
    window.addEventListener(
      "scroll",
      () => {
        const y = window.scrollY;
        if (Math.abs(y - lastY) > 6) {
          away(y > lastY && y > 48);
          lastY = y;
        }
        window.clearTimeout(rest);
        rest = window.setTimeout(() => {
          away(false);
          lastY = window.scrollY;
        }, 300);
      },
      { passive: true },
    );
  }

  // ---------------------------------------------------------------- new since you last looked

  private seenKey(): string {
    return SEEN_KEY + this.data.group;
  }

  /** What this browser had shown in History last time. A first visit has nothing to compare with: nothing is new. */
  private loadSeen(st: State): void {
    if (this.seenBase !== null) return;
    let v: number | null = null;
    try {
      const raw = localStorage.getItem(this.seenKey());
      v = raw === null || !/^\d+$/.test(raw) ? null : Number(raw);
    } catch {
      v = null;
    }
    this.seenAtStart = v;
    if (v === null) {
      this.storeSeen(st.head.seq);
      v = st.head.seq;
    }
    this.seenBase = v;
    this.seenNow = Math.max(this.seenNow, v);
  }

  private storeSeen(seq: number): void {
    if (seq <= this.seenNow) return;
    this.seenNow = seq;
    try {
      localStorage.setItem(this.seenKey(), String(seq));
    } catch {
      /* private mode: no marks next time, that is all */
    }
  }

  /** How many History rows above `base` someone else added (anyone, when nobody is signed in here): the History tab's
   * count while another tab is open. */
  private freshCount(st: State, me: MemberId | null, base: number | null): number {
    if (base === null) return 0;
    const rows = [...st.entries, ...(st.cash ?? []), ...(st.assumptions ?? [])];
    return rows.filter((r) => r.seq > base && r.actor !== me).length;
  }

  /** History is on screen when it is drawn (its tab, or the wide layout) and inside the viewport. */
  private watchHistory(): void {
    if (typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((list) => {
      for (const e of list) this.histVisible = e.isIntersecting;
      this.histTick();
    });
    io.observe(this.historyEl);
  }

  /** History on screen: after SEEN_AFTER_MS of it, what it shows counts as looked at (the tab count goes). */
  private histTick(): void {
    window.clearTimeout(this.histTimer);
    const st = this.data.state;
    if (!st || !this.histVisible || document.visibilityState !== "visible") return;
    this.histViewedSeq = Math.max(this.histViewedSeq, st.head.seq);
    this.histTimer = window.setTimeout(() => {
      const now = this.data.state;
      if (!now || !this.histVisible) return;
      this.storeSeen(now.head.seq);
      this.renderTabs(now);
    }, SEEN_AFTER_MS);
  }

  /** The page goes away after History was looked at: what it showed counts as seen. */
  private leaveSeen(): void {
    if (this.histViewedSeq) this.storeSeen(this.histViewedSeq);
  }

  private renderTabs(st: State | null): void {
    const me = this.me()?.member ?? null;
    // on History itself the rows say it (not ticked off yet): the count is for while the person is elsewhere
    const n = st && this.tab !== "history" ? this.freshCount(st, me, this.seenNow) : 0;
    const hb = this.tabBadge.history;
    hb.hidden = !n;
    // read as "History · 3 new"; drawn as a small count
    replaceKids(hb, ...(n ? [h("span", "sr", " · "), String(n), h("span", "sr", " new")] : []));
    const gb = this.tabBadge.group;
    gb.hidden = !this.linkSoon;
    replaceKids(gb, this.linkSoon ? h("span", "sr", " · your assistant link runs out soon") : null);
  }

  // ---------------------------------------------------------------- data

  private me(): Me | null {
    const st = this.data.state;
    const s = loadGroup(this.data.group)?.me;
    if (!st || !s) return null;
    const m = st.members.find((x) => x.id === s.member);
    if (!m || !m.passkey || m.passkey.cred !== s.cred || m.removed_seq !== null) return null;
    return s;
  }

  private autoPull(): void {
    if (this.busy || Date.now() - this.data.lastPull < 5000) return;
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    const changed = await this.data.pull();
    if (changed) this.render();
    else this.renderTop();
  }

  /** Build, sign (one passkey check), check locally, post. Returns the accepted event. `proofFor`: with a delegate that
   * adds the person's pasted connector link, its proof for exactly that delegate (made before the passkey tap). */
  private async sign(make: (st: State) => EventBodyOf, step: (t: string) => void, proofFor?: (ev: UnsignedEvent) => Promise<string>): Promise<SignedEvent> {
    const me = this.me();
    if (!me) throw new Error("Your passkey isn't linked on this phone. Use “This is me” first.");
    const problem = passkeyProblem();
    if (problem) throw new Error(problem);
    this.busy++;
    try {
      if (Date.now() - this.data.lastPull > 15_000) {
        step("Getting the latest entries…");
        if (await this.data.pull()) this.render();
        if (this.data.pullError) throw new Error(this.data.pullError);
      }
      if (!this.data.ok) throw new Error("The record didn't check out on this phone, so signing is off until that is fixed.");
      const st = this.data.state!;
      const ev = {
        v: 1,
        group: this.data.group,
        seq: st.head.seq + 1,
        prev: st.head.hash,
        ts: laterIso(new Date().toISOString(), st.head.ts),
        actor: me.member,
        ...make(st),
      } as UnsignedEvent;
      // the pasted link's proof for exactly this delegate (its group, member and time), made before the passkey tap
      const linkProof = proofFor ? await proofFor(ev) : undefined;
      step("Confirm with your passkey…");
      let signed: SignedEvent;
      try {
        signed = await signWithPasskey(ev, me.cred);
      } catch (err) {
        throw new PasskeyCancelled(passkeyErrorMessage(err, "signing"));
      }
      step("Checking it on this phone…");
      let next: State;
      try {
        next = await applyEvent(st, signed);
      } catch (err) {
        throw new Error(`This can't be recorded: ${describeError(err)}`);
      }
      step("Saving…");
      try {
        await postEvent(this.data.group, this.data.viewKey, signed, linkProof);
      } catch (err) {
        if (err instanceof StaleError) {
          this.data.lastPull = 0;
          if (await this.data.pull()) this.render();
        }
        throw err;
      }
      // this phone changed who is in the group itself (invite, cancel): no "who is in changed" strip for that,
      // unless an earlier change was still unseen
      if ((signed.type === "invite" || signed.type === "remove_member") && this.gfp?.head === st.head.hash) {
        const seen = loadGroup(this.data.group)?.group_fp;
        if (!seen || seen.fp === this.gfp.fp) this.gfpAck = true;
      }
      this.data.adoptOwn(signed, next);
      this.render();
      return signed;
    } finally {
      this.busy--;
    }
  }

  // ---------------------------------------------------------------- render

  private render(): void {
    this.renderTop();
    const st = this.data.state;
    if (!st) {
      replaceKids(this.heroEl);
      replaceKids(this.settleEl);
      replaceKids(this.balancesEl);
      return;
    }
    // nothing logged yet: the empty Balances card leads (its button opens the add form)
    this.root.classList.toggle("no-entries", !st.entries.length);
    this.loadSeen(st);
    this.renderMoney(st);
    this.renderCash(st);
    this.renderHistory(st);
    this.renderNotes(st);
    this.renderMainCur(st);
    this.renderMembers(st);
    this.renderMine(st);
    this.renderAdmin(st);
    this.renderTabParts(st);
    this.renderRecord(st);
    this.renderFoot();
    this.renderTabs(st);
    this.histTick(); // new rows while History is on screen: looked at too, after the same pause
  }

  // ---------------------------------------------------------------- sealed by / logged by assistant

  /** "sealed": the event is signed by the passkey of the member who logged it, or that member sealed (the record's
   * `confirm`) up to at least this seq. "assistant": signed by a connector link only, not sealed since. */
  private markOf(st: State, seq: number, actor: MemberId): Mark {
    if (this.data.events[seq - 1]?.sig?.alg === "webauthn") return { kind: "sealed", by: actor, later: false };
    const m = st.members.find((x) => x.id === actor);
    if (m && m.confirmed_seq !== null && seq <= m.confirmed_seq) return { kind: "sealed", by: actor, later: true };
    return { kind: "assistant", by: actor };
  }

  /** My events signed by a connector link after my last seal (entries, voids, cash, notes). */
  private unconfirmedMine(st: State, me: MemberId): number {
    const m = st.members.find((x) => x.id === me);
    const from = m?.confirmed_seq ?? 0;
    let n = 0;
    for (let i = from; i < this.data.events.length; i++) {
      const e = this.data.events[i]!;
      if (e.actor === me && e.sig.alg === "ed25519") n++;
    }
    return n;
  }

  /** "Seal with my passkey": the record's `confirm` event (one passkey tap), the same as it always was. It also ticks
   * everything off on this phone: the person just stood behind all of it. */
  private sealNow(): void {
    const { btn, status } = this.seal;
    void runBusy(
      btn,
      status,
      async (step) => {
        const ev = await this.sign(() => ({ type: "confirm", body: {} }), step);
        const st = this.data.state;
        if (st && this.ticks) {
          this.syncTicks(st);
          this.ticks = tickAll(this.ticks, st.head.seq);
          this.saveTicks(this.ticks);
          this.tickedOnce();
          this.tickUndo = null;
          this.renderHistory(st);
        }
        setStatus(status, "ok", `Sealed: your passkey stands behind everything up to #${ev.seq - 1}. History is ticked off too.`);
        setLabel(btn, "Seal with my passkey");
      },
      (err) => {
        if (err instanceof StaleError) setLabel(btn, "Seal again");
        return describeError(err);
      },
    );
  }

  // ---------------------------------------------------------------- check codes

  /** The group check code ("G·A1B2-C3D4") for the shown state, or null while it is being worked out. */
  private groupCode(st: State): string | null {
    if (this.gfp?.head === st.head.hash) return this.gfp.fp;
    if (this.gfpFor !== st.head.hash) {
      this.gfpFor = st.head.hash;
      void groupFingerprint(st)
        .then((r) => {
          if (this.data.state?.head.hash !== st.head.hash) return;
          this.gfp = { head: st.head.hash, fp: r.fingerprint };
          if (this.gfpAck) {
            this.gfpAck = false;
            this.seeGroup(st, r.fingerprint);
          }
          this.renderTop();
          this.renderRecord(st);
        })
        .catch(() => {
          this.gfpFor = null;
        });
    }
    return null;
  }

  private seeGroup(st: State, fp: string): void {
    saveGroup(this.data.group, { view_key: this.data.viewKey, group_fp: { fp, seq: st.head.seq } });
  }

  /**
   * The strip shown when the group check code differs from the one this browser saw last. Someone invited or joining
   * is news, not an incident: a calm line ("Dana joined, invited by Ana (9 Dec)") and a quiet "Got it" that puts it
   * away for this browser. A member removed, or a new code that no invite, join or leave explains, stays a red alert.
   */
  private groupChange(st: State): HTMLElement | null {
    if (!this.data.ok) return null;
    const fp = this.groupCode(st);
    if (!fp) return null;
    const seen = loadGroup(this.data.group)?.group_fp;
    if (!seen || typeof seen.fp !== "string" || typeof seen.seq !== "number") {
      this.seeGroup(st, fp); // first look on this phone: nothing to compare with
      return null;
    }
    if (seen.fp === fp) {
      if (seen.seq < st.head.seq) this.seeGroup(st, fp);
      return null;
    }
    const me = this.me()?.member ?? null;
    const ev = (seq: number) => this.data.events[seq - 1];
    const by = (seq: number) => {
      const e = ev(seq);
      return e ? sayName(st, e.actor, me) : "someone";
    };
    const when = (seq: number) => {
      const e = ev(seq);
      return e ? ` (${fmtDay(localDay(new Date(e.ts)))})` : "";
    };
    const log = membershipLog(st).filter((r) => r.seq > seen.seq);
    // an invite whose join is in the list too is said once, with the join: "Cy joined, invited by Ana (9 Dec)"
    const joinedHere = new Set(log.filter((r) => r.what === "joined").map((r) => r.member));
    let removed = false;
    const rows = log
      .filter((r) => !(r.what === "invited" && joinedHere.has(r.member)))
      .map((r) => {
        const m = st.members.find((x) => x.id === r.member);
        let what: string;
        if (r.what === "joined") {
          const inv = st.invites.find((i) => i.member === r.member && i.used_seq === r.seq);
          what = inv ? ` joined, invited by ${by(inv.seq)}` : " joined";
        } else if (r.what === "invited") what = ` was invited by ${by(r.seq)}`;
        else if (r.what === "removed" && m && m.joined_seq === null) what = `'s invite was cancelled by ${by(r.seq)}`;
        else if (r.what === "removed") {
          removed = true;
          what = ` was removed by ${by(r.seq)}`;
        } else what = this.w(" started the group", " started it");
        return h("li", null, h("b", null, r.name), what, when(r.seq), h("span", "chg-seq mono", ` #${r.seq}`));
      });
    const seenIt = () => {
      this.seeGroup(st, fp);
      this.renderTop();
    };
    const code = h("p", "small", this.w("Group check code now ", "People check code now "), h("span", "mono", fp), ".");
    if (removed || !rows.length) {
      // a real problem until the person says it was expected
      const ok = button("OK, seen", "btn small");
      ok.addEventListener("click", seenIt);
      return h(
        "div",
        { class: "banner bad group-change", attrs: { role: "alert" } },
        icon("warn"),
        h(
          "div",
          null,
          h("p", null, h("b", null, removed ? this.w("Someone was removed from the group", "Someone was removed") : this.w("The group check code changed, but nobody joined or left", "The people check code changed, but nobody joined"))),
          rows.length ? h("ul", "changes", ...rows) : h("p", null, "Since this phone last looked."),
          code,
          h("p", "small", "Not expected? Compare the check codes with the others before you trust these numbers."),
          ok,
        ),
      );
    }
    const got = button("Got it", "btn quiet got-it");
    got.addEventListener("click", seenIt);
    // the news gets the whole width; the code and "Got it" share the line under it
    return h("div", { class: "banner info group-change", attrs: { role: "status" } }, icon("info"), h("div", "info-main", h("ul", "changes", ...rows), h("div", "info-foot", code, got)));
  }

  private renderTop(): void {
    const st = this.data.state;
    const refresh = h("button", { class: "btn icon-btn", attrs: { type: "button", "aria-label": "Refresh", title: "Refresh" } }, icon("refresh"));
    refresh.addEventListener("click", async () => {
      refresh.disabled = true;
      refresh.classList.add("spinning");
      await this.refresh();
      refresh.disabled = false;
      refresh.classList.remove("spinning");
    });
    const d = this.data;
    const when = d.offline
      ? null
      : d.pullError
        ? h("p", "sync bad", icon("warn", "icon sm"), `Offline? ${d.pullError}`)
        : h("p", "sync", `Updated ${fmtTime(new Date(d.lastPull || Date.now()).toISOString())}`);
    const badge =
      st && d.ok
        ? verifiedBadge(
            d.events.length,
            ledgerFingerprint(st.head.seq, st.head.hash),
            this.groupCode(st),
            this.codesOpen,
            (o) => {
              this.codesOpen = o;
            },
            this.w("Group check code", "People check code"),
          )
        : st && !d.failure && d.serverEvents
          ? h("div", { class: "badge bad", attrs: { role: "alert" } }, icon("warn", "icon seal"), h("div", null, h("p", "badge-main", "The server disagrees with this phone"), h("p", "badge-sub", `Showing this phone's copy: ${plural(d.events.length, "signed record", "signed records")}, checked here.`)))
          : h("div", { class: "badge bad", attrs: { role: "alert" } }, icon("warn", "icon seal"), h("div", null, h("p", "badge-main", "Check failed: don't trust these numbers"), h("p", "badge-sub", "See the red note below.")));
    const bar = brandBar(
      h("div", "top-tools", st ? this.faces(st) : null, refresh),
      h("h1", "band-title", st && this.tabUi ? this.tabUi.title(st) : (st?.name ?? "Group")),
      st && this.tabUi ? this.tabUi.underTitle(st) : null,
      st ? this.heroEl : null,
      badge,
      h(
        "div",
        "top-foot",
        st ? notesStrip(st, (s) => this.jump(s), () => (this.setTab("history"), this.notesEl.scrollIntoView({ behavior: motion(), block: "start" }))) : null,
        when,
      ),
    );
    bar.classList.add("dash-top");
    if (!d.ok) bar.classList.add("unsure");
    replaceKids(this.top, bar);

    const banners: HTMLElement[] = [];
    if (st && d.ok) {
      const change = this.groupChange(st);
      if (change) banners.push(change);
      // nothing here asks anyone to look things over: History's own rows say what is new (not ticked off yet)
    }
    if (this.data.failure) {
      banners.push(
        h(
          "div",
          "banner bad",
          icon("warn"),
          h(
            "div",
            null,
            h("p", null, h("b", null, this.data.failure)),
            h("p", null, st ? `Showing the record up to #${st.head.seq}, the last entry that checks out. Tell the group's admin.` : "Nothing can be shown. Tell the group's admin."),
          ),
        ),
      );
    }
    if (d.offline && st) {
      banners.push(
        h(
          "div",
          "banner warn",
          icon("warn"),
          h("div", null, h("p", null, h("b", null, `Offline: showing the copy on this phone, ${plural(d.events.length, "signed record", "signed records")}.`)), d.pullError ? h("p", "small", d.pullError) : null),
        ),
      );
    }
    if (!d.fork) this.acceptWhy = null;
    if (d.fork) {
      const own = !!d.serverEvents;
      const accept = button("The group rebuilt it on purpose: trust the server's record", "btn quiet small");
      accept.addEventListener("click", async () => {
        const q = own
          ? "This replaces this phone's copy with the server's. Download this phone's copy first. Only do this if the whole group agreed the record was rebuilt. Go on?"
          : "Only do this if the whole group agreed the record was rebuilt. Trust the record as it is now?";
        if (!window.confirm(q)) return;
        accept.disabled = true;
        // null = the server's record checked out and is shown now; else why this phone kept its own copy
        this.acceptWhy = await d.acceptCurrent();
        accept.disabled = false;
        this.render();
      });
      const why = this.acceptWhy;
      // the fork text may already carry the reason (groupdata appends it): say it once, on its own line
      const forkText = why ? d.fork.replace(why, "").trim() : d.fork;
      banners.push(
        h(
          "div",
          "banner bad",
          icon("warn"),
          h(
            "div",
            null,
            forkText ? h("p", null, h("b", null, forkText)) : null,
            why ? h("p", { class: "accept-why", attrs: { role: "alert" } }, h("b", null, "Not switched: "), why) : null,
            h(
              "p",
              null,
              own
                ? "Entries are never edited or deleted, so the server's copy changed. This page shows this phone's copy. Download it and tell the group."
                : "Entries are never edited or deleted, so the server's copy changed. Tell the group before you trust these numbers.",
            ),
            st && own ? this.downloadLink(st, "Download this phone's copy", "btn small") : null,
            accept,
          ),
        ),
      );
    }
    if (st && st.origin !== location.origin) {
      banners.push(h("div", "banner warn", icon("warn"), h("p", null, `This group belongs to ${st.origin}. Passkeys only sign there; open the group from that address.`)));
    }
    const closed = st && this.tabUi ? this.tabUi.closedBanner(st) : null;
    if (closed) banners.unshift(closed);
    const carry = st && this.tabUi ? this.tabUi.carryBanner(st) : null;
    if (carry) banners.unshift(carry);
    replaceKids(this.banner, ...banners);
  }

  /** Parties in force, merged into one line each, unless "per person" is on. */
  private merged(st: State, net: Net): Net {
    const together = st.together ?? [];
    return !this.perPerson && together.length ? mergeNet(net, together) : net;
  }

  private card(st: State, cur: Currency, raw: Net, o: { conv?: boolean; left?: boolean } = {}): MoneyCard {
    const net = this.merged(st, raw);
    let transfers: Transfer[] = [];
    try {
      transfers = simplify(net);
    } catch {
      transfers = [];
    }
    return { cur, net, transfers, ...o };
  }

  /** Each currency on its own, or everything in the "show everything in" currency at the rates in the entries. */
  private moneyView(st: State): MoneyView {
    const curs = this.viewCurrencies(st);
    // by default the group's main currency (its own choice, else the same fallback as chit_balances)
    if (!this.showInPicked) this.showIn = curs.length < 2 ? "" : this.mainCur(st);
    if (this.showIn && (curs.length < 2 || !curs.includes(this.showIn))) this.showIn = "";
    let error: string | undefined;
    if (this.showIn) {
      try {
        // an entry's own rate always wins; the market rate of the entry's OWN day only fills in where an entry has none;
        // one recorded hop then a market rate (ARS→EUR recorded, EUR→CZK that day) counts too: viewIn, as chit_balances
        this.fetchDays(marketDays(st.entries, this.showIn));
        const cv = viewIn(st, this.showIn, {}, this.dayLookup);
        const left = Object.keys(cv.unconverted).sort();
        // the page's own default, and not one entry is in it or converts into it (no rate anywhere): each currency
        // as paid rather than an empty card, as chit_balances does (the same rule)
        const nothing = !this.showInPicked && nothingConverts(st, cv);
        if (!nothing) {
          return {
            cards: [this.card(st, this.showIn, cv.net, { conv: true }), ...left.map((c) => this.card(st, c, cv.unconverted[c]!, { left: true }))],
            to: this.showIn,
            cv,
          };
        }
        // the chips then say what the page shows: each currency
        this.showIn = "";
      } catch (err) {
        error = describeError(err);
      }
    }
    const all = balances(st);
    return { cards: Object.keys(all).sort().map((c) => this.card(st, c, all[c]!)), to: null, error };
  }

  /**
   * The header's answer. With a known viewer: their position, as one number when they stand in one currency only
   * (or everything converts into the "show everything in" currency); else their biggest per-currency amount, and the
   * tiles carry the rest. With no known viewer: the group's biggest open payment. Never a conversion of its own.
   */
  private standing(st: State, v: MoneyView, me: MemberId | null): Standing {
    if (!st.entries.length) return { label: "Nothing logged yet", amount: null, sub: "Tell your assistant what you paid. It shows up here." };
    const lead = v.to ?? (this.mainCur(st) || v.cards[0]?.cur) ?? "";
    // "everything" only when every entry made it in (core/convert.ts allConverted, as chit_balances); an entry with no
    // rate of its own went in at the market rate of its own day
    const market = !!v.cv && v.cv.daily.length > 0;
    const everyIn = (c: MoneyCard): string | null => {
      if (!c.conv || v.cards.length !== 1 || !v.cv) return null;
      if (!allConverted(v.cv)) return `In ${c.cur}, except ${plural(v.cv.missing.length, "entry", "entries")} with no rate into it (below).`;
      return `Everything in ${c.cur}, at ${market ? "the entries' rates, each day's market rate where an entry has none" : "the rates in the entries"}.`;
    };
    if (me) {
      const mine = v.cards
        .map((c) => {
          const k = meKeyOf(c.net, me);
          return { c, k, a: k ? c.net[k]! : 0 };
        })
        .filter((x) => x.a !== 0 && x.k);
      if (!mine.length) {
        const others = v.cards.some((c) => c.transfers.length);
        return { label: "You're all square", amount: null, sub: others ? "Nothing for you to pay or get back. The others settle below." : "Nobody owes anybody." };
      }
      // the leading currency's number, never "the biggest digits": 30,250 CLP is not more than 1,000 USD
      const top = mine.find((x) => x.c.cur === lead) ?? mine[0]!;
      const k = top.k!;
      const self = sayName(st, k, me);
      let label: string;
      if (top.a > 0) {
        const from = top.c.transfers.filter((t) => t.to === k).map((t) => t.from);
        const plural_ = from.length > 1 || from.some(isParty);
        label = from.length ? `${capital(andList(from.map((f) => sayName(st, f, me))))} ${plural_ ? "owe" : "owes"} ${self}` : `${capital(self)} get back`;
      } else {
        const to = top.c.transfers.filter((t) => t.from === k).map((t) => sayName(st, t.to, me));
        label = to.length ? `${capital(self)} owe ${andList(to)}` : `${capital(self)} owe`;
      }
      const rest = mine.length - 1;
      const sub = rest ? `Plus ${rest} more ${rest === 1 ? "currency" : "currencies"} in the tiles below.` : everyIn(top.c);
      return { label, amount: { a: Math.abs(top.a), cur: top.c.cur }, sub };
    }
    const all = v.cards.flatMap((c) => c.transfers.map((t) => ({ t, c })));
    if (!all.length) return { label: "All square", amount: null, sub: "Nobody owes anybody." };
    const inLead = all.filter((x) => x.c.cur === lead);
    const pool = inLead.length ? inLead : all.filter((x) => x.c.cur === all[0]!.c.cur);
    const top = pool.reduce((m, x) => (x.t.amount > m.t.amount ? x : m));
    const label = `${nameOf(st, top.t.from)} ${isParty(top.t.from) ? "owe" : "owes"} ${nameOf(st, top.t.to)}`;
    const sub = all.length > 1 ? `One of ${all.length} payments that settle up. The rest is below.` : everyIn(top.c);
    return { label, amount: { a: top.t.amount, cur: top.c.cur }, sub };
  }

  /** Hero, Settle up and Balances: they all follow the parties switch and "show everything in". */
  private renderMoney(st: State): void {
    const me = this.me()?.member ?? null;
    const v = this.moneyView(st);
    this.renderStanding(st, v, me);
    this.renderAdd(st);
    this.renderSettle(st, v, me);
    this.renderBalances(st, v, me);
  }

  /** "Add an expense" by hand: a short form, signed with this person's passkey like a note. An equal split between
   * the people picked; anything finer goes through the assistant. Built once per signed-in person; later renders
   * only refresh its lists in place, so a refresh never wipes what is being typed. */
  private readonly addEl = h("section", "sec add-sec");
  private addFor: MemberId | null | undefined = undefined;
  private addForm: AddForm | null = null;
  /** phones: the round "+" that opens the add form from Balances or History */
  private readonly fab = h(
    "button",
    { class: "fab", attrs: { type: "button", "aria-label": "Add an expense", title: "Add an expense", hidden: "" }, onclick: () => this.openAdd() },
    icon("plus"),
  );

  private renderAdd(st: State): void {
    // a closed tab takes nothing more: no form
    const me = st.closed ? null : (this.me()?.member ?? null);
    if (me !== this.addFor) {
      this.addFor = me;
      this.addForm = me ? this.buildAdd(me) : null;
      replaceKids(this.addEl, this.addForm?.det ?? null);
      this.root.classList.remove("adding");
      this.fab.hidden = !this.addForm;
    }
    this.addForm?.refresh(st);
  }

  /** The add form's currency when the person picks none: what is paid in now, as the assistant's default (build.ts
   * defaultCurrency: the newest live expense logged here, not imported). Not the main currency: totals may be
   * wanted in one currency while most things are paid in another. With no such expense, the main currency. */
  private leadCurrency(st: State): Currency {
    for (let i = st.entries.length - 1; i >= 0; i--) {
      const e = st.entries[i]!;
      if (!e.voided && e.kind === "expense" && e.body.imported === undefined) return e.body.currency;
    }
    return this.mainCur(st) || (this.currencies(st)[0] ?? "");
  }

  /** Open the add form where the person is (History or Balances; from Group, History), bring it into view, the cursor
   * in "What was it?". */
  private openAdd(): void {
    const f = this.addForm;
    if (!f) return;
    if (this.tab === "group") this.setTab("history");
    f.det.open = true;
    f.desc.focus({ preventScroll: true });
    this.addEl.scrollIntoView({ behavior: motion(), block: "start" });
  }

  private buildAdd(me: MemberId): AddForm {
    const today = () => localDay(new Date());
    const desc = h("input", { class: "input", attrs: { id: "add-desc", type: "text", maxlength: "120", placeholder: "Taxi to the airport", autocomplete: "off", enterkeyhint: "next" } });
    const amt = h("input", { class: "input amt-in", attrs: { id: "add-amt", type: "text", inputmode: "decimal", placeholder: "0.00", autocomplete: "off", enterkeyhint: "go" } });
    const cur = h("select", { class: "select", attrs: { id: "add-cur", "aria-label": "Currency" } });
    const payer = h("select", { class: "select", attrs: { id: "add-payer" } });
    const kind = h("select", { class: "select", attrs: { id: "add-kind" } }, ...KINDS.map(([k]) => h("option", { attrs: { value: k } }, capital(k))));
    kind.value = "other";
    // the day as people say it ("Today", "Tue 8 Dec") on a field that opens the phone's own date picker; the real
    // date input lies over it, invisible, so a tap anywhere on the field reaches it
    const day = h("input", { class: "date-native", attrs: { id: "add-day", type: "date", value: today() } });
    const dayFace = h("span", { class: "date-face", attrs: { "aria-hidden": "true" } }, "Today");
    const dayBox = h("span", "date-box", icon("calendar", "icon sm"), dayFace, day);
    day.addEventListener("click", () => {
      try {
        if (typeof day.showPicker === "function") day.showPicker(); // desktop: the picker, not the typed segments
      } catch {
        /* already open, or not allowed here: the input still takes the tap */
      }
    });
    const chips = h("div", { class: "chips", attrs: { id: "add-split", role: "group", "aria-labelledby": "add-split-l" } });
    // two people (a tab; with TAB_WRITES, a group of two): four plain choices in place of "Paid by" and the chips
    let choice: Split4 = "me-even";
    let two: { other: MemberId; name: string } | null = null;
    const seg4 = h("div", { class: "split4", attrs: { id: "add-split4", role: "radiogroup", "aria-label": "Who paid, and how it splits" } });
    const drawSeg4 = () => {
      replaceKids(
        seg4,
        ...SPLIT4.map((c) => {
          const l = split4Label(c, two?.name ?? "");
          const on = c === choice;
          return h(
            "button",
            { class: "s4", attrs: { type: "button", role: "radio", "aria-checked": String(on), tabindex: on ? "0" : "-1", "data-c": c } },
            h("span", "s4-paid", l.paid),
            h("span", "s4-how", l.how),
          );
        }),
      );
    };
    seg4.addEventListener("click", (ev) => {
      const b = (ev.target as Element).closest<HTMLElement>(".s4");
      if (!b) return;
      choice = b.dataset.c as Split4;
      drawSeg4();
      seg4.querySelector<HTMLElement>(`[data-c="${choice}"]`)?.focus();
      summarize();
    });
    seg4.addEventListener("keydown", (ev) => {
      const i = SPLIT4.indexOf(choice);
      const step = ev.key === "ArrowRight" || ev.key === "ArrowDown" ? 1 : ev.key === "ArrowLeft" || ev.key === "ArrowUp" ? -1 : 0;
      if (!step) return;
      ev.preventDefault();
      choice = SPLIT4[(i + step + SPLIT4.length) % SPLIT4.length]!;
      drawSeg4();
      seg4.querySelector<HTMLElement>(`[data-c="${choice}"]`)?.focus();
      summarize();
    });
    const each = h("p", { class: "add-each", attrs: { "aria-live": "polite" } });
    // AUTO_RATE: what it comes to in the main currency at the day's market rate, before signing
    const autoEl = h("p", { class: "add-auto", attrs: { id: "add-auto", "aria-live": "polite" } });
    const moreSum = h("span", "more-sum");
    const splitField = h("div", "field", h("span", { class: "field-l", attrs: { id: "add-split-l" } }, "Split with"), chips, each, h("p", "add-hint", "Uneven, or a receipt with items? Tell your assistant."));
    const payerField = h("label", { class: "field", attrs: { for: "add-payer" } }, h("span", null, "Paid by"), h("span", "sel", payer));
    // the four choices sit right under the amount (no fold to open); the split's line goes with them
    const seg4Field = h("div", { class: "field split4-field", attrs: { hidden: "" } }, seg4);
    const more = h(
      "details",
      "add-more",
      h("summary", null, h("span", "more-l", "More options"), moreSum, icon("chevron", "icon sm chev")),
      h(
        "div",
        "more-body",
        h(
          "div",
          "add-row",
          h("label", { class: "field", attrs: { for: "add-day" } }, h("span", null, "Day"), dayBox),
          h("label", { class: "field", attrs: { for: "add-kind" } }, h("span", null, "Category"), h("span", "sel", kind)),
        ),
        splitField,
      ),
    );
    const status = statusLine();
    status.id = "add-status";
    const btn = button("Add with my passkey", "btn primary", "key");
    const det = h("details", "card add-card");
    det.addEventListener("toggle", () => this.root.classList.toggle("adding", det.open));

    // what the people chips say; kept across refreshes by member id (someone new starts picked)
    const picked = new Map<MemberId, boolean>();
    const pickedIds = () => [...chips.querySelectorAll<HTMLElement>(".pchip")].filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.dataset.m!);
    const amountOf = (): number | null => {
      const raw = amountText(amt.value);
      if (!raw) return null;
      try {
        const n = parseAmount(raw, cur.value);
        return n > 0 ? n : null;
      } catch {
        return null;
      }
    };
    // the fold's one quiet line says what it holds: "Today · Other · Everyone"
    const summarize = () => {
      const all = chips.querySelectorAll(".pchip").length;
      const ids = pickedIds();
      const st = this.data.state;
      const who = !ids.length ? "Nobody" : ids.length === all ? "Everyone" : st ? andList(ids.map((m) => nameOf(st, m))) : `${ids.length} people`;
      const d = /^\d{4}-\d{2}-\d{2}$/.test(day.value) ? dayWord(day.value) : "Today";
      dayFace.textContent = d;
      moreSum.textContent = `${d} · ${capital(kind.value)} · ${who}`;
      const total = amountOf();
      if (two) {
        moreSum.textContent = `${d} · ${capital(kind.value)}`;
        if (total === null) replaceKids(each, choice.endsWith("even") ? "Half each." : choice === "me-all" ? `All of it is ${two.name}'s share.` : "All of it is your share.");
        else {
          const meId = me;
          const sh = split4(choice, meId, two.other, total).owed;
          const mine = sh.find((x) => x.m === meId)?.amt ?? 0;
          const theirs = sh.find((x) => x.m === two!.other)?.amt ?? 0;
          replaceKids(each, "Your share ", h("span", "amt-txt", money(mine, cur.value)), ` · ${two.name}'s `, h("span", "amt-txt", money(theirs, cur.value)));
        }
        const date2 = /^\d{4}-\d{2}-\d{2}$/.test(day.value) ? day.value : today();
        const line2 = st ? this.autoLine(st, cur.value, total, date2, summarize) : "";
        autoEl.textContent = line2;
        autoEl.hidden = !line2;
        return;
      }
      // what each one's share comes to, as soon as there is an amount
      if (total !== null && ids.length > 1) {
        const hi = Math.max(...apportion(total, ids.map(() => 1)));
        replaceKids(each, h("span", "amt-txt", money(hi, cur.value)), ` each, split evenly between ${ids.length}`);
      } else if (total !== null && ids.length === 1) {
        replaceKids(each, "All of it on ", st ? nameOf(st, ids[0]!) : "one person", ": ", h("span", "amt-txt", money(total, cur.value)));
      } else {
        replaceKids(each, ids.length ? "Split evenly between the people picked." : "Pick at least one person.");
      }
      const date = /^\d{4}-\d{2}-\d{2}$/.test(day.value) ? day.value : today();
      const line = st ? this.autoLine(st, cur.value, total, date, summarize) : "";
      autoEl.textContent = line;
      autoEl.hidden = !line;
    };
    const clearBad = (el: Element) => {
      el.removeAttribute("aria-invalid");
      el.removeAttribute("aria-describedby");
    };
    for (const el of [desc, amt]) el.addEventListener("input", () => clearBad(el));
    amt.addEventListener("input", summarize);
    cur.addEventListener("change", summarize);
    /** the currency the form put there itself; once the person picks another, theirs stays */
    let curSet = "";
    day.addEventListener("change", summarize);
    day.addEventListener("input", summarize);
    kind.addEventListener("change", summarize);
    chips.addEventListener("click", (ev) => {
      const chip = (ev.target as Element).closest<HTMLElement>(".pchip");
      if (!chip) return;
      const on = chip.getAttribute("aria-pressed") !== "true";
      chip.setAttribute("aria-pressed", String(on));
      picked.set(chip.dataset.m!, on);
      clearBad(chips);
      summarize();
    });
    // Enter: from "What was it?" to the amount, from the amount to Add
    desc.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        amt.focus();
      }
    });
    amt.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        btn.click();
      }
    });

    let listKey = "";
    const refresh = (st: State) => {
      const live = st.members.filter((m) => m.removed_seq === null);
      const own = this.leadCurrency(st);
      const curs = [...new Set([...this.currencies(st), ...(own ? [own] : []), "USD", "EUR"])];
      const lead = own || curs[0]!;
      const key = JSON.stringify([live.map((m) => [m.id, m.name]), curs]);
      if (key !== listKey) {
        listKey = key;
        const keepCur = cur.value;
        const ownPick = !!keepCur && keepCur !== curSet && curs.includes(keepCur);
        replaceKids(cur, ...curs.map((c) => h("option", { attrs: { value: c } }, c)));
        cur.value = ownPick ? keepCur : (curSet = lead);
        const keepPayer = payer.value || me;
        replaceKids(payer, ...live.map((m) => h("option", { attrs: { value: m.id } }, m.id === me ? `${m.name} (you)` : m.name)));
        payer.value = live.some((m) => m.id === keepPayer) ? keepPayer : me;
        replaceKids(
          chips,
          ...live.map((m) =>
            h(
              "button",
              { class: "pchip", attrs: { type: "button", "aria-pressed": String(picked.get(m.id) ?? true), "data-m": m.id } },
              avatar(st, m.id),
              h("span", "pchip-n", m.name),
              icon("check", "icon pchip-tick"),
            ),
          ),
        );
      } else if (cur.value === curSet && lead !== curSet && curs.includes(lead)) {
        cur.value = curSet = lead; // nothing picked by hand: follow the group's leading currency
      }
      const o = st.tab || (this.tabsOn && live.length === 2) ? live.find((m) => m.id !== me) : undefined;
      const was = two ? `${two.other}:${two.name}` : "";
      two = o ? { other: o.id, name: o.name } : null;
      if ((two ? `${two.other}:${two.name}` : "") !== was) drawSeg4();
      seg4Field.hidden = !two;
      payerField.hidden = !!two;
      splitField.hidden = !!two;
      // the shares' line goes with whichever split is shown
      if (two && each.parentElement !== seg4Field) seg4Field.append(each);
      else if (!two && each.parentElement !== splitField) chips.after(each);
      summarize();
    };

    /** A problem with one field: it is marked, and the person is taken to it. */
    class FieldProblem extends Error {
      readonly field: HTMLElement;
      constructor(field: HTMLElement, message: string) {
        super(message);
        this.field = field;
      }
    }
    btn.addEventListener("click", () => {
      for (const el of [desc, amt, chips]) clearBad(el);
      void runBusy(
        btn,
        status,
        async (step) => {
          let text: string;
          try {
            text = fieldText(desc.value, "The description", 120, true);
          } catch (err) {
            throw new FieldProblem(desc, describeError(err).replace(/^The description: please type something\.$/, "Say what it was first."));
          }
          const c = cur.value;
          const raw = amountText(amt.value);
          if (!raw) throw new FieldProblem(amt, "Type the amount first.");
          let total: number;
          try {
            total = parseAmount(raw, c);
          } catch (err) {
            throw new FieldProblem(amt, describeError(err));
          }
          if (total <= 0) throw new FieldProblem(amt, "The amount must be more than zero.");
          const picks = pickedIds();
          if (!two && !picks.length) throw new FieldProblem(chips, "Pick at least one person to split it with.");
          const parts = apportion(total, picks.map(() => 1));
          const four = two ? split4(choice, me, two.other, total) : null;
          const owed = four ? four.owed : picks.map((m, i) => ({ m, amt: parts[i]! })).filter((s) => s.amt > 0);
          const date = /^\d{4}-\d{2}-\d{2}$/.test(day.value) ? day.value : today();
          const paidBy = four ? four.paid[0]!.m : payer.value;
          // AUTO_RATE: that day's table, asked fresh (never one kept from an earlier day's visit), before the passkey
          const st0 = this.data.state;
          let table: MarketTable | null = null;
          const tried = !!st0 && this.autoRateOn && !!autoTarget(st0, { currency: c });
          if (tried) {
            step("Getting that day's market rate…");
            table = await this.tableFor(date);
          }
          let auto: ReturnType<typeof autoFx>;
          const added = await this.sign((st) => {
            auto = this.autoFor(st, c, total, date, table);
            const body = { desc: text, date, kind: kind.value, currency: c, total, paid: [{ m: paidBy, amt: total }], owed };
            return { type: "expense", body: auto ? { ...body, fx: [auto.fx] } : body };
          }, step);
          desc.value = "";
          amt.value = "";
          summarize();
          const conv = auto ? ` (${money(auto.converted, auto.fx.to)} at that day's market rate, recorded as automatic)` : "";
          const noRate = tried && !auto ? ` ${NO_RATE_NOW}` : "";
          setStatus(status, "ok", `Added: ${text}, ${money(total, c)}${conv}. It's in History under ${dayWord(date)}.${noRate}`);
          // added from History: the person stays there and sees the new row (signed with their passkey: ticked already)
          if (this.tab === "history") this.showRow(added.seq);
          // saved: the button says so in green for a moment, then is ready for the next one
          setLabel(btn, "Added");
          btn.classList.add("done");
          window.setTimeout(() => {
            btn.classList.remove("done");
            setLabel(btn, "Add with my passkey");
          }, 1600);
        },
        (err) => {
          // everything typed stays; the field at fault is marked and focused
          if (err instanceof FieldProblem) {
            err.field.setAttribute("aria-invalid", "true");
            err.field.setAttribute("aria-describedby", status.id); // the error beside the button is read with the field
            if (err.field === chips) more.open = true;
            (err.field === chips ? chips.querySelector<HTMLElement>(".pchip") : err.field)?.focus();
          }
          if (err instanceof StaleError) setLabel(btn, "Add again");
          else setLabel(btn, "Add with my passkey");
          return describeError(err);
        },
      );
    });

    det.append(
      h("summary", null, h("span", "plus-dot", icon("plus", "icon sm")), h("span", null, "Add an expense")),
      h(
        "div",
        "add-body",
        h("label", { class: "field", attrs: { for: "add-desc" } }, h("span", null, "What was it?"), desc),
        h(
          "div",
          "add-row add-money",
          h("div", "field", h("label", { class: "field-l", attrs: { for: "add-amt" } }, "Amount"), h("div", "amt-box", amt, h("span", "sel cur-sel", cur))),
          payerField,
        ),
        seg4Field,
        autoEl,
        more,
        h("div", "add-actions", btn, status),
      ),
    );
    return { det, desc, refresh };
  }

  private renderStanding(st: State, v: MoneyView, me: MemberId | null): void {
    const s = this.standing(st, v, me);
    const kids: Kid[] = [];
    if (s.amount) {
      const long = amountParts(s.amount.a, s.amount.cur).textContent!.length > 14;
      kids.push(h("p", "st-label", s.label), h("p", `st-amt${long ? " long" : ""}`, amountParts(s.amount.a, s.amount.cur, { cls: "hero-amt" })));
    } else {
      kids.push(h("p", "st-amt word", s.label));
    }
    if (s.sub) kids.push(h("p", "st-sub", s.sub));
    // nobody on this phone yet: the number is the group's; one tap to see it from your side
    if (!me && st.entries.length && st.members.some((m) => m.passkey && m.removed_seq === null)) {
      kids.push(
        h(
          "p",
          "st-me",
          h("button", { class: "linkish", attrs: { type: "button" }, onclick: () => (this.setTab("group"), this.mineEl.scrollIntoView({ behavior: motion(), block: "start" })) }, this.w("In the group? See your side with your passkey", "Is this yours? See your side with your passkey")),
        ),
      );
    }
    replaceKids(this.heroEl, ...kids);
  }

  private renderSettle(st: State, v: MoneyView, me: MemberId | null): void {
    if (!st.entries.length) {
      replaceKids(this.settleEl);
      return;
    }
    const any = v.cards.some((c) => c.transfers.length);
    // "Mark paid" needs a real amount in a real currency: only in "Each currency", only for a member signed in here.
    // On a party's row ("Ben + Cy → you") the confirm asks which of them paid (or got it)
    const canMark = !!me && this.data.ok;
    let open = false;
    let index = 0;
    const extra = (li: HTMLElement, t: Transfer, c: MoneyCard) => {
      const key = `${c.cur}|${t.from}|${t.to}`;
      li.dataset.key = key;
      const at = index++;
      if (!canMark || v.to || c.conv || c.left) return;
      if (this.pay?.key === key) {
        open = true;
        this.pay.index = at;
      }
      this.markPaid(st, li, t, c.cur, me!, key);
    };
    const list = any ? transferList(st, v.cards, me, extra) : h("p", "settle-none", icon("check", "icon sm"), "All square: nobody owes anybody.");
    // the row it was open on is gone (paid by someone else, or the view changed): nothing left to confirm
    if (this.pay && !open && !payBusy(this.pay)) this.pay = null;
    // one quiet line, so the first view stays as it was
    const hint = canMark && any && v.to ? "Switch to Each currency to mark a payment." : null;
    // the payments first; "Show in" under them changes how they (and the balances) are shown
    replaceKids(this.settleEl, h("h2", null, "Settle up"), list, hint ? h("p", "settle-hint", hint) : null, this.settleStatus, this.showInField(st));
  }

  /** A quiet "Mark paid" at the end of a Settle up row; when it is the open one, the confirm inside the row. A payment
   * is always between two members, so on a party's side ("Ben + Cy") the confirm asks which of them paid, or got it:
   * the party's balance moves the same either way. */
  private markPaid(st: State, li: HTMLElement, t: Transfer, cur: Currency, me: MemberId, key: string): void {
    const p = this.pay?.key === key ? this.pay : null;
    const mark = h("button", { class: "t-mark", attrs: { type: "button", "data-key": key, "aria-expanded": String(!!p) } }, "Mark paid");
    mark.addEventListener("click", () => this.openPay(key, t, me));
    li.classList.add("markable");
    li.appendChild(mark);
    if (!p) return;
    p.t = t;
    p.cur = cur;
    p.li = li;
    li.classList.add("paying");
    // the question names who is picked so far ("Ben + Cy paid you …" until one of them is); save waits for the picks
    const q = h("p", "t-q");
    // AUTO_RATE: "≈ 32.11 USD at today's market rate", before signing
    const autoText = this.autoLine(st, cur, t.amount, localDay(new Date()));
    const sync = () => {
      replaceKids(q, `${capital(sayName(st, p.pick.from ?? t.from, me))} paid ${sayName(st, p.pick.to ?? t.to, me)} `, h("span", "amt-txt", money(t.amount, cur)), " today?");
      if (!payBusy(p)) p.save.disabled = !p.pick.from || !p.pick.to;
    };
    const who = (side: "from" | "to") => {
      const id = side === "from" ? t.from : t.to;
      if (!isParty(id)) return null;
      const label = side === "from" ? "Who paid?" : "Who got it?";
      const chips = id.split("+").map((m) => {
        const b = h(
          "button",
          { class: "t-who", attrs: { type: "button", "data-m": m, "data-side": side, "aria-pressed": String(p.pick[side] === m) } },
          avatar(st, m, "sm"),
          h("span", "t-who-n", m === me ? "You" : nameOf(st, m)),
          icon("check", "icon t-who-tick"),
        );
        b.addEventListener("click", () => {
          if (payBusy(p)) return;
          p.pick[side] = m;
          for (const c of chips) c.setAttribute("aria-pressed", String(c === b));
          sync();
        });
        return b;
      });
      return h("div", { class: "t-who-row", attrs: { role: "group", "aria-label": label } }, h("p", "t-who-q", label), h("div", "t-who-chips", ...chips));
    };
    sync();
    const box = h(
      "div",
      { class: "t-confirm", attrs: { role: "group", "aria-label": "Mark this payment as paid" } },
      q,
      autoText ? h("p", "t-auto", autoText) : null,
      who("from"),
      who("to"),
      h("div", "t-btns", p.save, p.cancel),
      p.status,
    );
    box.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") p.cancel.click();
    });
    li.appendChild(box);
  }

  private redrawMoney(): void {
    if (this.data.state) this.renderMoney(this.data.state);
  }

  /** Open the confirm on one row (one at a time); its buttons, picks and status live until it is saved or cancelled. */
  private openPay(key: string, t: Transfer, me: MemberId): void {
    if (this.pay && payBusy(this.pay)) return; // one save at a time
    // a single member's side is that member; a party's side starts unpicked, unless the viewer is in it
    const side = (id: string): MemberId | null => (!isParty(id) ? id : hasMe(id, me) ? me : null);
    const p: PayConfirm = {
      key,
      save: button("Save with my passkey", "btn t-save", "key"),
      cancel: button("Cancel", "btn t-cancel"),
      status: statusLine(),
      t: null,
      cur: "",
      li: null,
      index: -1,
      pick: { from: side(t.from), to: side(t.to) },
    };
    this.pay = p;
    setStatus(this.settleStatus, "", "");
    p.save.addEventListener("click", () => this.savePay(p));
    p.cancel.addEventListener("click", () => {
      if (payBusy(p) || this.pay !== p) return;
      this.pay = null;
      this.redrawMoney();
      this.settleEl.querySelector<HTMLElement>(`.t-mark[data-key="${CSS.escape(key)}"]`)?.focus();
    });
    this.redrawMoney();
    // nothing to pick: straight to save; else the first one to pick
    (p.save.disabled ? p.li?.querySelector<HTMLElement>('.t-who[aria-pressed="false"]') : p.save)?.focus();
  }

  /** Sign the payment the row shows, exactly as the assistant's chit_record_payment writes one: from, to, currency,
   * amount, date (today). */
  private savePay(p: PayConfirm): void {
    const t = p.t;
    const cur = p.cur;
    const { from, to } = p.pick;
    if (!t || !cur || !from || !to || this.pay !== p) return;
    const date = localDay(new Date());
    void runBusy(
      p.save,
      p.status,
      async (step) => {
        // AUTO_RATE: today's table, asked fresh, before the passkey
        const st0 = this.data.state;
        let table: MarketTable | null = null;
        const tried = !!st0 && this.autoRateOn && !!autoTarget(st0, { currency: cur });
        if (tried) {
          step("Getting today's market rate…");
          table = await this.tableFor(date);
        }
        let pinned = false;
        await this.sign((st) => {
          // the latest entries came in just before signing and the row changed or went: never sign what it no longer says
          if (!p.li?.isConnected || !p.t || p.t.amount !== t.amount) throw new Error("The balances just changed. Look at Settle up again, then save.");
          // one payment between the two members, for the row's whole amount (a party's balance moves the same whoever of it is picked)
          const auto = this.autoFor(st, cur, t.amount, date, table);
          pinned = !!auto;
          const body = { from, to, currency: cur, amount: t.amount, date };
          return { type: "payment", body: auto ? { ...body, fx: [auto.fx] } : body };
        }, step);
        const st = this.data.state!;
        const me = this.me()?.member ?? null;
        const ghost = p.li;
        this.pay = null;
        this.renderMoney(st);
        setStatus(
          this.settleStatus,
          "ok",
          `Saved: ${capital(sayName(st, from, me))} paid ${sayName(st, to, me)} ${money(t.amount, cur)}. It's in History under ${dayWord(date)}.${tried && !pinned ? ` ${NO_RATE_NOW}` : ""}`,
        );
        this.leave(ghost, p.index, p.key);
      },
      (err) => {
        setLabel(p.save, err instanceof StaleError ? "Save again" : "Save with my passkey");
        const msg = describeError(err);
        if (!p.li?.isConnected && this.pay === p) {
          // the row is gone: say it under Settle up instead
          this.pay = null;
          this.redrawMoney();
          setStatus(this.settleStatus, "error", msg);
        }
        return msg;
      },
    );
  }

  /** The paid row, as it was drawn, slides out of the list where it stood (none of that under reduced motion). */
  private leave(ghost: HTMLElement | null, index: number, key: string): void {
    if (!ghost || typeof ghost.animate !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    if (this.settleEl.querySelector(`li.transfer[data-key="${CSS.escape(key)}"]`)) return; // still owed (it changed): nothing leaves
    let ul = this.settleEl.querySelector("ul.transfers");
    let host: HTMLElement | null = null;
    if (!ul) {
      host = h("ul", { class: "transfers", attrs: { "aria-hidden": "true" } });
      this.settleEl.querySelector("h2")?.after(host);
      ul = host;
    }
    ghost.classList.remove("paying");
    ghost.classList.add("paid");
    ghost.removeAttribute("data-cur"); // not a row any more: nothing reads it as one while it goes
    ghost.removeAttribute("data-key");
    ghost.setAttribute("aria-hidden", "true");
    ghost.querySelector(".t-confirm")?.remove();
    ghost.querySelector(".t-mark")?.replaceWith(h("span", "t-paid", icon("check", "icon xs"), "Paid"));
    ul.insertBefore(ghost, ul.children[index] ?? null);
    const tall = `${Math.round(ghost.getBoundingClientRect().height)}px`;
    const gone = { opacity: 0, transform: "translateX(28px)" };
    const anim = ghost.animate(
      [
        { opacity: 1, transform: "none", maxHeight: tall },
        { ...gone, maxHeight: tall, offset: 0.55 },
        { ...gone, maxHeight: "0px", minHeight: "0px", paddingTop: "0px", paddingBottom: "0px" },
      ],
      { duration: 560, easing: "ease-in-out", fill: "forwards" },
    );
    const done = () => {
      ghost.remove();
      if (host && !host.childElementCount) host.remove();
    };
    anim.finished.then(done, done);
  }

  /** "Parties | Per person" switch, only when a party is in force. */
  private partySwitch(st: State): HTMLElement | null {
    const together = st.together ?? [];
    if (!together.length) return null;
    const mk = (label: string, per: boolean) => {
      const b = h("button", { class: "seg-btn", attrs: { type: "button", "aria-pressed": String(this.perPerson === per) } }, label);
      b.addEventListener("click", () => {
        if (this.perPerson === per) return;
        this.perPerson = per;
        this.renderMoney(st);
      });
      return b;
    };
    return h(
      "div",
      "party-row",
      h("p", "party-note", this.perPerson ? "Shown per person." : `${partiesText(st, together)} counted as one.`),
      h("div", { class: "seg", attrs: { role: "group", "aria-label": "How to show parties" } }, mk("Together", false), mk("Per person", true)),
    );
  }

  /** "Show everything in": each in its own currency, or one of them at the rates in the entries. */
  private showInField(st: State): HTMLElement | null {
    const curs = this.viewCurrencies(st);
    if (curs.length < 2) return null;
    // chips, right under the payments: "Each currency" keeps every currency apart, a currency turns it all into that one
    const box = h("div", { class: "seg show-in", attrs: { id: "show-in", role: "group", "aria-labelledby": "show-in-l", "data-value": this.showIn } });
    for (const c of ["", ...curs]) {
      const b = h("button", { class: "seg-btn", attrs: { type: "button", "data-cur": c, "aria-pressed": String(c === this.showIn) } }, c || "Each currency");
      b.addEventListener("click", () => {
        if (this.showIn === c) return;
        // keyboard: the focus stays on the chip just picked (it is drawn again); a tap leaves no ring behind
        const keys = b.matches(":focus-visible");
        this.showInPicked = true;
        this.showIn = c;
        this.renderMoney(st);
        this.renderHistory(st);
        if (keys) (document.querySelector(`#show-in [data-cur="${c}"]`) as HTMLElement | null)?.focus();
      });
      box.appendChild(b);
    }
    return h("div", "settle-in", h("span", { class: "settle-in-l", attrs: { id: "show-in-l" } }, "Show in"), box);
  }

  private renderBalances(st: State, v: MoneyView, me: MemberId | null): void {
    const kids: Kid[] = [h("h2", null, "Balances")];
    if (!st.entries.length) {
      // signed in: one button opens the add form; either way, the assistant can log it too (History says the same)
      kids.push(this.firstRun(me));
      replaceKids(this.balancesEl, ...kids);
      return;
    }
    kids.push(h("div", "bal-tools", this.partySwitch(st)));
    if (v.error) kids.push(h("p", "status error", icon("warn", "icon sm"), v.error));
    if (!v.cards.length) {
      kids.push(h("div", "card empty", h("p", null, "Everyone is even.")));
      replaceKids(this.balancesEl, ...kids);
      return;
    }
    kids.push(tiles(st, v.cards, me));
    if (v.cv) kids.push(this.convNote(st, v.cv));
    const det = h(
      "details",
      "everyone",
      h("summary", null, h("span", null, "Everyone's balances"), icon("chevron", "icon sm chev")),
      peopleList(st, v.cards, me),
    );
    det.open = this.everyoneOpen;
    det.addEventListener("toggle", () => {
      this.everyoneOpen = det.open;
    });
    kids.push(det);
    replaceKids(this.balancesEl, ...kids);
  }

  /** Under the tiles when one currency is picked: which rates were used, what had none. */
  private convNote(st: State, cv: ViewIn): HTMLElement {
    const box = h("div", "conv-note");
    if (cv.used.length || cv.chained.length || cv.daily.length) {
      const ul = h("ul", "rates");
      for (const u of cv.used) {
        for (const r of u.rates) {
          ul.appendChild(h("li", null, h("span", "mono", rateText(u.from, r.rate, cv.currency)), ` · ${r.source} · ${plural(r.entries, "entry", "entries")}`));
        }
      }
      // one recorded hop, then a rate from there: "ARS → EUR at each entry's own rate, then 1 EUR = 25 CZK"
      for (const c of cv.chained) {
        ul.appendChild(
          h("li", null, `${c.from} → ${c.through} at each entry's own rate, then `, h("span", "mono", rateText(c.through, c.rate, cv.currency)), ` · ${c.source} · ${plural(c.entries, "entry", "entries")}`),
        );
      }
      // no rate of its own: each entry at the market rate of its own day, "CLP → USD at each entry's day's market rate"
      for (const d of cv.daily) {
        const route = d.through ? `${d.from} → ${d.through} at each entry's own rate, then ${d.through} → ${cv.currency}` : `${d.from} → ${cv.currency}`;
        ul.appendChild(h("li", null, `${route} at each entry's day's market rate · ${dayRange(d.first, d.last)} · ${plural(d.entries, "entry", "entries")} · view only`));
      }
      // one quiet line; the list of rates opens on a tap
      box.appendChild(h("details", "blk rates-fold", h("summary", null, `Rates used for ${cv.currency}`), ul));
    }
    // every entry left out is listed, also those whose currency nets to zero (no tile for them, but not in the total)
    if (!allConverted(cv)) {
      const left = notConverted(st, cv);
      const even = left.filter((l) => l.even).map((l) => l.currency);
      const tiles = left.length - even.length;
      const one = even.length === 1;
      const why = even.length
        ? ` ${even.join(", ")} ${one ? "nets" : "net"} to zero, so ${one ? "it moves" : "they move"} no balance, but ${one ? "it is" : "they are"} not in the ${cv.currency} total.` +
          (tiles ? " The rest stay in their own currency (the “no rate” tiles)." : "")
        : " They stay in their own currency (the “no rate” tiles).";
      box.appendChild(
        h(
          "div",
          "blk unconv",
          h("p", "blk-h", "Not converted"),
          h("p", null, `No rate into ${cv.currency} was recorded for `, ...cv.missing.flatMap((s, i) => [i ? ", " : "", this.jumpLink(s)]), `.${why}`),
          cv.unknownDays.length
            ? h("p", "muted small", `No market rate known here yet for ${dayRange(cv.unknownDays[cv.unknownDays.length - 1]!, cv.unknownDays[0]!)}; they come in when the server has them.`)
            : null,
          h("p", "muted small", "Ask your assistant to add a rate to those entries, or settle them in their own currency."),
        ),
      );
    }
    return box;
  }

  private renderCash(st: State): void {
    let lots: ReturnType<typeof cashLots> = [];
    try {
      lots = cashLots(st);
    } catch {
      lots = [];
    }
    if (!lots.length) {
      replaceKids(this.cashEl);
      return;
    }
    const me = this.me()?.member ?? null;
    replaceKids(this.cashEl, h("h2", null, "Cash left"), cashList(st, lots, me, (s) => this.jump(s)));
  }

  private currencies(st: State): Currency[] {
    const set = new Set<Currency>();
    for (const e of st.entries) {
      if (e.voided) continue;
      set.add(e.body.currency);
      for (const f of e.body.fx ?? []) set.add(f.to);
    }
    return [...set].sort();
  }

  /** The currencies money can be shown in: those in use, and the main currency a note chose even before anything
   * was paid in it (the entries then show converted into it). */
  private viewCurrencies(st: State): Currency[] {
    const curs = this.currencies(st);
    const main = st.mainCurrency;
    return main && curs.length && !curs.includes(main) ? [...curs, main].sort() : curs;
  }

  /** The members as a row of initials in the header: one tap goes to the Group section. */
  private faces(st: State): HTMLElement | null {
    const live = st.members.filter((m) => m.removed_seq === null);
    if (!live.length) return null;
    const shown = live.slice(0, 4);
    const b = h(
      "button",
      { class: "faces", attrs: { type: "button", "aria-label": this.tabUi ? live.map((m) => m.name).join(" and ") : `Group: ${live.map((m) => m.name).join(", ")}` } },
      ...shown.map((m) => {
        const a = avatar(st, m.id);
        if (m.joined_seq === null) a.classList.add("invited");
        return a;
      }),
      live.length > shown.length ? h("span", { class: "av more", attrs: { "aria-hidden": "true" } }, `+${live.length - shown.length}`) : null,
    );
    b.addEventListener("click", () => (this.setTab("group"), this.groupEl.scrollIntoView({ behavior: motion(), block: "start" })));
    return b;
  }

  /** Bring a History row into view (only as far as needed) and flash it once. */
  private showRow(seq: number): void {
    const el = document.getElementById(`e${seq}`);
    if (!el) return;
    el.scrollIntoView({ behavior: motion(), block: "nearest" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  }

  private jumpLink(seq: number): HTMLElement {
    return h("button", { class: "linkish mono", attrs: { type: "button" }, onclick: () => this.jump(seq) }, `#${seq}`);
  }

  private jump(seq: number): void {
    const st = this.data.state;
    if (!st) return;
    this.setTab("history");
    let el = document.getElementById(`e${seq}`);
    if (!el && !this.showAll) {
      this.showAll = true;
      this.renderHistory(st);
      el = document.getElementById(`e${seq}`);
    }
    if (!el) {
      // inside a closed "N imported entries" group: open it
      const group = [...this.historyEl.querySelectorAll<HTMLElement>("details.slip-group")].find((d) =>
        (d.dataset.seqs ?? "").split(",").includes(String(seq)),
      );
      if (group) {
        this.openGroups.add(Number((group.dataset.seqs ?? "").split(",")[0]));
        this.renderHistory(st);
        el = document.getElementById(`e${seq}`);
      }
    }
    if (!el) return;
    el.scrollIntoView({ behavior: motion(), block: "center" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  }

  /** "N imported entries": one tap opens the run (each row in it with its own tick). Open state is kept by the run's
   * newest seq. */
  private importGroup(run: HistRow[]): HTMLElement {
    const key = run[0]!.seq;
    const sources = [...new Set(run.map((r) => r.imported))];
    const det = h(
      "details",
      "slip-group",
      h(
        "summary",
        "ent-face",
        h("span", { class: "ic k-imported", attrs: { role: "img", "aria-label": "imported", title: "imported" } }, icon("imported")),
        h(
          "span",
          "ent-main",
          h("span", "desc", `${run.length} imported entries`),
          h("span", "meta", importedTag(), sources.length === 1 ? ` from ${sources[0]}` : null, runSpan(run) ? ` · ${runSpan(run)}` : null),
        ),
        h("span", "ent-amt", icon("chevron", "icon sm chev")),
      ),
    );
    const inner = h("div", "slips-inner");
    const fill = () => {
      if (!inner.childElementCount) for (const r of run) inner.appendChild(this.trow(r));
    };
    if (this.openGroups.has(key)) {
      det.open = true;
      fill();
    }
    det.addEventListener("toggle", () => {
      if (det.open) {
        this.openGroups.add(key);
        fill();
      } else this.openGroups.delete(key);
    });
    det.appendChild(inner);
    det.dataset.seqs = run.map((r) => r.seq).join(",");
    return det;
  }

  private rowCtx(st: State, me: MemberId | null): RowCtx {
    return { state: st, meId: me, jump: (s: number) => this.jump(s), open: this.open, mark: (seq, actor) => this.markOf(st, seq, actor), showIn: this.showIn || undefined };
  }

  // ---------------------------------------------------------------- History, ticked off by hand (web/ticks.ts)

  private tickKey(): string {
    return TICK_KEY + this.data.group;
  }

  private saveTicks(t: Ticks): void {
    try {
      localStorage.setItem(this.tickKey(), ticksText(t));
    } catch {
      /* private mode or storage full: the ticks hold for this visit */
    }
  }

  /** This phone's ticks, read once. A phone with none starts from what it already knew: the old "seen" mark or the
   * person's last passkey confirmation, whichever is later; with neither, everything so far counts as ticked. */
  private loadTicks(st: State): Ticks {
    if (this.ticks) return this.ticks;
    let t: Ticks | null = null;
    try {
      t = parseTicks(localStorage.getItem(this.tickKey()));
    } catch {
      t = null;
    }
    if (!t) {
      const me = this.me()?.member;
      const sealed = me ? (st.members.find((m) => m.id === me)?.confirmed_seq ?? null) : null;
      t = startTicks({ seen: this.seenAtStart, sealed, head: st.head.seq });
      this.saveTicks(t);
    }
    this.ticks = t;
    return t;
  }

  /** Every History row as the tick logic sees it: who logged it, whose key signed it, what voided or replaced it. */
  private tickRows(st: State): TickRow[] {
    const pk = (seq: number) => this.data.events[seq - 1]?.sig?.alg === "webauthn";
    const change = (v: Voided | null) => (v ? { seq: v.by_seq, actor: v.actor, passkey: pk(v.by_seq) } : null);
    return [
      ...st.entries.map((e) => ({ seq: e.seq, actor: e.actor, passkey: pk(e.seq), change: change(e.voided) })),
      ...(st.cash ?? []).map((c) => ({ seq: c.seq, actor: c.actor, passkey: pk(c.seq), change: change(c.voided) })),
      ...(st.assumptions ?? []).map((a) => ({ seq: a.seq, actor: a.actor, passkey: pk(a.seq) })),
    ];
  }

  /** Right before a tick or an Undo writes: what another tab of this browser stored meanwhile, taken over (its
   * storage event may not have arrived yet), so the write builds on the latest state, never on an older copy. */
  private syncTicks(st: State): void {
    if (!this.ticks) return;
    let theirs: Ticks | null = null;
    try {
      theirs = parseTicks(localStorage.getItem(this.tickKey()));
    } catch {
      return;
    }
    if (theirs && ticksText(theirs) !== ticksText(this.ticks)) this.ticks = adoptTicks(theirs, this.ticks, this.tickRows(st).map((r) => r.seq));
  }

  /** The ticks brought up to the record shown (what changed since is news), saved when that changed anything. */
  private freshTicks(st: State, me: MemberId | null): Ticks {
    this.loadTicks(st);
    this.syncTicks(st); // another tab's newer ticks first: this render may save, and must not write over them
    const before = this.loadTicks(st);
    const t = reconcile(before, this.tickRows(st), me, st.head.seq);
    if (t !== before) {
      this.ticks = t;
      this.saveTicks(t);
    }
    return t;
  }

  /** What a row's tick calls it: "Taxi", "Ben paid you", "Ana got cash", "note “Ben and Cy count as one”". */
  private rowName(st: State, e: State["entries"][number], me: MemberId | null): string {
    if (e.kind === "expense") return e.body.desc;
    return `${capital(sayName(st, e.body.from, me))} paid ${sayName(st, e.body.to, me)}`;
  }

  private renderHistory(st: State): void {
    const me = this.me()?.member ?? null;
    const is = ticker(this.freshTicks(st, me));
    const entryOf = new Map(st.entries.map((e) => [e.seq, e]));
    // one signal per row: not ticked off yet says "new to you"; on such an expense someone else added, the person's
    // part of it: "your share 4,500.00", whoever paid (the row's line says who). Never what is left to pay or get
    // back: one row is not a balance, and "you owe" or "you get back" on it would read as still open.
    const owe = (seq: number): string | null => {
      const e = entryOf.get(seq);
      if (!me || !e || is(seq) || e.actor === me || e.kind !== "expense" || e.voided) return null;
      const share = e.body.owed.find((x) => x.m === me)?.amt ?? 0;
      return share > 0 ? `your share ${bare(share, e.body.currency)}` : null;
    };
    const ctx: RowCtx = { ...this.rowCtx(st, me), owe };
    // each row under the day it happened (its own date; a note has none, so the day it was written), newest day
    // first; within a day, newest logged first
    type Row = HistRow;
    const clip = (t: string) => (t.length > 40 ? `${t.slice(0, 39)}…` : t);
    const rows: Row[] = [
      ...st.entries.map((e): Row => ({ seq: e.seq, day: e.body.date, imported: e.body.imported, name: this.rowName(st, e, me), draw: () => entryRow(e, ctx) })),
      ...(st.cash ?? []).map((c): Row => ({ seq: c.seq, day: c.body.date, name: `${capital(sayName(st, c.body.member, me))} got cash`, draw: () => cashRow(c, ctx) })),
      ...(st.assumptions ?? []).map((a): Row => ({ seq: a.seq, day: localDay(new Date(a.ts)), name: `note “${clip(a.text)}”`, draw: () => noteRow(a, ctx) })),
    ].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.seq - a.seq));

    // more than IMPORT_RUN imported entries in a row fold into one group (it sits under the day of its newest one)
    const units: Array<Row | Row[]> = [];
    for (let i = 0; i < rows.length; ) {
      let j = i;
      while (j < rows.length && rows[j]!.imported) j++;
      if (j - i > IMPORT_RUN) {
        units.push(rows.slice(i, j));
        i = j;
      } else if (j > i) {
        units.push(...rows.slice(i, j));
        i = j;
      } else {
        units.push(rows[i]!);
        i++;
      }
    }
    // which rows are ticked, and where "You've seen up to here" goes (between units, as a row index too)
    const ticked = rows.map((r) => is(r.seq));
    const line = seenLine(
      units.map((u) => {
        const rs = Array.isArray(u) ? u : [u];
        const n = rs.filter((r) => is(r.seq)).length;
        return { ticked: n, unticked: rs.length - n };
      }),
    );
    let lineRow = 0;
    for (let i = 0; i < line.at; i++) lineRow += unitSize(units[i]!);
    this.hist = { rows, ticked, line: lineRow, index: new Map(rows.map((r, i) => [r.seq, i])) };

    const list = units;
    const shown = this.showAll ? list : list.slice(0, HISTORY_PAGE);
    const kids: Node[] = this.histHead(line);
    // a new group: the same start as Balances had (add the first expense), never a blank list
    if (!st.entries.length) kids.push(this.firstRun(me));
    if (list.length) {
      const box = h("div", "slips");
      let rowsOf: HTMLElement | null = null;
      let dayOf = "";
      const drawLine = line.at > 0 && line.at < units.length;
      shown.forEach((u, i) => {
        const day = (Array.isArray(u) ? u[0]! : u).day;
        const lineHere = drawLine && i === line.at;
        if (!rowsOf || day !== dayOf) {
          // the line goes between days when the seen part starts a day: the day's label stays with its rows
          if (lineHere) box.appendChild(this.seenLineEl());
          dayOf = day;
          rowsOf = h("div", "day-rows");
          box.appendChild(h("div", { class: "day", attrs: { "data-day": day } }, h("h3", "day-head", h("span", null, dayWord(day))), rowsOf));
        } else if (lineHere) rowsOf.appendChild(this.seenLineEl());
        rowsOf.appendChild(Array.isArray(u) ? this.groupRow(u) : this.trow(u));
      });
      kids.push(box);
      if (shown.length < list.length) {
        const more = button(`Show all ${rows.length}`, "btn wide");
        more.addEventListener("click", () => {
          this.showAll = true;
          this.renderHistory(st);
        });
        kids.push(more);
      }
    }
    replaceKids(this.historyEl, ...kids);
    this.historyEl.classList.toggle("untouched", !this.hasTicked()); // no grey before the person's first tick
    this.afterHistory();
  }

  /** "No expenses yet": the one thing to do in a new group (Balances shows it too). */
  private firstRun(me: MemberId | null): HTMLElement {
    const first = me ? button("Add your first expense", "btn primary", "plus") : null;
    first?.addEventListener("click", () => this.openAdd());
    return h(
      "div",
      "card empty first-run",
      h("span", { class: "ic k-receipt", attrs: { "aria-hidden": "true" } }, icon("receipt")),
      h("p", "empty-title", "No expenses yet"),
      first,
      h("p", "empty-or", me ? "or tell your assistant what you paid" : "Tell your assistant what you paid."),
    );
  }

  /** A History row in its margin: the quiet round tick (not ticked off yet), or the pencil tick it got. */
  private trow(r: HistRow): HTMLElement {
    const i = this.hist?.index.get(r.seq);
    const ticked = i !== undefined && !!this.hist!.ticked[i];
    return this.tickWrap(r.draw(), ticked, r.seq, `${r.name}, ${fmtDay(r.day)}`, r.seq);
  }

  /** A folded run of imported rows: ticked when all of it is; its tick ticks from its first row not ticked yet. */
  private groupRow(run: HistRow[]): HTMLElement {
    const hst = this.hist!;
    const open = run.find((r) => !hst.ticked[hst.index.get(r.seq)!]);
    const span = runSpan(run);
    return this.tickWrap(this.importGroup(run), !open, (open ?? run[0]!).seq, `${run.length} imported entries${span ? `, ${span}` : ""}`, run[0]!.seq);
  }

  private tickWrap(el: HTMLElement, ticked: boolean, from: number, label: string, seq: number): HTMLElement {
    const w = h("div", { class: `trow${ticked ? " ticked" : ""}`, attrs: { "data-seq": String(seq) } });
    // ticked: nothing of its own to show (grey, under the line, says it); screen readers still hear it
    if (ticked) el.querySelector("summary")?.appendChild(h("span", "sr", " · ticked off"));
    else {
      const b = h(
        "button",
        { class: "tick", attrs: { type: "button", "aria-label": `Tick off until ${label}`, title: "Seen until here? Tick it off. Only on this phone, nobody else sees it." } },
        tickTarget(),
      );
      b.addEventListener("click", () => this.tickFrom(from, seq));
      w.appendChild(b);
    }
    w.appendChild(el);
    return w;
  }

  /** "History", and on its line "Tick off all 7" while rows are not ticked off (it takes the place of the small
   * reading hint on a phone); under it, when some of them sit further down (backdated, or changed by someone since),
   * how many, with a jump to the first. */
  private histHead(line: { above: number; below: number }): Node[] {
    const n = line.above + line.below;
    const title = h("h2", { attrs: { id: "history-h", tabindex: "-1" } }, "History", h("span", "h2-sub", "by day, newest first · tap one for the details"));
    if (!n) return [h("div", "hist-head", title)];
    const all = h("button", { class: "btn tick-all", attrs: { type: "button" } }, pencilTick("ta-tick"), h("span", "label", `Tick off all ${n}`));
    all.addEventListener("click", () => this.tickAllNow());
    const out: Node[] = [h("div", "hist-head has-ticks", title, all)];
    // first use on this phone only: one quiet line, gone for good after the first tick
    if (!this.hasTicked()) out.push(h("p", "tick-hint", "Tap a circle: seen from here down. Only you see it."));
    if (line.below) {
      const text = line.above ? `${line.below} of them further down` : line.below === 1 ? "It's further down" : "They're further down";
      const further = h("button", { class: "linkish further", attrs: { type: "button" } }, h("span", null, text), icon("chevron", "icon sm"));
      further.addEventListener("click", () => this.jumpFurther());
      out.push(h("p", "tick-further", further));
    }
    return out;
  }

  private seenLineEl(): HTMLElement {
    return h("p", "seen-line", pencilTick("seen-tick"), h("span", "seen-l", "You've seen up to here"), pencilLine());
  }

  private tickedOnceMem = false;
  private hasTicked(): boolean {
    if (this.tickedOnceMem) return true;
    try {
      this.tickedOnceMem = localStorage.getItem(TICKED_ONCE_KEY) === "1";
    } catch {
      /* no storage: the line shows until the first tick of this visit */
    }
    return this.tickedOnceMem;
  }
  private tickedOnce(): void {
    this.tickedOnceMem = true;
    this.historyEl.classList.remove("untouched");
    try {
      localStorage.setItem(TICKED_ONCE_KEY, "1");
    } catch {
      /* the visit remembers it */
    }
  }

  /** A tap on a row's tick: it and what it covers (web/ticks.ts tickTargets). `back`: the row the tick sits on (Undo
   * puts the keyboard back there). */
  private tickFrom(seq: number, back = seq): void {
    const hst = this.hist;
    const k = hst?.index.get(seq);
    if (!hst || k === undefined) return;
    const idx = tickTargets(hst.ticked, hst.line, k);
    if (!idx.length) return;
    // the keyboard goes on to the nearest row above still not ticked off (else the top of the list)
    let next: number | "all" = "all";
    for (let i = k - 1; i >= 0; i--) {
      if (!hst.ticked[i]) {
        next = hst.rows[i]!.seq;
        break;
      }
    }
    this.applyTicks(idx.map((i) => hst.rows[i]!.seq), back, next, false);
  }

  private tickAllNow(): void {
    const hst = this.hist;
    if (!hst) return;
    const seqs = hst.rows.filter((_, i) => !hst.ticked[i]).map((r) => r.seq);
    if (seqs.length) this.applyTicks(seqs, "all", "undo", true);
  }

  /** Tick `seqs` (or everything), keep what was there for Undo, draw History again (the rows settle), say so. */
  private applyTicks(seqs: number[], back: number | "all", focus: number | "all" | "undo", all: boolean): void {
    const st = this.data.state;
    if (!st) return;
    const me = this.me()?.member ?? null;
    this.syncTicks(st);
    const prev = this.freshTicks(st, me);
    const next = all ? tickAll(prev, st.head.seq) : withTicks(prev, seqs);
    // stored small (a page behind another tab's ticks leaves them as they are)
    this.ticks = prev.head <= st.head.seq ? compact(next, this.tickRows(st).map((r) => r.seq)) : next;
    this.saveTicks(this.ticks);
    this.tickUndo = { seqs, back };
    this.tickedOnce();
    this.settling = new Set(seqs);
    this.focusAfter = focus;
    this.showToast(`Ticked off ${seqs.length}`);
    this.renderHistory(st);
    this.say(`Ticked off ${plural(seqs.length, "row", "rows")}. Only on this phone.`);
  }

  private undoTick(): void {
    const u = this.tickUndo;
    const st = this.data.state;
    if (!u || !st) return;
    this.tickUndo = null;
    // never an old snapshot back: another tab may have ticked since, and new records may have come in
    this.syncTicks(st);
    const now = this.freshTicks(st, this.me()?.member ?? null);
    this.ticks = now.head <= st.head.seq ? compact(undoTicks(now, u.seqs), this.tickRows(st).map((r) => r.seq)) : undoTicks(now, u.seqs);
    this.saveTicks(this.ticks);
    this.hideToast();
    this.settling = null;
    this.focusAfter = u.back;
    this.renderHistory(st);
    this.say("Undone: those rows are not ticked off again.");
  }

  /** The first row not ticked off under the seen line: scrolled to, flashed, its tick focused. */
  private jumpFurther(): void {
    const hst = this.hist;
    if (!hst) return;
    let i = hst.line;
    while (i < hst.rows.length && hst.ticked[i]) i++;
    const row = hst.rows[i];
    if (!row) return;
    this.jump(row.seq);
    const el = document.getElementById(`e${row.seq}`);
    el?.closest(".trow")?.querySelector<HTMLElement>(":scope > .tick")?.focus({ preventScroll: true });
  }

  /** Right after History is drawn: the rows just ticked grey out top to bottom (on screen only, SETTLE_TOTAL_MS in all,
   * none under reduced motion); the focus goes where the tap left it. */
  private afterHistory(): void {
    const settle = this.settling;
    this.settling = null;
    if (settle?.size && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const vh = window.innerHeight;
      const on = [...this.historyEl.querySelectorAll<HTMLElement>(".trow.ticked")].filter((w) => {
        if (!settle.has(Number(w.dataset.seq))) return false;
        const r = w.getBoundingClientRect();
        return r.height > 0 && r.bottom > 0 && r.top < vh;
      });
      const step = on.length > 1 ? Math.min(45, (SETTLE_TOTAL_MS - SETTLE_MS) / (on.length - 1)) : 0;
      on.forEach((w, i) => {
        w.style.setProperty("--settle-at", `${Math.round(i * step)}ms`);
        w.classList.add("settle");
      });
      this.historyEl.querySelector(".seen-line")?.classList.add("draw");
      window.setTimeout(() => {
        for (const w of on) w.classList.remove("settle");
      }, SETTLE_TOTAL_MS + 120);
    }
    const f = this.focusAfter;
    this.focusAfter = null;
    if (f === null) return;
    let el: HTMLElement | null = null;
    if (f === "undo") el = this.toast.hidden ? null : this.toastUndo;
    else if (typeof f === "number") el = this.tickOf(f);
    el ??= this.historyEl.querySelector<HTMLElement>(".tick-all");
    el ??= this.historyEl.querySelector<HTMLElement>("#history-h");
    el?.focus({ preventScroll: true });
  }

  /** The tick of the row `seq` (or of the folded run it is in). */
  private tickOf(seq: number): HTMLElement | null {
    const direct = this.historyEl.querySelector<HTMLElement>(`.trow[data-seq="${seq}"] > .tick`);
    if (direct) return direct;
    const run = [...this.historyEl.querySelectorAll<HTMLElement>(".trow > details.slip-group")].find((d) => (d.dataset.seqs ?? "").split(",").includes(String(seq)));
    return run?.parentElement?.querySelector<HTMLElement>(":scope > .tick") ?? null;
  }

  // ---------------------------------------------------------------- "Ticked off 5 · Undo"

  private showToast(text: string): void {
    replaceKids(this.toastText, text);
    this.toast.hidden = false;
    this.root.classList.add("toasting");
    this.toast.classList.remove("in");
    void this.toast.offsetWidth;
    this.toast.classList.add("in");
    this.toastLater(TOAST_MS);
  }

  private toastLater(ms: number): void {
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      if (this.toastHeld) return;
      this.hideToast();
      this.tickUndo = null;
    }, ms);
  }

  private hideToast(): void {
    window.clearTimeout(this.toastTimer);
    // the keyboard was on Undo: it goes to the top of History, never to nowhere
    if (this.toast.contains(document.activeElement)) {
      (this.historyEl.querySelector<HTMLElement>(".tick-all") ?? this.historyEl.querySelector<HTMLElement>("#history-h"))?.focus({ preventScroll: true });
    }
    this.toast.hidden = true;
    this.toastHeld = false;
    this.root.classList.remove("toasting");
  }

  /** Said once to screen readers (cleared first, so the same words are said again). */
  private say(text: string): void {
    this.tickLive.textContent = "";
    window.setTimeout(() => {
      this.tickLive.textContent = text;
    }, 60);
  }

  // ---------------------------------------------------------------- the main currency

  /**
   * "Main currency" on the Group tab: the code in big type, who chose it and when (with a link to the note), or what
   * totals use while nobody has (the code then drawn dashed: provisional). Signed in here, and with the server taking
   * it (MAIN_CURRENCY_WRITES): Choose / Change opens a small picker, the currencies in use and a 3-letter field, and
   * saving signs a note "Main currency: CLP" with the passkey, like any other note.
   */
  private renderMainCur(st: State): void {
    const main = mainCurrencyOf(st);
    const me = this.me()?.member ?? null;
    const can = this.mainCurOn && !!me && this.data.ok;
    const p = (this.mainPick ??= this.buildMainPick());
    const busy = p.save.getAttribute("aria-busy") === "true";
    if (p.open && !can && !busy) p.open = false;

    const set = main?.how === "set";
    let title: string;
    let sub: Kid[];
    if (set) {
      const n = main.note;
      title = this.w("The group's choice for totals.", "Your choice for totals, for you both.");
      // a note's choice, or (no note) the creator's when the group was made: the genesis, record #1
      sub = n
        ? [`Chosen by ${sayName(st, n.said_by ?? n.actor, me)} on ${fmtDay(localDay(new Date(n.ts)))}, note `, this.jumpLink(n.seq), "."]
        : [`Chosen by ${sayName(st, "m1", me)} ${this.w("when the group was created", "when it was started")}.`];
    } else {
      title = "Not chosen yet.";
      sub = main
        ? [`Totals use ${main.currency} for now: ${main.how === "imported" ? "the currency the imported history is in" : "the currency most entries are in"}.`]
        : ["Totals will use the currency most entries are in."];
    }
    let change: HTMLButtonElement | null = null;
    if (can && !p.open) {
      change = button(set ? "Change" : "Choose", "btn small mc-change");
      change.addEventListener("click", () => {
        p.open = true;
        p.input.value = "";
        p.input.removeAttribute("aria-invalid");
        setStatus(p.status, "", "");
        if (this.data.state) this.renderMainCur(this.data.state);
        (this.mainCurEl.querySelector<HTMLElement>(".mc-chips .seg-btn") ?? p.input).focus();
      });
    }
    const row = h(
      "div",
      `mc-row${main ? "" : " none"}`,
      main ? h("p", { class: `mc-code${set ? "" : " provisional"}`, attrs: { id: "main-cur", "data-cur": main.currency, "data-set": String(set) } }, main.currency) : null,
      h("div", "mc-main", h("p", "mc-title", title), h("p", "mc-sub", ...sub), change),
    );
    replaceKids(this.mainCurEl, h("h3", null, "Main currency"), h("div", "card mc-card", row, p.open ? this.mainPicker(st, p) : null, p.status));
  }

  /** The picker's controls, made once: the 3-letter field, Save and Cancel, the status line. */
  private buildMainPick(): MainPick {
    const input = h("input", {
      class: "input mc-in",
      attrs: { id: "mc-code", type: "text", maxlength: "3", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", placeholder: "CLP", "aria-describedby": "mc-hint" },
    });
    const p: MainPick = { open: false, input, save: button("Save with my passkey", "btn primary", "key"), cancel: button("Cancel", "btn"), status: statusLine() };
    input.addEventListener("input", () => {
      const v = input.value.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3);
      if (input.value !== v) input.value = v;
      input.removeAttribute("aria-invalid");
      this.syncMainChips();
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        p.save.click();
      }
    });
    p.save.addEventListener("click", () => this.saveMainCur());
    p.cancel.addEventListener("click", () => {
      if (p.save.getAttribute("aria-busy") === "true") return;
      p.open = false;
      setStatus(p.status, "", "");
      if (this.data.state) this.renderMainCur(this.data.state);
      this.mainCurEl.querySelector<HTMLElement>(".mc-change")?.focus();
    });
    return p;
  }

  /** The open picker: one chip per currency in use (the one picked is pressed), or a code typed in the field. */
  private mainPicker(st: State, p: MainPick): HTMLElement {
    const curs = this.viewCurrencies(st);
    const chips = curs.length
      ? h(
          "div",
          { class: "seg mc-chips", attrs: { role: "group", "aria-label": "Currencies in use" } },
          ...curs.map((c) => {
            const b = h("button", { class: "seg-btn", attrs: { type: "button", "data-cur": c, "aria-pressed": String(c === p.input.value) } }, c);
            b.addEventListener("click", () => {
              p.input.value = c;
              p.input.removeAttribute("aria-invalid");
              this.syncMainChips();
            });
            return b;
          }),
        )
      : null;
    return h(
      "div",
      { class: "mc-pick", attrs: { role: "group", "aria-label": "Choose the main currency" } },
      chips,
      h("label", { class: "field mc-field", attrs: { for: "mc-code" } }, h("span", null, curs.length ? "Or type a code" : "Currency code"), p.input),
      h("p", { class: "hint", attrs: { id: "mc-hint" } }, `The currency you want totals in. It goes on record as a signed note; ${this.w("anyone in the group", "either of you")} can change it later.`),
      h("div", "mc-btns", p.save, p.cancel),
    );
  }

  private syncMainChips(): void {
    const v = this.mainPick?.input.value ?? "";
    for (const b of this.mainCurEl.querySelectorAll<HTMLElement>(".mc-chips .seg-btn")) b.setAttribute("aria-pressed", String(b.dataset.cur === v));
  }

  /** Sign the note "Main currency: CLP" with main_currency; the totals (and this page's Show in) follow it. */
  private saveMainCur(): void {
    const p = this.mainPick;
    if (!p) return;
    void runBusy(
      p.save,
      p.status,
      async (step) => {
        const cur = p.input.value.trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(cur)) {
          p.input.setAttribute("aria-invalid", "true");
          p.input.focus();
          throw new Error("Pick a currency, or type its 3-letter code, like CLP.");
        }
        const already = (s: State | null) => s?.mainCurrency === cur;
        if (already(this.data.state)) throw new Error(`${cur} is already the main currency.`);
        await this.sign((s) => {
          if (already(s)) throw new Error(`${cur} is already the main currency.`);
          return { type: "assumption", body: { text: `Main currency: ${cur}`, main_currency: cur } };
        }, step);
        p.open = false;
        p.input.value = "";
        // the person's own currency on this device: their next new group starts in it
        rememberMyCurrency(cur);
        // the person just chose: the totals on this page follow, whatever Show in chip they had tapped
        this.showInPicked = false;
        setLabel(p.save, "Save with my passkey");
        this.render();
        setStatus(p.status, "ok", `Saved. Totals show in ${cur} now, for ${this.w("everyone in the group", "you both")}.`);
        this.mainCurEl.querySelector<HTMLElement>(".mc-change")?.focus();
      },
      (err) => {
        if (err instanceof StaleError) setLabel(p.save, "Save again");
        return describeError(err);
      },
    );
  }

  private renderMembers(st: State): void {
    // a tab: "You and Dana", no admin, nobody to invite or take out
    if (this.tabUi) {
      replaceKids(this.membersEl, ...this.tabUi.members(st).childNodes);
      return;
    }
    const me = this.me();
    const meMember = me ? st.members.find((m) => m.id === me.member) : undefined;
    const iAmAdmin = !!meMember?.admin && this.data.ok;
    const ul = h("ul", "members");
    for (const m of st.members) {
      const av = avatar(st, m.id);
      if (m.joined_seq === null || m.removed_seq !== null) av.classList.add("invited");
      const li = h(
        "li",
        `member${m.removed_seq !== null ? " removed" : ""}`,
        av,
        h(
          "div",
          "m-main",
          h("p", "m-name", m.name, m.id === me?.member ? h("span", "pill you", "you") : null, m.admin ? h("span", "pill", "admin") : null),
          h("p", "m-status", memberStatus(st, m)),
          memberDetails(m),
        ),
      );
      if (iAmAdmin && m.joined_seq === null && m.removed_seq === null) {
        const status = statusLine();
        const again = button("New join link", "btn small", "key");
        again.addEventListener("click", () => {
          if (!window.confirm(`Make a new join link for ${m.name}? The old link stops working. ${m.name} stays the same member, and entries that name ${m.name} stay as they are.`)) return;
          void runBusy(again, status, async (step) => {
            step("Making a new invite key…");
            const k = await newEd25519Key();
            // the same member id and name with a fresh invite key: the old invite is used up
            await this.sign(() => ({ type: "invite", body: { member: m.id, name: m.name, invite_key: k.pub } }), step);
            this.showJoinLink(this.memberPanels, st.name, m.id, m.name, k.seed);
          }, (err) => describeError(err));
        });
        const cancel = button("Cancel invite", "btn small danger");
        cancel.addEventListener("click", () => {
          if (
            !window.confirm(
              `Cancel ${m.name}'s invite? Their join link stops working and ${m.name} can't join. Entries that name ${m.name} stay on that name (it shows as removed). Lost link? Use “New join link” instead.`,
            )
          ) return;
          void runBusy(cancel, status, async (step) => {
            await this.sign(() => ({ type: "remove_member", body: { member: m.id } }), step);
          }, (err) => describeError(err));
        });
        li.appendChild(h("div", "m-actions row gap", again, cancel, status));
      }
      ul.appendChild(li);
    }
    replaceKids(this.membersEl, h("h3", null, "Members"), this.memberPanels, h("div", "card", ul));
  }

  /** A join link shown once, in `panels`. */
  private showJoinLink(panels: HTMLElement, group: string, member: MemberId, name: string, seed: Uint8Array): void {
    const link = joinUrl(location.origin, this.data.group, this.data.viewKey, member, b64(seed));
    panels.prepend(
      secretPanel({
        title: `Join link for ${name}`,
        link,
        warning: [`Send it to ${name} yourself, privately.`, `It works once, for ${name} only. Anyone with it can join as ${name}.`, "It is shown only once."],
        share: { title: "Chit invite", text: "Join our group on Chit" },
        doneLabel: "Done, I sent it",
      }),
    );
    panels.scrollIntoView({ behavior: motion(), block: "start" });
  }

  private renderMine(st: State): void {
    const me = this.me();
    const key = me ? `${me.member}:${me.cred}` : "none";
    if (this.mineBuiltFor !== key) {
      this.mineBuiltFor = key;
      this.reuseEl = null; // it names who the link would add entries as
      replaceKids(this.mineActions);
      if (me) this.buildNewLinkForm();
      else this.buildThisIsMe(st);
    }
    if (!me) {
      this.linkSoon = false;
      replaceKids(this.mineEl, h("h3", null, "Your passkey"), this.mineActions);
      return;
    }
    const now = new Date().toISOString();
    const live = (s: State["sessions"][number]) => s.revoked_seq === null && s.expires > now;
    // active links first, newest first within each group
    const mine = st.sessions
      .filter((s) => s.member === me.member)
      .sort((a, b) => Number(live(b)) - Number(live(a)) || b.granted_seq - a.granted_seq);
    // every link still working runs out within LINK_WARN_DAYS (a newer one that lasts longer: nothing to say)
    const lastEnd = mine.filter(live).reduce((m, s) => (s.expires > m ? s.expires : m), "");
    const left = lastEnd ? Date.parse(lastEnd) - Date.now() : Infinity;
    this.linkSoon = left <= LINK_WARN_DAYS * DAY_MS;
    let expiry: HTMLElement | null = null;
    if (this.linkSoon) {
      const days = Math.max(1, Math.ceil(left / DAY_MS));
      const renew = button("New connector link", "btn primary small", "key");
      renew.addEventListener("click", () => this.newLinkBtn?.click());
      expiry = h(
        "div",
        { class: "banner info link-expiry", attrs: { role: "status" } },
        icon("info"),
        h(
          "div",
          "info-main",
          h("p", null, h("b", null, `Your assistant link stops working in ${plural(days, "day", "days")}`)),
          h("p", "small", `Make a new one and paste it into your assistant in place of the old one. It works for ${SESSION_DAYS} days.`),
          renew,
        ),
      );
    }
    replaceKids(this.mineList);
    if (!mine.length) this.mineList.appendChild(h("p", "muted", "No connector links yet."));
    const ul = h("ul", "links");
    for (const s of mine) {
      const active = s.revoked_seq === null && s.expires > now;
      const state = s.revoked_seq !== null ? `revoked (#${s.revoked_seq})` : s.expires <= now ? `expired ${fmtDate(s.expires)}` : `active · until ${fmtDate(s.expires)}`;
      const li = h(
        "li",
        `link${active ? "" : " dead"}`,
        h("div", "l-main", h("p", "l-label", s.label), h("p", "l-status", state, h("span", "mono muted", ` · key ${short(s.key)}`))),
      );
      if (active) {
        const status = statusLine();
        const rv = button("Revoke", "btn small danger");
        rv.addEventListener("click", () => {
          // revoking stops it here only: say where else this phone knows the link is (nothing secret: chit:links)
          const elsewhere = [...new Set(loadLinks().filter((r) => r.key === s.key && r.group !== this.data.group).map((r) => r.group_name))];
          if (!window.confirm(revokeQuestion(s.label, elsewhere, this.linkReuseOn))) return;
          void runBusy(rv, status, async (step) => {
            await this.sign(() => ({ type: "revoke", body: { key: s.key } }), step);
          }, (err) => describeError(err));
        });
        li.appendChild(h("div", "l-actions", rv, status));
      }
      ul.appendChild(li);
    }
    if (mine.length) this.mineList.appendChild(ul);
    // a default name no other link of mine has ("Claude connector 2"), until the person types their own
    if (this.linkLabel && !this.labelEdited) this.linkLabel.value = nextLinkLabel(mine.map((s) => s.label));
    const who = nameOf(st, me.member);
    const forget = h("button", { class: "linkish small", attrs: { type: "button" } }, "Not you? Unlink this phone");
    forget.addEventListener("click", () => {
      if (!window.confirm(`Unlink ${who}'s passkey from this phone's view${this.w(" of the group", "")}? (The passkey itself stays.)`)) return;
      forgetMe(this.data.group);
      this.mineBuiltFor = null;
      this.render();
    });
    this.pruneLinks(st);
    const reuse = this.reuseCard(st, me);
    replaceKids(this.mineEl, h("h3", null, "My links", h("span", "h2-sub", who)), expiry, reuse, h("div", "card", this.mineList, this.mineActions), this.sealCard(st, me.member), forget);
  }

  /**
   * "Seal with your passkey", folded away under My links: an optional extra, never asked for. One passkey tap signs the
   * record's `confirm` event (as it always did): it proves to the others that the person stands behind what their
   * assistant logged. Ticking off History is the everyday thing; this is for when it matters.
   */
  private sealCard(st: State, me: MemberId): HTMLElement {
    const { det, info, btn, status } = this.seal;
    if (!det.childElementCount) {
      det.append(
        h("summary", null, h("span", "seal-sum", icon("seal", "icon sm"), h("span", null, "Seal with your passkey"), h("span", "opt", "optional"))),
        h("p", "seal-why", "Worth it now and then: it proves to the others that you stand behind what your assistant logged up to now."),
        info,
        btn,
        status,
      );
    }
    const m = st.members.find((x) => x.id === me);
    const upTo = m?.confirmed_seq ?? null;
    // joining (or making the group) counts as sealing up to there; only a seal since then is worth naming
    const sealed = upTo !== null && upTo > (m?.joined_seq ?? 0);
    const open = this.unconfirmedMine(st, me);
    replaceKids(
      info,
      h(
        "p",
        "muted small",
        sealed ? `Last sealed up to #${upTo} (the record is at #${st.head.seq}).` : "Not sealed since you joined.",
        open ? ` Since then your assistant logged ${plural(open, "record", "records")} (they say “logged by assistant”).` : " Everything your assistant logged is sealed.",
      ),
    );
    return det;
  }

  /** Offer "Use my existing link here too" when the server allows it and this phone knows the person is in another
   * group (a link it made or added there, or another group it opened). */
  private offerReuse(): boolean {
    // a tab takes the person's own Claude link by their passkey alone (web/tab.ts, "Let Claude log here too")
    if (!this.linkReuseOn || this.tabUi) return false;
    return loadLinks().some((r) => r.group !== this.data.group) || listGroups().some((g) => g.group !== this.data.group);
  }

  /** This phone forgets its records of links that no longer work in this group (revoked or run out here). */
  private pruneLinks(st: State): void {
    const now = new Date().toISOString();
    for (const r of loadLinks()) {
      if (r.group !== this.data.group) continue;
      const s = st.sessions.find((x) => x.key === r.key);
      if (!s || s.revoked_seq !== null || s.expires <= now) forgetLink(r.key, r.group);
    }
  }

  /**
   * "Use my existing link here too": the person pastes the connector link their assistant already has; this phone
   * reads it in memory, asks the server until when it works, makes the link's proof for exactly this delegate (this
   * group, this member, this moment), wipes the seed, and the passkey signs the delegate. Nothing of the link is
   * kept. Their assistant keeps the same link and sees this group too, adding entries here as this member.
   */
  private reuseCard(st: State, me: Me): HTMLElement | null {
    if (this.reuseDone) return this.reuseDone;
    if (!this.offerReuse()) return null;
    if (this.reuseEl) return this.reuseEl;
    const who = nameOf(st, me.member);
    const status = statusLine();
    const open = button("Use my existing link here too", "btn", "key");
    const input = h("input", {
      class: "input mono",
      attrs: { id: "reuse-link", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: `${location.origin}/mcp/…`, "aria-describedby": "reuse-hint" },
    }) as HTMLInputElement;
    const add = button("Add it here with my passkey", "btn primary", "key");
    const form = h(
      "div",
      "reuse-form",
      h("label", { class: "field", attrs: { for: "reuse-link" } }, h("span", null, "Paste your connector link"), input),
      h("p", { class: "hint", attrs: { id: "reuse-hint" } }, "It is in your assistant's connector settings. This phone checks it and does not keep it."),
      add,
    );
    form.hidden = true;
    open.addEventListener("click", () => {
      form.hidden = false;
      open.hidden = true;
      input.focus();
    });
    add.addEventListener("click", () => {
      void runBusy(
        add,
        status,
        async (step) => {
          const text = seedFromConnectorLink(input.value);
          input.value = "";
          if (!text) {
            input.setAttribute("aria-invalid", "true");
            input.focus();
            throw new Error("That isn't a connector link. Paste the whole link: it ends in /mcp/ and a long code.");
          }
          input.removeAttribute("aria-invalid");
          const seed = unb64(text);
          try {
            const key = b64(await ed25519PublicKey(seed));
            const there = this.data.state?.sessions.find((s) => s.key === key);
            if (there?.member === me.member && there.revoked_seq === null && there.expires > new Date().toISOString()) throw new Error("That link already works in this group.");
            if (there) throw new Error("That link was used in this group before and can't come back. Make a new connector link below.");
            step("Checking the link…");
            const info = await linkInfo(text);
            if (!info) throw new Error("That link doesn't work any more (revoked or run out). Make a new connector link below.");
            const signed = await this.sign(
              () => ({ type: "delegate", body: { key, label: info.label, expires: info.expires } }),
              step,
              async (ev) => {
                const proof = await linkReuseProof(seed, key, ev.group, ev.actor, ev.ts);
                seed.fill(0);
                return proof;
              },
            );
            if (this.data.state) rememberLink(key, this.data.state, this.data.group, signed.actor);
            this.reuseEl = null;
            this.reuseDone = h(
              "div",
              { class: "card reuse-card done", attrs: { role: "status" } },
              h("p", "c-main", icon("check"), "Your link works here too"),
              h("p", "muted small", `Nothing to change in your assistant. It adds entries here as ${who}. When something is for this group, say its name.`),
            );
            this.render();
          } catch (err) {
            if (err instanceof ApiError && err.code === "not_authorised") throw new Error("That link doesn't work any more (revoked or run out). Make a new connector link below.");
            throw err;
          } finally {
            seed.fill(0);
          }
        },
        (err) => {
          if (err instanceof StaleError) setLabel(add, "Paste and sign again");
          return describeError(err);
        },
      );
    });
    const el = h(
      "div",
      "card reuse-card",
      h("p", "c-main", "Already use Chit in your assistant?"),
      h("p", "muted small", `Add that same link to this group instead of making a new one. It will add entries here as ${who}.`),
      open,
      form,
      h("p", "hint", "A new connector link below is only for another assistant."),
      status,
    );
    this.reuseEl = el;
    return el;
  }

  private renderNotes(st: State): void {
    const me = this.me();
    const key = me ? `${me.member}:${me.cred}` : "none";
    if (this.noteBuiltFor !== key) {
      this.noteBuiltFor = key;
      this.noteRefresh = null;
      replaceKids(this.noteForm);
      if (me) this.buildNoteForm();
    }
    this.noteRefresh?.(st);
    const notes = st.assumptions ?? [];
    replaceKids(
      this.notesList,
      notes.length
        ? h("div", "notes-box", notesList(notes, this.rowCtx(st, me?.member ?? null)))
        : h("div", "card empty", h("p", "muted", `No notes yet. A note is any signed text ${this.w("the group", "you both")} should see: a rule, a plan, who counts as one.`)),
    );
    replaceKids(this.notesEl, h("h2", null, "Notes", h("span", "h2-sub", "newest first")), this.notesList, this.noteForm);
  }

  private buildNoteForm(): void {
    const det = h("details", "fold card");
    const ta = h("textarea", {
      class: "input area",
      attrs: { id: "note-text", maxlength: "1000", rows: "3", placeholder: "Ben and Cy settle as one; the split between them isn't tracked." },
    });
    const checks = h("div", "checks");
    const clear = h("input", { attrs: { type: "checkbox", id: "note-clear" } });
    const clearRow = h("label", { class: "check", attrs: { for: "note-clear" } }, clear, h("span", null, "Clear all parties: everyone counts on their own"));
    const preview = h("p", "hint");
    const status = statusLine();
    const btn = button("Sign the note", "btn primary", "key");
    const count = h("p", "hint count", "0 / 1000");
    ta.addEventListener("input", () => {
      count.textContent = `${cleanCount(ta.value)} / 1000`;
    });

    const ticked = () => [...checks.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].filter((c) => c.checked).map((c) => c.value);
    const order = (st: State) => st.members.map((m) => m.id);
    const update = () => {
      const st = this.data.state;
      if (!st) return;
      const cur = st.together ?? [];
      try {
        const next = nextParties(cur, ticked(), clear.checked, order(st));
        preview.className = "hint";
        preview.textContent =
          next === undefined
            ? cur.length
              ? `Parties stay as they are: ${partiesText(st, cur)}.`
              : "No parties: everyone counts on their own."
            : next.length
              ? `After this, counted as one: ${partiesText(st, next)}.`
              : "After this, everyone counts on their own.";
      } catch (err) {
        preview.className = "hint warnline";
        preview.textContent = describeError(err);
      }
    };
    checks.addEventListener("change", update);
    clear.addEventListener("change", update);

    // re-fill the member list from the current state, unless the person is filling the form in
    this.noteRefresh = (st: State) => {
      if (det.open && checks.childElementCount) return;
      const live = st.members.filter((m) => m.removed_seq === null);
      replaceKids(
        checks,
        ...live.map((m) => {
          const id = `note-${m.id}`;
          return h("label", { class: "check", attrs: { for: id } }, h("input", { attrs: { type: "checkbox", id, value: m.id } }), h("span", null, m.name));
        }),
      );
      clearRow.hidden = !(st.together ?? []).length;
      if (clearRow.hidden) clear.checked = false;
      update();
    };

    btn.addEventListener("click", () => {
      void runBusy(btn, status, async (step) => {
        const text = fieldText(ta.value, "The note", 1000, true);
        ta.value = text; // what gets signed, so the person sees it
        const picks = ticked();
        const clearIt = clear.checked;
        nextParties(this.data.state?.together ?? [], picks, clearIt, order(this.data.state!)); // readable error before the passkey check
        await this.sign((s) => {
          const together = nextParties(s.together ?? [], picks, clearIt, order(s));
          return { type: "assumption", body: together === undefined ? { text } : { text, together } };
        }, step);
        ta.value = "";
        count.textContent = "0 / 1000";
        clear.checked = false;
        for (const c of checks.querySelectorAll<HTMLInputElement>("input[type=checkbox]")) c.checked = false;
        det.open = false;
        setLabel(btn, "Sign the note");
        if (this.data.state) this.noteRefresh?.(this.data.state);
        setStatus(status, "ok", "Signed. It's at the top of Notes.");
      }, (err) => {
        if (err instanceof StaleError) setLabel(btn, "Sign again");
        return describeError(err);
      });
    });

    append(
      det,
      h("summary", null, "Write a note"),
      h("p", "muted small", `Anything ${this.w("the group", "you both")} should see, in plain words: a rule, a plan, who counts as one. It goes on record, signed by you.`),
      h("label", { class: "field", attrs: { for: "note-text" } }, h("span", null, "The note"), ta, count),
      h("fieldset", "field fs", h("legend", null, "Count as one (optional, 2 or more)"), checks, clearRow),
      preview,
      btn,
      status,
    );
    replaceKids(this.noteForm, det);
  }

  private buildThisIsMe(st: State): void {
    const status = statusLine();
    const btn = button("This is me: use my passkey", "btn primary", "key");
    btn.addEventListener("click", () => {
      void runBusy(btn, status, async (step) => {
        const problem = passkeyProblem();
        if (problem) throw new Error(problem);
        step("Pick your Chit passkey…");
        let cred: string;
        try {
          cred = await pickPasskey();
        } catch (err) {
          throw new Error(passkeyErrorMessage(err, "looking for your passkey"));
        }
        const cur = this.data.state ?? st;
        const m = cur.members.find((x) => x.passkey?.cred === cred && x.removed_seq === null);
        if (!m) throw new Error(this.w("That passkey isn't a member of this group. Pick the one named after you and this group.", "That passkey isn't one of the two here. Pick the one with your name."));
        saveGroup(this.data.group, { view_key: this.data.viewKey, me: { member: m.id, cred } });
        this.mineBuiltFor = null;
        this.render();
      }, (err) => describeError(err));
    });
    append(
      this.mineActions,
      h("div", "card", h("p", null, "Your passkey isn't linked on this phone."), h("p", "muted", "Joined on another phone, or added this page to the home screen? Use your passkey to see your links."), btn, status),
    );
  }

  private buildNewLinkForm(): void {
    const panels = h("div", "panels");
    const input = h("input", { class: "input", attrs: { id: "link-label", type: "text", maxlength: "80", value: "Claude connector", autocomplete: "off" } });
    this.linkLabel = input;
    this.labelEdited = false;
    input.addEventListener("input", () => {
      this.labelEdited = true;
    });
    const status = statusLine();
    const btn = button("New connector link", "btn primary", "key");
    this.newLinkBtn = btn;
    btn.addEventListener("click", () => {
      void runBusy(btn, status, async (step) => {
        const label = fieldText(input.value, "The link's name", 80);
        input.value = label;
        step("Making a new key…");
        const k = await newEd25519Key();
        const signed = await this.sign((st) => {
          const ts = laterIso(new Date().toISOString(), st.head.ts);
          return { type: "delegate", body: { key: k.pub, label, expires: addDays(ts, SESSION_DAYS) } };
        }, step);
        // which link this phone made here (nothing secret), for the revoke question in other groups
        if (this.data.state) rememberLink(k.pub, this.data.state, this.data.group, signed.actor);
        // the next link gets the next default name again
        this.labelEdited = false;
        if (this.data.state && this.me()) {
          const me = this.me()!.member;
          input.value = nextLinkLabel(this.data.state.sessions.filter((s) => s.member === me).map((s) => s.label));
        }
        panels.prepend(
          secretPanel({
            title: "Your new connector link",
            link: connectorUrl(location.origin, b64(k.seed)),
            warning: this.tabUi ? CONNECTOR_WARNING.map((w) => w.replace("Group › My links", "Settings › My links")) : CONNECTOR_WARNING,
            steps: connectorSteps(),
          }),
        );
        setLabel(btn, "New connector link");
        panels.scrollIntoView({ behavior: motion(), block: "start" });
      }, (err) => {
        if (err instanceof StaleError) setLabel(btn, "Sign again");
        return describeError(err);
      });
    });
    append(
      this.mineActions,
      panels,
      h("div", "form", h("label", { class: "field", attrs: { for: "link-label" } }, h("span", null, "Name for a new link"), input), btn, h("p", "hint", `It works for ${SESSION_DAYS} days. Your phone asks for your passkey once.`), status),
    );
  }

  /** A tab's own parts: Settings' cards (send the link, Claude, close), and what the home list shows of it. */
  private renderTabParts(st: State): void {
    if (!this.tabUi) {
      // with tabs about, the home list shows each group's standing too (as last drawn here)
      if (this.tabsOn && loadGroup(this.data.group)) {
        const s = this.standing(st, this.moneyView(st), this.me()?.member ?? null);
        saveGroup(this.data.group, { view_key: this.data.viewKey, summary: { text: s.amount ? `${s.label} ${money(s.amount.a, s.amount.cur)}` : s.label, seq: st.head.seq } });
      }
      return;
    }
    const cards = this.tabUi.settings(st);
    replaceKids(this.tabSetEl, ...cards.top);
    replaceKids(this.tabEndEl, ...cards.end);
    const me = this.me()?.member ?? null;
    const o = otherOf(st, me);
    const kept = loadGroup(this.data.group);
    if (o && kept) {
      const text = me ? homeSummary(st, me, o.name, fmtDay) : "";
      saveGroup(this.data.group, { view_key: this.data.viewKey, tab: tabMemo(st, o.name), summary: { text, seq: st.head.seq } });
    }
  }

  private renderAdmin(st: State): void {
    if (this.tabUi) {
      replaceKids(this.adminEl);
      return;
    }
    const me = this.me();
    const meMember = me ? st.members.find((m) => m.id === me.member) : undefined;
    if (!meMember?.admin) {
      replaceKids(this.adminEl);
      this.adminBuilt = false;
      return;
    }
    if (this.adminBuilt) return;
    this.adminBuilt = true;
    const panels = h("div", "panels");
    const input = h("input", { class: "input", attrs: { id: "invite-name", type: "text", maxlength: "80", placeholder: "Ben", autocomplete: "off" } });
    const status = statusLine();
    const btn = button("Invite", "btn primary");
    btn.addEventListener("click", () => {
      void runBusy(btn, status, async (step) => {
        const name = nameText(input.value, "Their name");
        input.value = name;
        const cur = this.data.state!;
        // the core's own comparison: ASCII letters case-insensitive, nothing else folded
        const taken = cur.members.find((m) => m.removed_seq === null && nameKey(m.name) === nameKey(name));
        if (taken) {
          throw new Error(
            taken.joined_seq === null
              ? `${taken.name} is already invited. Lost the link? Tap “New join link” next to ${taken.name} under Members.`
              : `${taken.name} is already in the group. Use another name.`,
          );
        }
        step("Making an invite key…");
        const k = await newEd25519Key();
        let member = "";
        await this.sign((s) => {
          member = `m${s.members.length + 1}`;
          return { type: "invite", body: { member, name, invite_key: k.pub } };
        }, step);
        this.showJoinLink(panels, cur.name, member, name, k.seed);
        input.value = "";
        setLabel(btn, "Invite");
      }, (err) => {
        if (err instanceof StaleError) setLabel(btn, "Sign again");
        return describeError(err);
      });
    });
    replaceKids(
      this.adminEl,
      h("h3", null, "Invite someone"),
      panels,
      h(
        "div",
        "card form",
        h("label", { class: "field", attrs: { for: "invite-name" } }, h("span", null, "Their name"), input),
        btn,
        h("p", "hint", "You get a join link to send them. Your phone asks for your passkey once. Only your passkey can invite: Claude can't."),
        status,
      ),
    );
  }

  /** The verified events in memory as a JSON file; rebuilt only when the record changed. */
  private record(st: State): { url: string; json: string; file: string; size: number } {
    const key = `${this.data.events.length}:${this.data.hashes[this.data.hashes.length - 1] ?? ""}`;
    if (this.rec && this.rec.key === key) return this.rec;
    const json = JSON.stringify({ group: this.data.group, name: st.name, exported_at: new Date().toISOString(), events: this.data.events }, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    if (this.rec) URL.revokeObjectURL(this.rec.url);
    const day = new Date().toISOString().slice(0, 10);
    this.rec = { key, url: URL.createObjectURL(blob), json, file: `chit-${fileSlug(st.name)}-${day}.json`, size: blob.size };
    return this.rec;
  }

  private downloadLink(st: State, label: string, cls = "btn"): HTMLElement {
    const r = this.record(st);
    return h("a", { class: cls, attrs: { href: r.url, download: r.file } }, icon("down"), h("span", null, label));
  }

  private renderRecord(st: State): void {
    const r = this.record(st);
    // the two check codes live under the badge at the top: one tap opens them from here too
    const show = this.data.ok
      ? h(
          "button",
          {
            class: "linkish codes-link",
            attrs: { type: "button" },
            onclick: () => {
              this.codesOpen = true;
              this.renderTop();
              this.top.querySelector<HTMLElement>(".badge summary")?.focus({ preventScroll: true });
              this.top.scrollIntoView({ behavior: motion(), block: "start" });
            },
          },
          "Show the check codes",
        )
      : null;
    replaceKids(
      this.recordEl,
      h("h3", null, "The full record"),
      h(
        "div",
        "card",
        h("p", null, `All ${plural(this.data.events.length, "signed record", "signed records")} as JSON. Anyone can re-check it.`),
        h("div", "row gap", this.downloadLink(st, `Download (${fmtBytes(r.size)})`), copyButton(() => this.record(st).json, "Copy JSON", "btn")),
        show ? h("p", "codes-how", "Compare the check codes out loud, or with what your assistant says at the end of each answer. ", show) : null,
      ),
    );
  }

  private renderFoot(): void {
    const n = this.data.copyCount;
    replaceKids(
      this.footEl,
      h("p", null, "Chit · every entry is signed · nothing is edited or deleted, fixes are new entries"),
      n ? h("p", null, `This phone holds a full copy · ${plural(n, "signed record", "signed records")}`) : null,
    );
  }
}
