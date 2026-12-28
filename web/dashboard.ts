// /g/<group>#<view key>: the verified dashboard.
import { rateText } from "../src/core/show.ts";
import type { CryptoWay, Currency, Day, Entry, EventBodyOf, Member, MemberId, Net, OpenRequest, PayVia, PayWay, Share, SignedEvent, State, Transfer, UnsignedEvent } from "../src/core/types.ts";
import { applyEvent, groupFingerprint, ledgerFingerprint, membershipLog } from "../src/core/chain.ts";
import { b64, canonical, nameKey, unb64 } from "../src/core/codec.ts";
import { ed25519PublicKey } from "../src/core/crypto.ts";
import { allConverted, autoFx, autoTarget, isAutoRate, marketDays, marketRate, notConverted, nothingConverts, viewIn, type DayTables, type MarketTable, type ViewIn } from "../src/core/convert.ts";
import { dayRange } from "../src/core/show.ts";
import { balances, cashLots, mainCurrencyOf, mergeNet, simplify } from "../src/core/ledger.ts";
import { apportion, convertMinor, parseAmount } from "../src/core/money.ts";
import {
  CHANGED_WARN_DAYS,
  CHANGE_STRIP_DAYS,
  MAX_WAYS,
  PAY_PAIRS,
  checkWays,
  ibanCompact,
  ibanGrouped,
  pairOf,
  payNote,
  revolutHandle,
  txFromInput,
  viaOf,
  wayLabel,
  wayProblem,
  wayValue,
} from "../src/core/payto.ts";
import { KINDS } from "../src/core/kinds.ts";
import { CURRENCIES, isCurrency } from "../src/core/currencies.ts";
import { owedNow, requestBetween, requestsTo, sameSide, sideKey, sideOf, waysOf, type Owed } from "../src/core/requests.ts";
import { ApiError, StaleError, TicksMovedError, UnlinkedError, getConfig, getOnchain, getRates, getRatesWithin, linkInfo, postEvent, tickChallenge, tickGet, tickLink, tickPut, type LinkedDevice, type OnchainCheck, type Undone } from "./api.ts";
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
import { GroupData, asksFor, describeError, entryWords, twinOf } from "./groupdata.ts";
import { addDays, cleanInput, connectorUrl, fileSlug, fmtBytes, fmtDate, fmtDay, fmtTime, joinUrl, justNow, laterIso, nextLinkLabel, nextParties, plural, revokeQuestion, seedFromConnectorLink, short } from "./links.ts";
import { linkReuseProof, newEd25519Key, passkeyErrorMessage, passkeyProblem, pickPasskey, provePasskey, rememberLink, signWithPasskey } from "./passkey.ts";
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
  sideAt,
  tiles,
  transferList,
  verifiedBadge,
  type Mark,
  type MoneyCard,
  type RowCtx,
} from "./render.ts";
import { dropOthersTicks, dropTicks, dropUndos, forgetLink, forgetMe, forgetTickLink, groupKey, keepDay, keptDay, knownElsewhere, listAll, loadGroup, loadLinks, loadUndos, myCurrency, rememberMyCurrency, saveGroup, saveUndo } from "./store.ts";
import { WELCOME_GONE, reuseSlot } from "./welcome.ts";
import { notifyCard } from "./notify.ts";
import { TabPanel, type TabHost } from "./tab.ts";
import { standLabel, viewCurrencies } from "./stats.ts";
import { SPLIT4, choiceOf, homeSummary, otherOf, split4, split4Label, standingText, tabMemo, type Split4 } from "./tab-view.ts";
import { SPLIT_MODES, amountText, readAs, shareWeight, splitByAmounts, splitByShares, stepShares, typedAmount, type SplitMode, type SplitRow } from "./split.ts";
import { EntryEditor, FieldProblem, lockedMoney, peekAmount, readAmount, showProblem, textOf, type FixOf } from "./entry-edit.ts";
import { dayField, type DayField } from "./day-field.ts";
import { endProblem, evenParts, fixedExpense, goneText, isEven, locksOf, owedAfter, ratesAfter, unchanged, type AutoRate, type MoneyFix } from "./fix.ts";
import { afterPaying, afterText, apartText, openElsewhere, paidApart } from "./pay-part.ts";
import { TICK_KEY, TICK_SYNC_KEY, adoptTicks, compact, mergeSynced, parseTicks, reconcile, seenLine, startTicks, tickAll, tickedInGroup, tickDelta, tickTargets, ticker, ticksText, undoTicks, unionTicks, withTicks, type TickRow, type Ticks } from "./ticks.ts";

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

/** "0x4b1e…a07d": an address cut for a quiet line (the sheet shows it whole). */
function shortAddr(s: string): string {
  return s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

/** "Base", "Ethereum": a network's name as people say it. */
function netName(network: string): string {
  return network.charAt(0).toUpperCase() + network.slice(1);
}

/** What the fold says about a way, as the page says it: "IBAN: the check digits don't match". */
function wayText(problem: string): string {
  return problem.replace(/^iban\b/, "IBAN").replace(/^bic\b/, "BIC").replace(/^revolut\b/, "Revolut").replace(/^name\b/, "Name");
}

/** The kinds the add form offers, in the picker's order: Revolut, IBAN, then every crypto pair (core/payto.ts). */
const WAY_KINDS: ReadonlyArray<{ id: string; label: string }> = [{ id: "revolut", label: "Revolut" }, { id: "iban", label: "IBAN" }, ...PAY_PAIRS.map((p) => ({ id: p.id, label: p.label }))];

/** per group: the `pay_to` seq whose change strip this phone has dismissed, per member ({"m1": 14}) */
const PAY_SEEN_KEY = "chit:payto-seen:";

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

/** Ticked rows fade to grey where they are, all together (ms; app.css --settle-ms). */
const SETTLE_MS = 260;
/** how long "Ticked off 5 · Undo" stays (longer while a finger or the focus is on it) */
const TOAST_MS = 6000;
/** this phone has ticked something off once (any group): the first-use line under History's title is gone for good */
const TICKED_ONCE_KEY = "chit:ticked-once";
/** tick sync: a tick goes up at once (ticks made while one is on its way go together, after it): a page closed right
 * after a tap may take an unsent one with it until the next visit. An open page looks for other devices' ticks this often, until
 * this long after the person last touched it */
const TICK_PUSH_MS = 0;
const TICK_PULL_MS = 15_000;
const TICK_WATCH_MS = 10 * 60_000;
/** how long a row's highlight takes to fade (app.css `flash`) */
const FLASH_MS = 1600;
/** what this device and the server last agreed on (web/dashboard.ts `synced`) */
interface TickBase {
  rev: number;
  base: Ticks | null;
  off: Undone[];
}
/** the Undos as kept in the browser's storage */
function asUndone(v: unknown): Undone[] {
  const ok = (u: unknown): u is Undone => {
    const x = u as Partial<Undone> | null;
    return !!x && typeof x.id === "string" && Array.isArray(x.rows) && x.rows.every((s) => Number.isSafeInteger(s));
  };
  return Array.isArray(v) ? v.filter(ok) : [];
}
const NO_TICKS: Ticks = { upTo: 0, holes: [], extra: [], head: 0 };
/** History's look on this device: "colour" = everything in full colour (a recap), else seen rows in grey */
const HISTORY_VIEW_KEY = "chit:history-view";


/** The add form, built once per signed-in person; `refresh` brings its lists up to date without touching what is typed. */
interface AddForm {
  det: HTMLDetailsElement;
  /** what the card opens to (a fix puts it into the entry's card instead) */
  body: HTMLElement;
  desc: HTMLInputElement;
  save: HTMLButtonElement;
  refresh: (st: State) => void;
}

class PasskeyCancelled extends Error {}
/** The way picked on the pay sheet is no longer on the payee's list (a newer record came in): back to the sheet. */
class WaysChanged extends Error {}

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

/** A reminder sooner than this after the last ask is a double send: they were told just then (as chit_request_payment). */
const REMIND_AFTER_MS = 10 * 60_000;

/** "Ask to pay" open on one Settle up row (its pair: from side > to side): the buttons and status survive re-renders.
 * `from`: the member the request names (on a party's row, one of them: the party is asked as one). */
interface AskConfirm {
  pair: string;
  from: MemberId;
  /** the side asked when the confirm opened ("m2+m3"), and the request open then: both checked again when signing */
  side: string;
  openSeq: number | null;
  save: HTMLButtonElement;
  withdraw: HTMLButtonElement;
  close: HTMLButtonElement;
  status: HTMLParagraphElement;
  busy: boolean;
}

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
  /** opened with "Pay" (PAY_TO_WRITES): the payee's ways as chips, then the picked one's details to copy; `marking`
   * once its Mark paid was tapped: the confirm then carries the way (a prefilled note, the transaction for crypto,
   * and `via`, the way as it was shown) */
  sheet?: { picked: PayPick | null; marking: boolean; note: HTMLInputElement; tx: HTMLInputElement };
  /** how much was paid (the row's whole amount until the person types another: `typed`), and on which day */
  amt: HTMLInputElement;
  typed: boolean;
  day: DayField;
  /** the confirm's lines as last drawn, said again as the amount or the day change */
  sync?: () => void;
}

/** One way of a payee (or of one person in a payee party) on the pay sheet. */
interface PayPick {
  key: string;
  member: MemberId;
  way: PayWay;
}

/** The Group tab's "Ways to pay me": the list as it will be signed, and the add form's controls (made once, so what
 * is typed survives a redraw). */
interface PayToForm {
  /** the saved list with this visit's adds and removes; `dirty` until saved or undone */
  draft: PayWay[];
  dirty: boolean;
  adding: boolean;
  /** "revolut", "iban" or a pair's id ("usdc-base") */
  kind: string;
  handle: HTMLInputElement;
  iban: HTMLInputElement;
  name: HTMLInputElement;
  bic: HTMLInputElement;
  address: HTMLInputElement;
  add: HTMLButtonElement;
  save: HTMLButtonElement;
  addStatus: HTMLElement;
  status: HTMLElement;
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
/** "Revolut, IBAN or USDC on Base" */
function orList(xs: string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`;
}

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
  /** Fix and Delete on an opened History card (web/entry-edit.ts): what is open there and typed survives a redraw */
  private readonly editor = new EntryEditor({
    state: () => this.data.state,
    me: () => {
      const st = this.data.state;
      // a browser that can't sign gets no Fix or Delete it could never finish
      return st && !st.closed && this.data.ok && !passkeyProblem() ? (this.me()?.member ?? null) : null;
    },
    self: () => this.me()?.member ?? null,
    sign: (make, step) => this.signFresh(make, step),
    expenseForm: (me, fix) => {
      const f = this.buildAdd(me, fix);
      return { el: f.body, first: f.desc, save: f.save, refresh: f.refresh };
    },
    ratesFor: (e, currency, day, step) => this.fixRates(e, currency, day, step),
    rateLine: (st, e, currency, amount, day, again) => this.fixRateLine(st, e, currency, amount, day, again),
    noRate: NO_RATE_NOW,
    dayWord,
    open: this.open,
    redraw: (seq) => {
      const st = this.data.state;
      if (st) this.still(seq, () => this.renderHistory(st));
    },
    jump: (seq) => this.jump(seq),
    say: (text) => this.say(text),
  });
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
    this.roomGone(); // still()'s room under History, once nothing needs it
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
  /** the last row of Members, for the admin: "Invite someone", a name and a button once opened */
  private readonly adminEl = h("div", "invite-slot");
  /** the list alone is drawn again on new records: the invite row under it keeps its typed name and the cursor */
  private readonly memberList = h("div", null);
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
  private readonly toastSub = h("p", "tt-sub", "Only you see your ticks");
  private readonly toastUndo = button("Undo", "btn tt-undo");
  private readonly toast = h(
    "div",
    { class: "tick-toast", attrs: { hidden: "" } },
    h("div", "tt-text", this.toastText, this.toastSub),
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
    this.askConfig();
  }

  /** the server answered what it allows; opened offline, it is asked again once the connection is back */
  private configReached = false;
  private askConfig(): void {
    void getConfig().then((c) => {
      if (this.configReached) return;
      this.configReached = c.reached;
      // CHAIN_LOOKUP: what the server found on chain for crypto payments, asked once now (then while worth it)
      if (c.chain_lookup && !this.chainOn) {
        this.chainOn = true;
        void this.loadChecks();
      }
      if (c.link_reuse === this.linkReuseOn && c.main_currency === this.mainCurOn && c.archive === this.archiveOn && c.request === this.requestOn && c.pay_to === this.payToOn && c.auto_rate === this.autoRateOn && c.market === this.marketOn && c.tabs === this.tabsOn && c.tick_sync === this.tickSyncOn) return;
      this.tabsOn = c.tabs;
      this.archiveOn = c.archive;
      this.requestOn = c.request;
      this.tickSyncOn = c.tick_sync;
      this.payToOn = c.pay_to;
      this.linkReuseOn = c.link_reuse;
      this.mainCurOn = c.main_currency;
      this.autoRateOn = c.auto_rate;
      this.marketOn = c.market;
      if (this.data.state) this.render();
    });
  }

  /** The server records the day's market rate on a new entry with none (AUTO_RATE): the page does the same. */
  private autoRateOn = false;
  /** The server looks crypto payments up on chain (CHAIN_LOOKUP): what it found, by payment seq. */
  private chainOn = false;
  private checks = new Map<number, OnchainCheck>();
  private checksJson = "";
  private chainTimer: ReturnType<typeof setTimeout> | null = null;
  private chainBusy = false;
  /** The server takes archiving (ARCHIVE_WRITES): the suggestion, Archive and Reopen. Until it answers: off. */
  private archiveOn = false;
  /** History and Balances: "All settled up · Archive" when the group looks over, or the line that says it is archived */
  private readonly archEl = h("section", "arch-slot");
  /** the Group tab's Archive card: archive this group (with a confirm), or reopen it */
  private readonly archRowEl = h("section", "sec sub arch-sec");
  private archConfirm = false;
  private readonly archStatus = statusLine();
  private readonly archRowStatus = statusLine();
  /** The server takes ways to be paid and how a payment was made (PAY_TO_WRITES): the Group tab's "Ways to pay me" and
   * Settle up's Pay. Until it answers: off. What is recorded already is read either way. */
  private payToOn = false;
  /** the Group tab's "Ways to pay me" card */
  private readonly payToEl = h("section", "sec sub pt-sec");
  private ptForm: PayToForm | null = null;
  /** History and Balances: "Ana changed their payment details on 22 Dec ...", for a week, until Got it */
  private readonly payStripEl = h("section", "pt-slot");
  /** The server has market rates at all (MARKET_RATES not off). Until /api/config answers: not asked for. */
  private marketOn = false;
  /** The server takes payment requests (REQUEST_WRITES): Settle up's "Ask to pay". Until it answers: off. A request
   * made already is shown to the side it asks either way. */
  private requestOn = false;
  /** History and Balances: "Ana asks you to pay 20.00 USD", one card per open request to the person signed in here */
  private readonly reqEl = h("section", "rq-slot");
  /** the "Ask to pay" confirm open on a Settle up row (one at a time) */
  private ask: AskConfirm | null = null;
  /** a request's card opened to its ways (when Settle up has no single row for its figure), and the way picked */
  private rqPay: { seq: number; pick: PayPick | null } | null = null;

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
      if (changed && this.data.state) {
        this.renderMoney(this.data.state);
        this.renderRequests(this.data.state); // a request's figure is in the main currency too
      }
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

  /** A fix on the page: whether its day's market rate is looked up (as for a new entry: web/fix.ts ratesAfter), the
   * table asked fresh before the passkey, as the add form does. */
  private async fixRates(e: Entry, currency: Currency, day: Day, step: (t: string) => void): Promise<{ tried: boolean; auto: (st: State) => AutoRate }> {
    const st0 = this.data.state;
    const r = ratesAfter(e.body, currency, day);
    const tried = !!st0 && this.autoRateOn && r.fresh && !r.kept.length && !!autoTarget(st0, { currency });
    let table: MarketTable | null = null;
    if (tried) {
      step("Getting that day's market rate…");
      table = await this.tableFor(day);
    }
    return { tried, auto: (st) => (c, amount, d) => this.autoFor(st, c, amount, d, table)?.fx };
  }

  /** What a fixed entry comes to in the main currency before signing: at the rate it keeps, or the one looked up. */
  private fixRateLine(st: State, e: Entry, currency: Currency, amount: number | null, day: Day, again: () => void): string {
    const r = ratesAfter(e.body, currency, day);
    if (r.fresh && !r.kept.length) {
      const line = this.autoLine(st, currency, amount, day, again);
      // the old rate was of the old day (or currency): it goes, and the person sees that before signing
      if (line || !e.body.fx?.length || !autoTarget(st, { currency })) return line;
      return `No market rate known here for ${fmtDay(day)}: it saves without a rate and shows at that day's rate.`;
    }
    const f = r.kept[0];
    if (!f || amount === null || f.charged !== undefined || f.lots?.length) return "";
    try {
      const v = convertMinor(amount, currency, f.to, f.rate);
      return `≈ ${money(v, f.to)} at ${isAutoRate(f) ? `the market rate of ${fmtDay(day)}, as before` : `the rate given with it (${f.source}), kept`}`;
    } catch {
      return "";
    }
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
    if (welcome) {
      this.welcomeEl.appendChild(welcome);
      this.fillWelcome(welcome);
      // it opens at the top of the page: no round + over it from the first paint (wireFab takes it from there)
      this.root.classList.add("welcome-in-view");
      welcome.addEventListener(WELCOME_GONE, () => this.root.classList.remove("welcome-in-view"));
    }
    if (tabWelcome && this.tabUi) this.welcomeEl.appendChild(tabWelcome(this.tabHost()));
    // phone: one column in this order; wide screens: money on the left, history on the right (CSS grid areas)
    if (this.tabUi) replaceKids(this.groupEl, h("h2", null, "Settings"), h("div", "group-grid", this.tabSetEl, this.membersEl, this.mainCurEl, this.mineEl, this.payToEl, this.recordEl, this.tabEndEl));
    else replaceKids(this.groupEl, h("h2", null, "Group"), h("div", "group-grid", this.mainCurEl, this.membersEl, this.mineEl, this.payToEl, this.recordEl, this.archRowEl));
    // phone notifications (web/notify.ts): shown only when the server has them; opens a tapped notification's entry
    const toEntry = (seq: number) => void this.refresh().then(() => this.jump(seq));
    this.mineEl.before(notifyCard({ group: this.data.group, viewKey: this.data.viewKey, state: () => this.data.state, place: "group", onMe: () => ((this.mineBuiltFor = null), this.render()), jump: toEntry, toGroup: () => this.setTab("group") }));
    const ask = notifyCard({ group: this.data.group, viewKey: this.data.viewKey, state: () => this.data.state, place: "ask", onMe: () => ((this.mineBuiltFor = null), this.render()), toGroup: () => this.setTab("group") });
    for (const el of [this.settleEl, this.balancesEl, this.cashEl]) el.dataset.panel = "money";
    for (const el of [this.addEl, this.historyEl, this.notesEl]) el.dataset.panel = "history"; // adding belongs to the list, not to who owes whom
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
      ask,
      this.archEl,
      this.payStripEl,
      this.reqEl,
      h("div", "dash-grid", this.settleEl, this.balancesEl, this.cashEl, h("div", "history-col", this.addEl, this.historyEl), this.notesEl),
      this.groupEl,
      this.footEl,
      this.roomEl,
      this.fab,
      this.toast,
      this.tickLive,
    );
    this.fab.hidden = !this.addForm;
    this.root.addEventListener("chit:add", () => this.openAdd()); // the welcome's "Add an expense by hand" (welcome.ts OPEN_ADD)
    this.data.onCopy = () => this.renderFoot();
    if (this.data.state) this.loadSeen(this.data.state);
    this.render();
    if (this.fabWired) return; // "Try again" after a failed load: the listeners are there already
    this.fabWired = true;
    const onFocus = () => {
      this.autoPull();
      void this.pullTicks();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.autoPull();
        void this.pullTicks(true);
        void this.loadChecks();
      } else {
        this.leaveSeen();
        this.flushTicks();
      }
      this.histTick();
    });
    window.addEventListener("pagehide", () => {
      this.leaveSeen();
      this.flushTicks();
    });
    this.watchTicks();
    // ticks made in another tab of this browser: take them over
    window.addEventListener("storage", (e) => {
      const st = this.data.state;
      if (e.key === groupKey(this.data.group)) {
        // another tab noted that the person ticked in this group, that their ticks came down from the server (the same
        // ticks as here, maybe: then the tick key doesn't change), or that they are no longer known here: grey and the
        // Ticks switch follow
        const shown = !this.historyEl.classList.contains("untouched");
        this.touchedMem = false;
        if (st && this.touchedHere() !== shown) this.still("view", () => this.renderHistory(st));
        return;
      }
      if (e.key !== this.tickKey()) return;
      if (e.newValue === null) {
        // another tab's "Not you? Unlink", or someone else signed in there: the person's ticks went with them, here too
        this.ticks = null;
        this.synced = null;
        this.tickUndo = null;
        this.forgetTouched();
        if (st) this.still("view", () => this.render());
        return;
      }
      const t = parseTicks(e.newValue);
      if (!t || !st) return;
      this.ticks = this.ticks ? adoptTicks(t, this.ticks, this.tickRows(st).map((r) => r.seq)) : t;
      // the seen line may come, go or move under the person's eyes: the row they read stays where it is
      this.still("view", () => this.renderHistory(st));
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
    // and none over the welcome: it has its own quiet "Add an expense by hand"
    if (typeof IntersectionObserver === "function") {
      const io = new IntersectionObserver((list) => {
        for (const e of list) this.root.classList.toggle(e.target === this.addEl ? "add-in-view" : "welcome-in-view", e.isIntersecting);
      });
      io.observe(this.addEl);
      const w = this.welcomeEl.querySelector(":scope > .welcome:not(.tab-steps)");
      if (w) io.observe(w);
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
    if (this.busy || justNow(this.data.lastPull, 5000)) return;
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    const changed = await this.data.pull();
    // what came in from elsewhere (a new row, the seen line with it) never moves the row the person is reading
    if (changed) this.still("view", () => this.render());
    else this.renderTop();
  }

  /** Build, sign (one passkey check), check locally, post. Returns the accepted event. `proofFor`: with a delegate that
   * adds the person's pasted connector link, its proof for exactly that delegate (made before the passkey tap). */
  /** A fix or a delete: checked on the record as it is right now, so what changed meanwhile is said before any passkey. */
  private async signFresh(make: (st: State) => EventBodyOf, step: (t: string) => void): Promise<SignedEvent> {
    step("Getting the latest entries…");
    if (await this.data.pullNow()) this.render();
    // nothing is signed on an older copy: a pull that failed stops here, before any passkey
    if (this.data.pullError) throw new Error(this.data.pullError);
    return this.sign(make, step);
  }

  private async sign(make: (st: State) => EventBodyOf, step: (t: string) => void, proofFor?: (ev: UnsignedEvent) => Promise<string>): Promise<SignedEvent> {
    const me = this.me();
    if (!me) throw new Error("Your passkey isn't linked on this phone. Use “This is me” first.");
    const problem = passkeyProblem();
    if (problem) throw new Error(problem);
    this.busy++;
    try {
      const was = await this.savedAlready(make, step);
      if (was) return was;
      if (!justNow(this.data.lastPull, 15_000)) {
        step("Getting the latest entries…");
        if (await this.data.pull()) this.render();
        if (this.data.pullError) throw new Error(this.data.pullError);
      }
      if (!this.data.ok) throw new Error("The record didn't check out on this phone, so signing is off until that is fixed.");
      const st = this.data.state!;
      // the record takes nothing after a close: said before the passkey, not after it
      if (st.closed) throw new Error("This tab is closed, so nothing more can be added. Nothing was signed.");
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
      let device: LinkedDevice | null = null;
      try {
        // this very passkey check links the device too, if it isn't yet (TICK_SYNC): no second Face ID for the ticks
        const got = await this.data.send(signed, st, next, () => postEvent(this.data.group, this.data.viewKey, signed, { ...(linkProof === undefined ? {} : { linkProof }), link: !this.tickToken() || !this.tokenWorks }));
        device = got?.device ?? null;
      } catch (err) {
        if (this.data.state !== st) this.render(); // what came in meanwhile
        throw err;
      }
      // this phone changed who is in the group itself (invite, cancel): no "who is in changed" strip for that,
      // unless an earlier change was still unseen
      if ((signed.type === "invite" || signed.type === "remove_member") && this.gfp?.head === st.head.hash) {
        const seen = loadGroup(this.data.group)?.group_fp;
        if (!seen || seen.fp === this.gfp.fp) this.gfpAck = true;
      }
      if (device && this.me()?.cred === me.cred) this.takeLink(device, me.cred, false);
      this.render();
      return signed;
    } finally {
      this.busy--;
    }
  }

  /** Before anything more is signed: an entry of this page whose answer was lost is looked for in the record. Found, and
   * the same is asked for again: it was saved, and it is returned. Found, and this is something else: that is said
   * first, once, so nobody adds it a second time in other words. */
  private async savedAlready(make: (st: State) => EventBodyOf, step: (t: string) => void): Promise<SignedEvent | null> {
    this.foundSaved = false;
    if (!this.data.unsure.length) return null;
    this.comparing = true;
    const same = this.data.unsure.filter((u) => asksFor(u, make)); // before the look: the form may change with it
    this.comparing = false;
    step("Looking for your last entry…");
    if (await this.data.pull()) this.render();
    if (this.data.pullError) throw new Error(`Your last entry may be saved already, and the record can't be looked at now. ${this.data.pullError}`);
    const was = this.data.landed();
    if (!was) return null;
    // a seal covers what came before it: with newer entries in since, it isn't the one asked for now
    const other = !same.includes(was) || (was.event.type === "confirm" && was.event.seq !== this.data.state?.head.seq);
    if (other) throw new Error(`Your last entry was saved after all: ${entryWords(was.event)}. This one isn't yet: tap again.`);
    this.foundSaved = true;
    return was.event;
  }
  /** what sign() returned last was in the record already, from a try whose answer was lost */
  private foundSaved = false;
  /** a form's entry is only being made to compare it (savedAlready), not to be signed: nothing is asked or told */
  private comparing = false;

  // ---------------------------------------------------------------- render

  private render(): void {
    this.borrowLink();
    if (!this.tickPulled && this.data.state && this.tickToken()) {
      this.tickPulled = true;
      void this.pullTicks(true);
    }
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
    this.renderArchive(st);
    this.renderPayTo(st);
    this.renderPayStrip(st);
    this.renderRequests(st);
    this.renderRecord(st);
    this.renderFoot();
    this.renderTabs(st);
    this.histTick(); // new rows while History is on screen: looked at too, after the same pause
    if (this.chainWanted(st)) this.chainSoon(2000); // a crypto payment just recorded: its lookup has started
  }

  // ---------------------------------------------------------------- found on chain (CHAIN_LOOKUP)

  /** A crypto payment under 2 h old whose lookup may still change (none yet, looking, pending, seen). */
  private chainWanted(st: State): boolean {
    if (!this.chainOn) return false;
    const now = Date.now();
    return st.entries.some((e) => {
      if (e.kind !== "payment" || e.voided || e.body.via?.kind !== "crypto" || now - Date.parse(e.ts) > 2 * 3_600_000) return false;
      const c = this.checks.get(e.seq);
      return !c || c.state === "looking" || c.state === "pending" || c.state === "seen";
    });
  }

  private chainSoon(ms: number): void {
    if (!this.chainOn || this.chainTimer) return;
    this.chainTimer = setTimeout(() => {
      this.chainTimer = null;
      void this.loadChecks();
    }, ms);
  }

  /** Asks what the server found (every 15 s while worth it, only while the page is on screen). */
  private async loadChecks(): Promise<void> {
    if (!this.chainOn || this.chainBusy || document.visibilityState !== "visible") return;
    this.chainBusy = true;
    try {
      const list = await getOnchain(this.data.group, this.data.viewKey);
      const json = list ? JSON.stringify(list) : this.checksJson;
      if (list && json !== this.checksJson) {
        this.checksJson = json;
        this.checks = new Map(list.map((c) => [c.seq, c]));
        if (this.data.state) this.renderHistory(this.data.state);
      }
    } finally {
      this.chainBusy = false;
    }
    if (this.data.state && this.chainWanted(this.data.state)) this.chainSoon(15_000);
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
        const by = this.me()?.cred;
        const ev = await this.sign(() => ({ type: "confirm", body: {} }), step);
        const st = this.data.state;
        // (someone else may have signed in on this browser while it was saved: their ticks are theirs)
        if (st && this.ticks && this.me()?.cred === by) {
          this.syncTicks(st);
          this.ticks = tickAll(this.ticks, st.head.seq);
          this.saveTicks(this.ticks);
          this.noteTicked(this.tickRows(st).map((r) => r.seq));
          this.tickedOnce();
          this.ownTicks();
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
      const label = standLabel(st, me, k, top.a, top.c.transfers);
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

  /** "Add an expense" by hand: a short form, signed with this person's passkey like a note. Split evenly between the
   * people picked, by shares or by exact amounts (web/split.ts); a receipt with items goes through the assistant. Built once per signed-in person; later renders
   * only refresh its lists in place, so a refresh never wipes what is being typed. */
  private readonly addEl = h("section", "sec add-sec");
  private addFor: MemberId | null | undefined = undefined;
  /** what the add slot shows: a member's form (their id), "This is me" ("?"), or nothing ("") */
  private addKey: string | undefined = undefined;

  /** History on a device that doesn't know the person: adding (and their ticks) starts with one passkey check. */
  private meCard(): HTMLElement {
    const status = statusLine();
    const btn = button("This is me: use my passkey", "btn primary", "key");
    btn.addEventListener("click", () => {
      void runBusy(btn, status, (step) => this.thisIsMe(step), (err) => describeError(err));
    });
    return h(
      "div",
      "card me-card",
      h("p", "me-t", "Add expenses here too"),
      h("p", "muted", this.tickSyncOn ? "This device doesn't know you yet. One Face ID with your Chit passkey, and what you ticked off on your other devices comes along." : "This device doesn't know you yet. One Face ID with your Chit passkey."),
      btn,
      status,
    );
  }
  private addForm: AddForm | null = null;
  /** phones: the round "+" on History, once its add card is scrolled away */
  private readonly fab = h(
    "button",
    { class: "fab", attrs: { type: "button", "aria-label": "Add an expense", title: "Add an expense", hidden: "" }, onclick: () => this.openAdd() },
    icon("plus"),
  );

  private renderAdd(st: State): void {
    // a closed tab takes nothing more: no form. A device that doesn't know the person yet: "This is me" in its place
    const me = st.closed ? null : (this.me()?.member ?? null);
    const key = me ?? (st.closed || !st.members.some((m) => m.passkey && m.removed_seq === null) ? "" : this.tickSyncOn ? "?sync" : "?");
    if (key !== this.addKey) {
      this.addKey = key;
      this.addFor = me;
      this.addForm = me ? this.buildAdd(me) : null;
      replaceKids(this.addEl, this.addForm?.det ?? (key.startsWith("?") ? this.meCard() : null));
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
    return this.mainCur(st) || (this.currencies(st)[0] ?? myCurrency());
  }

  /** Open the add form at the top of History (from another tab, History opens; wide screens show it beside Balances
   * already), bring it into view, the cursor in "What was it?". */
  private openAdd(): void {
    const f = this.addForm;
    if (!f) return;
    if (this.tab === "group" || (this.tab === "money" && !this.wide?.matches)) this.setTab("history");
    f.det.open = true;
    f.desc.focus({ preventScroll: true });
    this.addEl.scrollIntoView({ behavior: motion(), block: "start" });
  }

  /** The add form. `fix`: opened on an entry instead, to save a correction of it (web/entry-edit.ts): its values filled
   * in, ids of its own ("fix-…"), and what it can't represent kept as it is and said (web/fix.ts). */
  private buildAdd(me: MemberId, fix?: FixOf): AddForm {
    const today = () => localDay(new Date());
    const at = fix ? "fix" : "add";
    const old = fix?.entry.body;
    const locks = fix ? locksOf(fix.entry) : null;
    // the record takes 200 characters; an assistant's description may be longer than the form's own 120
    const desc = h("input", { class: "input", attrs: { id: `${at}-desc`, type: "text", maxlength: fix ? "200" : "120", placeholder: "Taxi to the airport", autocomplete: "off", enterkeyhint: "next" } });
    const amt = h("input", { class: "input amt-in", attrs: { id: `${at}-amt`, type: "text", inputmode: "decimal", placeholder: "0.00", autocomplete: "off", enterkeyhint: "go" } });
    const cur = h("select", { class: "select", attrs: { id: `${at}-cur`, "aria-label": "Currency" } });
    const payer = h("select", { class: "select", attrs: { id: `${at}-payer` } });
    const kind = h("select", { class: "select", attrs: { id: `${at}-kind` } }, ...KINDS.map(([k]) => h("option", { attrs: { value: k } }, capital(k))));
    kind.value = "other";
    if (old) {
      // a kind of its own ("museum"), or none at all, stays as it was unless another is picked
      if (old.kind === undefined) kind.prepend(h("option", { attrs: { value: "" } }, "None"));
      else if (!KINDS.some(([k]) => k === old.kind)) kind.append(h("option", { attrs: { value: old.kind } }, capital(old.kind)));
      kind.value = old.kind ?? "";
    }
    // the day as people say it ("Today", "Tue 8 Dec") on a field that opens the phone's own date picker; the real
    // date input lies over it, invisible, so a tap anywhere on the field reaches it
    const day = h("input", { class: "date-native", attrs: { id: `${at}-day`, type: "date", value: old?.date ?? today() } });
    const dayFace = h("span", { class: "date-face", attrs: { "aria-hidden": "true" } }, old ? dayWord(old.date) : "Today");
    const dayOr = () => (/^\d{4}-\d{2}-\d{2}$/.test(day.value) ? day.value : (old?.date ?? today()));
    const dayBox = h("span", "date-box", icon("calendar", "icon sm"), dayFace, day);
    day.addEventListener("click", () => {
      try {
        if (typeof day.showPicker === "function") day.showPicker(); // desktop: the picker, not the typed segments
      } catch {
        /* already open, or not allowed here: the input still takes the tap */
      }
    });
    const chips = h("div", { class: "chips", attrs: { id: `${at}-split`, role: "group", "aria-labelledby": `${at}-split-l` } });
    // two people (a tab; with TAB_WRITES, a group of two): four plain choices in place of "Paid by" and the chips
    let choice: Split4 = "me-even";
    let two: { other: MemberId; name: string } | null = null;
    const seg4 = h("div", { class: "split4", attrs: { id: `${at}-split4`, role: "radiogroup", "aria-label": "Who paid, and how it splits" } });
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
    // not evenly: a row per person, with shares (− 2 +, what they come to under the name) or an exact amount
    let mode: SplitMode = "even";
    const typed: Record<"shares" | "amounts", Map<MemberId, string>> = { shares: new Map(), amounts: new Map() };
    const modeSeg = h(
      "div",
      { class: "seg split-mode", attrs: { id: `${at}-mode`, role: "group", "aria-labelledby": `${at}-split-l` } },
      ...SPLIT_MODES.map(([v, label]) => h("button", { class: "seg-btn", attrs: { type: "button", "data-mode": v, "aria-pressed": String(v === mode) }, onclick: () => setMode(v) }, label)),
    );
    const rowsEl = h("div", { class: "sp-rows", attrs: { id: `${at}-rows`, role: "group", "aria-labelledby": `${at}-split-l`, hidden: "" } });
    const otherWay = h("button", { class: "linkish small", attrs: { type: "button", id: `${at}-other-way` }, onclick: () => setMode("shares") }, "Split by shares or amounts");
    // AUTO_RATE: what it comes to in the main currency at the day's market rate, before signing
    const autoEl = h("p", { class: "add-auto", attrs: { id: `${at}-auto`, "aria-live": "polite" } });
    // "12,500" in a currency with three decimals: which of the two it was taken as, before signing
    const readEl = h("p", { class: "add-auto", attrs: { id: `${at}-read`, "aria-live": "polite", hidden: "" } });
    const moreSum = h("span", "more-sum");
    const splitField = h("div", "field split-field", h("div", "split-head", h("span", { class: "field-l", attrs: { id: `${at}-split-l` } }, "Split"), modeSeg), chips, rowsEl, each, h("p", "add-hint", "A receipt with items? Tell your assistant."));
    const payerField = h("label", { class: "field", attrs: { for: `${at}-payer` } }, h("span", null, "Paid by"), h("span", "sel", payer));
    // the four choices sit right under the amount (no fold to open); the split's line goes with them
    const seg4Field = h("div", { class: "field split4-field", attrs: { hidden: "" } }, seg4, otherWay);
    const moreBody = h(
      "div",
      "more-body",
      h(
        "div",
        "add-row",
        h("label", { class: "field", attrs: { for: `${at}-day` } }, h("span", null, "Day"), dayBox),
        h("label", { class: "field", attrs: { for: `${at}-kind` } }, h("span", null, "Category"), h("span", "sel", kind)),
      ),
      splitField,
    );
    const more = h(
      "details",
      "add-more",
      h("summary", null, h("span", "more-l", "More options"), moreSum, icon("chevron", "icon sm chev")),
      moreBody,
    );
    const status = statusLine();
    status.id = `${at}-status`;
    const btn = button(fix ? "Save with my passkey" : "Add with my passkey", "btn primary", "key");
    const det = h("details", "card add-card");
    det.addEventListener("toggle", () => this.root.classList.toggle("adding", det.open));

    // what the people chips say; kept across refreshes by member id (someone new starts picked)
    const picked = new Map<MemberId, boolean>();
    let moneyTouched = false;
    const pickedIds = () => [...chips.querySelectorAll<HTMLElement>(".pchip")].filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.dataset.m!);
    const amountOf = (): number | null => {
      const raw = amountText(amt.value, cur.value);
      if (!raw) return null;
      try {
        const n = parseAmount(raw, cur.value);
        return n > 0 ? n : null;
      } catch {
        return null;
      }
    };
    // a fix keeps whoever the entry names, someone removed since too (the record allows that)
    const named = new Set(old ? [...old.paid, ...old.owed].map((s) => s.m) : []);
    const people = () => this.data.state?.members.filter((m) => m.removed_seq === null || named.has(m.id)) ?? [];
    // a fix opens on the entry: its amount, who is in, and how it splits
    if (old) amt.value = typedAmount(old.total, old.currency);
    if (old && !locks?.money) {
      for (const m of people()) picked.set(m.id, old.owed.some((s) => s.m === m.id));
      // shares that aren't even, or (for two) all of it on the one who paid, are typed out as amounts
      const self = old.owed.length === 1 && old.owed[0]!.m === old.paid[0]!.m && people().length === 2;
      if (!isEven(old.owed) || self) {
        mode = "amounts";
        for (const s of old.owed) typed.amounts.set(s.m, typedAmount(s.amt, old.currency));
      }
    }
    const rowsOf = (k: "shares" | "amounts"): SplitRow[] => people().map((m) => ({ m: m.id, text: typed[k].get(m.id) ?? "" }));
    const rowInput = (m: MemberId) => rowsEl.querySelector<HTMLInputElement>(`[data-m="${m}"] .sp-in`);
    const setRow = (m: MemberId, text: string) => {
      if (mode === "even") return;
      typed[mode].set(m, text);
      const box = rowInput(m);
      if (box && box.value !== text) box.value = text;
      if (box) clearBad(box);
      summarize();
    };
    /** The rows of the mode picked, drawn anew (a switch of mode, someone new, another currency); typing only updates
     * what stands beside the fields. */
    const drawRows = () => {
      const k = mode;
      if (k === "even") return replaceKids(rowsEl);
      const st = this.data.state;
      const list = people();
      // typing goes on where it was
      const typing = document.activeElement instanceof HTMLInputElement && rowsEl.contains(document.activeElement) ? document.activeElement : null;
      const at = typing ? { m: typing.closest<HTMLElement>(".sp-row")!.dataset.m!, from: typing.selectionStart, to: typing.selectionEnd } : null;
      replaceKids(
        rowsEl,
        ...list.map((m, i) => {
          const id = `${fix ? "fix" : "add"}-sp-${m.id}`; // (`at` here is where the typing was)
          const last = i === list.length - 1;
          const box = h("input", { class: "sp-in", attrs: { id, type: "text", inputmode: "decimal", autocomplete: "off", maxlength: "20", enterkeyhint: last ? "done" : "next", placeholder: k === "shares" ? "0" : typedAmount(0, cur.value || "USD") } });
          box.value = typed[k].get(m.id) ?? "";
          box.addEventListener("input", () => setRow(m.id, box.value));
          box.addEventListener("focus", () => box.select());
          box.addEventListener("keydown", (ev) => {
            if (ev.key !== "Enter" || ev.isComposing) return;
            ev.preventDefault();
            if (last) btn.click();
            else rowInput(list[i + 1]!.id)?.focus();
          });
          const step = (by: 1 | -1) =>
            h("button", { class: "sp-step", attrs: { type: "button", "aria-label": by > 0 ? `One share more for ${m.name}` : `One share less for ${m.name}` }, onclick: () => setRow(m.id, stepShares(box.value, by)) }, icon(by > 0 ? "plus" : "minus", "icon sm"));
          return h(
            "div",
            { class: "sp-row", attrs: { "data-m": m.id } },
            st ? avatar(st, m.id) : null,
            h("label", { class: "sp-who", attrs: { for: id } }, h("span", "sp-n", m.name), k === "shares" ? h("span", "sp-amt") : null),
            k === "shares" ? h("span", "sp-box", step(-1), box, step(1)) : h("span", "sp-box sp-money", box, h("span", "sp-cur", cur.value)),
          );
        }),
      );
      const again = at ? rowInput(at.m) : null;
      again?.focus();
      if (at) again?.setSelectionRange(at.from, at.to);
    };
    /** Which parts show: for two people the four choices until they ask for shares or amounts; else the chips or the rows. */
    const layout = () => {
      const four = !!two && mode === "even";
      seg4Field.hidden = !four;
      payerField.hidden = four;
      splitField.hidden = four;
      chips.hidden = mode !== "even";
      rowsEl.hidden = mode === "even";
      for (const b of modeSeg.querySelectorAll<HTMLElement>("button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
      // for two it sits under the amount, where the four choices were; else in the fold
      if (two && splitField.parentElement === moreBody) seg4Field.after(splitField);
      else if (!two && splitField.parentElement !== moreBody) moreBody.append(splitField);
      // a fix whose money stays as it is: no split to show (the card above has it)
      if (locks?.money) seg4Field.hidden = splitField.hidden = true;
      // the one line on what it comes to goes with whichever split is shown
      if (four && each.parentElement !== seg4Field) otherWay.before(each);
      else if (!four && each.parentElement !== splitField) rowsEl.after(each);
    };
    const setMode = (to: SplitMode) => {
      if (to === mode) return;
      const focusIn = document.activeElement === otherWay;
      // for two, who paid carries over between the four choices and Paid by
      if (two && mode === "even") payer.value = split4(choice, me, two.other, 1).paid[0]!.m;
      if (two && to === "even") {
        choice = payer.value === me ? "me-even" : "them-even";
        drawSeg4();
      }
      if (to === "shares") {
        // starts from who is picked: one share each
        for (const m of people()) {
          const on = !!two || (picked.get(m.id) ?? true);
          if (!on) typed.shares.set(m.id, "0");
          else if (!shareWeight(typed.shares.get(m.id) ?? "")) typed.shares.set(m.id, "1");
        }
      } else if (mode === "shares" && to === "even" && !two) {
        // and goes back the same way: no shares, not picked
        for (const r of rowsOf("shares")) {
          const on = shareWeight(r.text) !== 0;
          picked.set(r.m, on);
          chips.querySelector(`[data-m="${r.m}"]`)?.setAttribute("aria-pressed", String(on));
        }
      }
      mode = to;
      drawRows();
      layout();
      summarize();
      if (focusIn) modeSeg.querySelector<HTMLElement>(`[data-mode="${to}"]`)?.focus();
      else if (two && to === "even") seg4.querySelector<HTMLElement>(`[data-c="${choice}"]`)?.focus();
    };
    /** By shares or amounts: each row's own figure, and one line for the whole: how many shares, or what is left. */
    const sayRows = (total: number | null) => {
      const st = this.data.state;
      if (mode === "shares") {
        const s = splitByShares(total, rowsOf("shares"));
        for (const r of rowsOf("shares")) {
          const el = rowsEl.querySelector(`[data-m="${r.m}"]`);
          el?.classList.toggle("out", shareWeight(r.text) === 0);
          const amt = s.owed.find((x) => x.m === r.m)?.amt ?? 0;
          const at = el?.querySelector(".sp-amt");
          if (at) at.textContent = shareWeight(r.text) === 0 ? "not in" : s.owed.length ? money(amt, cur.value) : "";
        }
        if (s.bad) replaceKids(each, `${st ? nameOf(st, s.bad) : "One person"}'s shares: a number like 2 or 1.5.`);
        else if (s.shares === "0") replaceKids(each, "Give at least one person a share.");
        else replaceKids(each, `${s.shares} ${s.shares === "1" ? "share" : "shares"} in all.`, total === null ? " Type the amount to see what each one owes." : "");
        return;
      }
      const a = splitByAmounts(total, rowsOf("amounts"), cur.value);
      for (const r of rowsOf("amounts")) rowsEl.querySelector(`[data-m="${r.m}"]`)?.classList.toggle("out", !a.owed.some((x) => x.m === r.m) && a.left === 0);
      if (a.bad) replaceKids(each, `${st ? nameOf(st, a.bad.m) : "One person"}'s amount isn't a number yet.`);
      else if (a.left === null) replaceKids(each, "Type the whole amount first, then who had how much.");
      else if (a.left === 0) replaceKids(each, icon("check", "icon sm ok-tick"), "Adds up to ", h("span", "amt-txt", money(total!, cur.value)), ".");
      else if (a.left < 0) replaceKids(each, h("span", "amt-txt over", money(-a.left, cur.value)), " too much.");
      else {
        // one person left without an amount: the rest is theirs on a tap
        const one = a.blank.length === 1 ? a.blank[0]! : null;
        const rest = a.left;
        replaceKids(
          each,
          h("span", "amt-txt", money(rest, cur.value)),
          " left to give out. ",
          one && a.owed.length ? h("button", { class: "linkish small sp-rest", attrs: { type: "button" }, onclick: () => setRow(one, typedAmount(rest, cur.value)) }, `Give it to ${st ? nameOf(st, one) : "the last one"}`) : null,
        );
      }
    };
    const sayRead = () => {
      const st = this.data.state;
      const rows = mode === "amounts" ? rowsOf("amounts").map((r) => [readAs(r.text, cur.value), r.m] as const) : [];
      const text = [readAs(amt.value, cur.value), ...rows.map(([s, m]) => (s ? `${st ? capital(nameOf(st, m)) : "One person"}: ${s}` : ""))].filter(Boolean).join(" ");
      if (readEl.textContent !== text) readEl.textContent = text;
      readEl.hidden = !text;
    };
    // the fold's one quiet line says what it holds: "Today · Other · Split evenly"
    const summarize = () => {
      sayRead();
      const all = chips.querySelectorAll(".pchip").length;
      const ids = pickedIds();
      const st = this.data.state;
      const who = mode !== "even" ? (mode === "shares" ? "By shares" : "By amounts") : !ids.length ? "Nobody" : ids.length === all ? "Split evenly" : st ? andList(ids.map((m) => nameOf(st, m))) : `${ids.length} people`;
      const d = dayWord(dayOr());
      dayFace.textContent = d;
      moreSum.textContent = `${d} · ${capital(kind.value)} · ${who}`;
      const total = amountOf();
      if (two) moreSum.textContent = `${d} · ${capital(kind.value)}`;
      if (two && mode === "even") {
        if (total === null) replaceKids(each, choice.endsWith("even") ? "Half each." : choice === "me-all" ? `All of it is ${two.name}'s share.` : "All of it is your share.");
        else {
          const meId = me;
          const sh = owedNow(total) ?? split4(choice, meId, two.other, total).owed;
          const mine = sh.find((x) => x.m === meId)?.amt ?? 0;
          const theirs = sh.find((x) => x.m === two!.other)?.amt ?? 0;
          replaceKids(each, "Your share ", h("span", "amt-txt", money(mine, cur.value)), ` · ${two.name}'s `, h("span", "amt-txt", money(theirs, cur.value)));
        }
        const line2 = st ? rateLine(st, total, dayOr()) : "";
        autoEl.textContent = line2;
        autoEl.hidden = !line2;
        return;
      }
      // what each one's share comes to, as soon as there is an amount
      if (mode !== "even") sayRows(total);
      else if (total !== null && ids.length > 1) {
        // the shares as they will be signed: who has the odd cent is said
        const sh = owedNow(total) ?? ids.map((m, i) => ({ m, amt: apportion(total, ids.map(() => 1))[i]! }));
        const p = evenParts(sh);
        const more = p.more.length && st ? [` (${andList(p.more.map((m) => nameOf(st, m)))} `, h("span", "amt-txt", money(p.hi, cur.value)), ")"] : [];
        replaceKids(each, h("span", "amt-txt", money(p.lo, cur.value)), ` each, split evenly between ${sh.length}`, ...more);
      } else if (total !== null && ids.length === 1) {
        replaceKids(each, "All of it on ", st ? nameOf(st, ids[0]!) : "one person", ": ", h("span", "amt-txt", money(total, cur.value)));
      } else {
        replaceKids(each, ids.length ? "Split evenly between the people picked." : "Pick at least one person.");
      }
      const line = st ? rateLine(st, total, dayOr()) : "";
      autoEl.textContent = line;
      autoEl.hidden = !line;
    };
    const clearBad = (el: Element) => {
      el.removeAttribute("aria-invalid");
      el.removeAttribute("aria-describedby");
    };
    for (const el of [desc, amt]) el.addEventListener("input", () => clearBad(el));
    amt.addEventListener("input", summarize);
    cur.addEventListener("change", () => {
      if (mode === "amounts") drawRows();
      summarize();
    });
    /** the currency the form put there itself; once the person picks another, theirs stays */
    let curSet = "";
    day.addEventListener("change", summarize);
    day.addEventListener("input", summarize);
    kind.addEventListener("change", summarize);
    // a fix keeps the entry's money to the byte until the person touches it: a form drawn anew under them (someone left,
    // the four choices came or went) is no change of theirs. Only a person's own input fires these; on capture, so
    // what each control redraws already counts it
    for (const [el, ev] of [[amt, "input"], [cur, "change"], [payer, "change"], [chips, "click"], [seg4, "click"], [modeSeg, "click"], [otherWay, "click"], [rowsEl, "input"], [rowsEl, "click"]] as const) {
      el.addEventListener(ev, () => (moneyTouched = true), true);
    }
    seg4.addEventListener(
      "keydown",
      (ev) => {
        if (ev.key.startsWith("Arrow")) moneyTouched = true;
      },
      true,
    );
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
      const live = st.members.filter((m) => m.removed_seq === null || named.has(m.id));
      const own = old?.currency ?? this.leadCurrency(st);
      const curs = [...new Set([...this.currencies(st), ...(own ? [own] : []), "USD", "EUR"])];
      const lead = own || curs[0]!;
      const key = JSON.stringify([live.map((m) => [m.id, m.name]), curs]);
      const changed = key !== listKey;
      const o = st.tab || (this.tabsOn && live.length === 2) ? live.find((m) => m.id !== me) : undefined;
      if (two && !o && mode === "even") {
        // a third person joined while the four choices were up: what was picked there stays picked in the ordinary form
        const was = split4(choice, me, two.other, 2);
        payer.value = was.paid[0]!.m;
        if (was.owed.length === 1) for (const m of live) picked.set(m.id, m.id === was.owed[0]!.m);
      }
      if (changed) {
        listKey = key;
        const keepCur = cur.value;
        const ownPick = !!keepCur && keepCur !== curSet && (curs.includes(keepCur) || CURRENCIES.includes(keepCur));
        const option = (c: Currency) => h("option", { attrs: { value: c } }, c);
        replaceKids(cur, ...curs.map(option), h("optgroup", { attrs: { label: "All currencies" } }, ...CURRENCIES.filter((c) => !curs.includes(c)).map(option)));
        cur.value = ownPick ? keepCur : (curSet = lead);
        const keepPayer = payer.value || old?.paid[0]!.m || me;
        replaceKids(payer, ...live.map((m) => h("option", { attrs: { value: m.id } }, m.id === me ? `${m.name} (you)` : m.name)));
        payer.value = live.some((m) => m.id === keepPayer) ? keepPayer : me;
        replaceKids(
          chips,
          ...live.map((m) =>
            h(
              "button",
              { class: "pchip", attrs: { type: "button", "aria-pressed": String(picked.get(m.id) ?? !old), "data-m": m.id } },
              avatar(st, m.id),
              h("span", "pchip-n", m.name),
              icon("check", "icon pchip-tick"),
            ),
          ),
        );
      } else if (cur.value === curSet && lead !== curSet && curs.includes(lead)) {
        cur.value = curSet = lead; // nothing picked by hand: follow the group's leading currency
      }
      if (o && !two && mode === "even") {
        // and back. All of it the payer's own is none of the four choices: typed out as amounts, never made half each
        const picks = pickedIds().filter((m) => live.some((x) => x.id === m));
        if (picks.length === 1 && picks[0] === payer.value) {
          if (!typed.amounts.get(payer.value)) typed.amounts.set(payer.value, old && !moneyTouched ? typedAmount(old.total, old.currency) : amt.value.trim());
          mode = "amounts";
        } else choice = choiceOf(payer.value, picks, me, o.id);
      }
      const was = two ? `${two.other}:${two.name}` : "";
      two = o ? { other: o.id, name: o.name } : null;
      if ((two ? `${two.other}:${two.name}` : "") !== was) drawSeg4();
      if (changed && mode !== "even") drawRows(); // someone new, or another list of currencies: what was typed stays
      layout();
      summarize();
    };

    const evenSplit = (total: number): Share[] => {
      const picks = pickedIds();
      if (!picks.length) throw new FieldProblem(chips, "Pick at least one person to split it with.");
      const parts = apportion(total, picks.map(() => 1));
      return picks.map((m, i) => ({ m, amt: parts[i]! })).filter((s) => s.amt > 0);
    };
    /** What the rows come to, the same figures the form shows; or the row to look at and why. */
    const rowSplit = (total: number, c: Currency): Share[] => {
      const name = (m: MemberId) => people().find((x) => x.id === m)?.name ?? "One person";
      const at = (m: MemberId | undefined) => (m && rowInput(m)) || rowsEl.querySelector<HTMLElement>(".sp-in")!;
      if (mode === "shares") {
        const s = splitByShares(total, rowsOf("shares"));
        if (s.bad) throw new FieldProblem(at(s.bad), `${name(s.bad)}'s shares: type a number like 2 or 1.5.`);
        if (!s.owed.length) throw new FieldProblem(at(undefined), "Give at least one person a share.");
        return s.owed;
      }
      const a = splitByAmounts(total, rowsOf("amounts"), c);
      if (a.bad) throw new FieldProblem(at(a.bad.m), `${name(a.bad.m)}'s amount: ${describeError(a.bad.error)}`);
      if (a.left !== 0) {
        throw new FieldProblem(at(a.left! > 0 ? a.blank[0] : undefined), a.left! > 0 ? `${money(a.left!, c)} left to give out: the amounts must add up to ${money(total, c)}.` : `The amounts are ${money(-a.left!, c)} more than ${money(total, c)}.`);
      }
      return a.owed;
    };
    /** the entry just like this one the person was told about: a second tap adds it all the same */
    let twinOk = 0;
    btn.addEventListener("click", () => {
      if (fix) return saveFix();
      for (const el of [desc, amt, chips, ...rowsEl.querySelectorAll(".sp-in")]) clearBad(el);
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
          const raw = amountText(amt.value, c);
          if (!raw) throw new FieldProblem(amt, "Type the amount first.");
          let total: number;
          try {
            total = parseAmount(raw, c);
          } catch (err) {
            throw new FieldProblem(amt, describeError(err));
          }
          if (total <= 0) throw new FieldProblem(amt, "The amount must be more than zero.");
          const four = two && mode === "even" ? split4(choice, me, two.other, total) : null;
          const owed = four ? four.owed : mode === "even" ? evenSplit(total) : rowSplit(total, c);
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
            const twin = this.comparing ? null : twinOf(st, me, { desc: text, date, currency: c, total, paid: [{ m: paidBy, amt: total }], owed });
            if (twin && twin.seq !== twinOk) {
              twinOk = twin.seq;
              throw new Error(`You added this already, a moment ago (#${twin.seq} in History). If it's a second one, tap again.`);
            }
            auto = this.autoFor(st, c, total, date, table);
            const body = { desc: text, date, kind: kind.value, currency: c, total, paid: [{ m: paidBy, amt: total }], owed };
            return { type: "expense", body: auto ? { ...body, fx: [auto.fx] } : body };
          }, step);
          desc.value = "";
          amt.value = "";
          // an uneven split was for this one: the next starts evenly, between the same people as before
          const carry = mode !== "even";
          typed.shares.clear();
          typed.amounts.clear();
          if (carry) {
            mode = "even";
            if (two) choice = paidBy === me ? "me-even" : "them-even";
            if (two) drawSeg4();
            drawRows();
            layout();
          }
          summarize();
          twinOk = 0;
          // found in the record from a lost try: what it says there, not what this look at the rates gave
          const fx = added.type === "expense" ? added.body.fx?.length : 0;
          const conv = this.foundSaved ? (fx ? " (with that day's market rate, recorded as automatic)" : "") : auto ? ` (${money(auto.converted, auto.fx.to)} at that day's market rate, recorded as automatic)` : "";
          const noRate = tried && !fx ? ` ${NO_RATE_NOW}` : "";
          setStatus(status, "ok", `${this.foundSaved ? "It was saved" : "Added"}: ${text}, ${money(total, c)}${conv}. It's in History under ${dayWord(date)}.${noRate}`);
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
            if (more.contains(err.field)) more.open = true;
            (err.field === chips ? chips.querySelector<HTMLElement>(".pchip") : err.field)?.focus();
          }
          if (err instanceof StaleError) setLabel(btn, "Add again");
          else setLabel(btn, "Add with my passkey");
          return describeError(err);
        },
      );
    });

    // a fix: the parts the add form has no field for, and its own way to save
    const fixed = fix && old ? this.fixParts(fix, old, desc) : null;
    /** The money as it will be signed: from the form, or (a fix) the entry's own while the person hasn't touched it. */
    const formMoney = (total: number): MoneyFix => {
      const c = cur.value;
      const four = two && mode === "even" ? split4(choice, me, two.other, total) : null;
      const owed = four ? four.owed : mode === "even" ? evenSplit(total) : rowSplit(total, c);
      return { currency: c, total, paid: [{ m: four ? four.paid[0]!.m : payer.value, amt: total }], owed, evenly: mode === "even" };
    };
    const touchedMoney = (total: number): MoneyFix | undefined => (locks?.money || (fix && !moneyTouched) ? undefined : formMoney(total));
    /** Who owes what, exactly as it will be signed; null while the form can't say yet. */
    const owedNow = (total: number): Share[] | null => {
      try {
        return fix ? owedAfter(fix.entry, touchedMoney(total)) : formMoney(total).owed;
      } catch {
        return null;
      }
    };
    const saveFix = () => {
      if (!fix || !fixed) return;
      const e = fix.entry;
      for (const el of [desc, amt, chips, ...rowsEl.querySelectorAll(".sp-in"), ...fixed.fields]) clearBad(el);
      void runBusy(
        btn,
        status,
        async (step) => {
          const text = fixed.desc();
          if (!text) throw new FieldProblem(desc, "Say what it was first.");
          const date = dayOr();
          const last = fixed.end?.day();
          const off = last === undefined ? null : endProblem(date, last);
          if (off) throw new FieldProblem(fixed.end!.input, off);
          const money = locks?.money ? undefined : touchedMoney(readAmount(amt, cur.value));
          const change = { desc: text, date, ...(last === undefined ? {} : { end_date: last }), kind: kind.value, place: fixed.place(), note: fixed.note(), ...(money ? { money } : {}) };
          if (unchanged(e, fixedExpense(e, me, change, () => undefined))) throw new Error("Nothing changed yet, so there is nothing to sign.");
          const { tried, auto } = await this.fixRates(e, money?.currency ?? e.body.currency, date, step);
          const saved = await this.signFresh((st) => {
            // on the record as it is now: never a correction of an entry that changed or went meanwhile
            const gone = goneText(st, e.seq, me, (m) => nameOf(st, m), e.hash);
            if (gone) throw new Error(gone.text);
            return { type: "expense", body: fixedExpense(e, me, change, auto(st)) };
          }, step);
          fix.done(saved.seq, tried && saved.type === "expense" && !saved.body.fx?.length ? ` ${NO_RATE_NOW}` : "");
        },
        (err) => {
          if (err instanceof FieldProblem) {
            showProblem(err, status);
            if (err.field === chips) chips.querySelector<HTMLElement>(".pchip")?.focus();
          }
          setLabel(btn, err instanceof StaleError ? "Save again" : "Save with my passkey");
          return describeError(err);
        },
      );
    };
    const rateLine = (st: State, total: number | null, date: string) =>
      fix ? this.fixRateLine(st, fix.entry, cur.value, total, date, summarize) : this.autoLine(st, cur.value, total, date, summarize);

    const moneyRow =
      old && locks?.money
        ? lockedMoney(money(old.total, old.currency), locks.money)
        : h(
            "div",
            "add-row add-money",
            h("div", "field", h("label", { class: "field-l", attrs: { for: `${at}-amt` } }, "Amount"), h("div", "amt-box", amt, old && locks?.currency ? h("span", "cur-fixed", old.currency) : h("span", "sel cur-sel", cur))),
            payerField,
          );
    const body = h(
      "div",
      "add-body",
      h("label", { class: "field", attrs: { for: `${at}-desc` } }, h("span", null, "What was it?"), desc),
      moneyRow,
      locks?.currency ? h("p", "add-hint", locks.currency) : null,
      readEl,
      seg4Field,
      autoEl,
      // a fix shows what is in the fold right away: the day is as likely to be wrong as the amount
      fixed ? moreBody : more,
      ...(fixed?.kids ?? []),
      h("div", "add-actions", btn, fix?.cancel ?? null, status),
    );
    // a fix: "Nothing changed yet" (or any other refusal) goes once something is changed
    if (fix) for (const ev of ["input", "change"]) body.addEventListener(ev, () => btn.getAttribute("aria-busy") !== "true" && status.classList.contains("error") && setStatus(status, "", ""));
    det.append(h("summary", null, h("span", "plus-dot", icon("plus", "icon sm")), h("span", null, "Add an expense")), body);
    return { det, body, desc, save: btn, refresh };
  }

  /** What a fix adds to the add form: the last day of a stay, the place and the note (fields of their own), what it keeps
   * as it is, and each typed text as it goes into the record (untouched: exactly what the entry says). */
  private fixParts(fix: FixOf, old: FixOf["entry"]["body"], desc: HTMLInputElement) {
    const place = h("input", { class: "input", attrs: { id: "fix-place", type: "text", maxlength: "120", autocomplete: "off" } }); // no example: it could pass for the entry's own
    const note = h("textarea", { class: "input", attrs: { id: "fix-note", rows: "2", maxlength: "1000", autocomplete: "off" } });
    const end = old.end_date !== undefined ? dayField("fix-end", old.end_date, dayWord, () => {}) : null;
    return {
      end,
      fields: [place, note, ...(end ? [end.input] : [])],
      desc: textOf(desc, old.desc, "The description", 200),
      place: textOf(place, old.place, "The place", 120),
      note: textOf(note, old.note, "The note", 1000),
      kids: [
        end ? h("label", { class: "field", attrs: { for: "fix-end" } }, h("span", null, "Last day"), end.box) : null,
        h("label", { class: "field", attrs: { for: "fix-place" } }, h("span", null, "Place"), place),
        h("label", { class: "field", attrs: { for: "fix-note" } }, h("span", null, "Note (everyone reads it)"), note),
        fix.kept,
      ],
    };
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
    // "Mark paid" for a member signed in here, in any view: a payment is a real amount in a real currency, and in a view
    // in one currency it is one in that currency (with the rate rules of any entry: none in the main currency, else that
    // day's market rate into it), so it moves that view by exactly what was paid. On a party's row ("Ben + Cy → you")
    // the confirm asks which of them paid (or got it)
    // a closed tab takes nothing more (the fold's rule): no Mark paid, Pay, Ask to pay or ways to add there
    const canMark = !!me && this.data.ok && !st.closed;
    let open = false;
    let index = 0;
    const asked = new Set<string>();
    let askOpen = false;
    const extra = (li: HTMLElement, t: Transfer, c: MoneyCard) => {
      // a row of the view in one currency is another row than the same currency's own (its amount differs)
      const key = `${c.cur}${c.conv ? "*" : ""}|${t.from}|${t.to}`;
      li.dataset.key = key;
      const at = index++;
      // Ask to pay (REQUEST_WRITES): on a row someone owes me, in any view (a request names no amount), once a pair
      if (canMark && this.requestOn && this.askRow(st, li, t, me!, asked)) askOpen = true;
      if (!canMark) return;
      if (this.pay?.key === key) {
        open = true;
        this.pay.index = at;
      }
      // Pay (PAY_TO_WRITES): on a row I pay (or my party does), to someone who listed ways to be paid
      const payable = this.payToOn && hasMe(t.from, me) && this.payWaysOf(st, t.to).length > 0;
      this.markPaid(st, li, t, c.cur, me!, key, payable, c, c.left ? v.cards.find((x) => x.conv) : undefined);
    };
    const list = any ? transferList(st, v.cards, me, extra) : h("p", "settle-none", icon("check", "icon sm"), "All square: nobody owes anybody.");
    // the row it was open on is gone (paid by someone else, or the view changed): nothing left to confirm
    if (this.pay && !open && !payBusy(this.pay)) this.pay = null;
    if (this.ask && !askOpen && !this.ask.busy) this.ask = null;
    // someone owes me and I list no ways to be paid: say where they go (the Group tab), one tap away
    let ways: HTMLElement | null = null;
    if (canMark && this.payToOn && v.cards.some((c) => c.transfers.some((t) => hasMe(t.to, me))) && !(st.members.find((x) => x.id === me)?.pay_to?.ways.length)) {
      const go = h("button", { class: "linkish settle-ways-go", attrs: { type: "button" } }, "Add your ways to be paid");
      go.addEventListener("click", () => {
        this.setTab("group");
        this.payToEl.scrollIntoView({ behavior: motion(), block: "start" });
        this.payToEl.querySelector<HTMLElement>(".pt-open, .pt-kind, button")?.focus({ preventScroll: true });
      });
      ways = h("p", "settle-ways", "They can't see how to pay you yet (Revolut, IBAN, crypto). ", go);
    }
    // the payments first; "Show in" under them changes how they (and the balances) are shown
    replaceKids(this.settleEl, h("h2", null, "Settle up"), list, ways, this.settleStatus, this.showInField(st));
  }

  /** A quiet "Mark paid" at the end of a Settle up row; when it is the open one, the confirm inside the row. A payment
   * is always between two members, so on a party's side ("Ben + Cy") the confirm asks which of them paid, or got it:
   * the party's balance moves the same either way. */
  /** `conv`: on a row the view in one currency shows apart (no rate for its day), that view's own card */
  private markPaid(st: State, li: HTMLElement, t: Transfer, cur: Currency, me: MemberId, key: string, payable: boolean, card: MoneyCard, conv?: MoneyCard): void {
    const p = this.pay?.key === key ? this.pay : null;
    if (payable) {
      const pay = h("button", { class: "t-mark t-pay", attrs: { type: "button", "data-key": key, "aria-expanded": String(!!p?.sheet) } }, "Pay");
      pay.addEventListener("click", () => this.openPay(key, t, me, true));
      li.appendChild(pay);
    }
    const mark = h("button", { class: "t-mark t-markpaid", attrs: { type: "button", "data-key": key, "aria-expanded": String(!!p && !p.sheet) } }, "Mark paid");
    mark.addEventListener("click", () => this.openPay(key, t, me));
    li.classList.add("markable");
    li.appendChild(mark);
    if (!p) return;
    p.t = t;
    p.cur = cur;
    p.li = li;
    li.classList.add("paying");
    // Pay: the ways first; its Mark paid then opens the confirm below, with the way filled in
    if (p.sheet && !p.sheet.marking) {
      li.appendChild(this.paySheet(st, p, t, cur, me));
      return;
    }
    const way = p.sheet?.picked ?? null;
    // the amount follows the row until the person types another (a part of it, or more)
    if (!p.typed) p.amt.value = typedAmount(t.amount, cur);
    // the question names who is picked so far ("Ben + Cy paid you …" until one of them is), the amount and the day;
    // save waits for the picks
    const q = h("p", "t-q");
    // AUTO_RATE: "≈ 32.11 USD at today's market rate", before signing
    const auto = h("p", "t-auto");
    const lines = h("div", "t-lines");
    const sync = () => {
      const a = peekAmount(p.amt, cur);
      const day = p.day.day();
      const word = dayWord(day);
      const when = word === "Today" || word === "Yesterday" ? word.toLowerCase() : `on ${word}`;
      const payer = capital(sayName(st, p.pick.from ?? t.from, me));
      const payee = sayName(st, p.pick.to ?? t.to, me);
      if (a === null) replaceKids(q, `How much did ${payer === "You" ? "you" : payer} pay ${payee}?`);
      else replaceKids(q, `${payer} paid ${payee} `, h("span", "amt-txt", money(a, cur)), ` ${when}?`);
      const said: string[] = [];
      const read = readAs(p.amt.value, cur);
      if (read) said.push(read);
      if (day > localDay(new Date())) said.push("That day hasn't come yet.");
      // a row the view shows apart: the payment converts at its own day's rate, so in the view it stands beside this
      // row and doesn't settle it. Said plainly, with what it comes to there (and nothing until its day's table is known)
      let apart: ReturnType<typeof paidApart> = null;
      if (conv && a !== null && this.showIn) {
        if (this.dayLookup(day) === undefined) this.fetchDays([day], sync);
        const fx = this.autoFor(st, cur, a, day)?.fx;
        const body = { from: (p.pick.from ?? t.from).split("+")[0]!, to: (p.pick.to ?? t.to).split("+")[0]!, currency: cur, amount: a, date: day, ...(fx ? { fx: [fx] } : {}) };
        apart = paidApart(body, this.showIn, this.dayLookup, conv, t);
      }
      if (apart) said.push(apartText(apart, this.showIn, day, localDay(new Date()), sayName(st, t.from, me)));
      // a part, or more than owed: what is left, or who then owes whom (sides as the row has them)
      else if (apart === null && a !== null && a !== t.amount) said.push(afterText(afterPaying(card.net, t, a), cur, sayName(st, t.from, me), sayName(st, t.to, me)));
      // the view in one currency: what will be recorded, and what it stands beside in "Each currency"
      if (card.conv && a !== null) {
        const other = openElsewhere(st, t.from, t.to, cur);
        said.push(`It's saved as a payment of ${money(a, cur)}${other.length ? `, beside what is open in ${andList(other)} under Each currency` : ""}.`);
      }
      // an open request between the two sides closes with any payment (the fold's rule)
      const r = requestBetween(st, (p.pick.to ?? t.to).split("+")[0]!, (p.pick.from ?? t.from).split("+")[0]!);
      if (r) {
        const asker = r.by === me ? "you" : nameOf(st, r.by);
        const rest = a !== null && a < t.amount ? ` ${capital(asker)} can ask again for the rest.` : "";
        said.push(`This closes ${r.by === me ? "your" : `${asker}'s`} request of ${fmtDay(localDay(new Date(r.ts)))}, whatever the amount.${rest}`);
      }
      replaceKids(lines, ...said.map((x) => h("p", "t-line", x)));
      const rate = this.autoLine(st, cur, a, day, sync);
      if (auto.textContent !== rate) auto.textContent = rate;
      auto.hidden = !rate;
      if (!payBusy(p)) p.save.disabled = !p.pick.from || !p.pick.to;
    };
    p.sync = sync;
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
    const crypto = way?.way.kind === "crypto" ? way.way : null;
    const box = h(
      "div",
      { class: "t-confirm", attrs: { role: "group", "aria-label": "Mark this payment as paid" } },
      q,
      who("from"),
      way ? null : who("to"),
      h(
        "div",
        "t-pair",
        h("label", { class: "field t-field", attrs: { for: "t-amt" } }, h("span", null, "Amount"), h("span", "t-money", p.amt, h("span", "t-cur", cur))),
        h("label", { class: "field t-field", attrs: { for: "t-day" } }, h("span", null, "Day"), p.day.box),
      ),
      h("div", { class: "t-said", attrs: { "aria-live": "polite" } }, lines, auto),
      // from the pay sheet: the way it went (kept with the payment as it was shown), a note, the transaction
      way && p.sheet
        ? h(
            "div",
            "t-fields",
            h("p", "t-via", `${way.member === me ? "To you" : `To ${nameOf(st, way.member)}`} · ${wayLabel(way.way)} · `, h("span", "mono", way.way.kind === "crypto" ? shortAddr(way.way.address) : wayValue(way.way))),
            h("label", { class: "field t-field", attrs: { for: "t-note" } }, h("span", null, "Note"), p.sheet.note),
            crypto ? h("label", { class: "field t-field", attrs: { for: "t-tx" } }, h("span", null, "Transaction link (optional)"), p.sheet.tx) : null,
          )
        : null,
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
  private openPay(key: string, t: Transfer, me: MemberId, sheet = false): void {
    if (this.pay && payBusy(this.pay)) return; // one save at a time
    if (this.ask?.busy) return;
    this.ask = null;
    // a single member's side is that member; a party's side starts unpicked, unless the viewer is in it
    const side = (id: string): MemberId | null => (!isParty(id) ? id : hasMe(id, me) ? me : null);
    const p: PayConfirm = {
      key,
      save: button("Save with my passkey", "btn t-save", "key"),
      cancel: button(sheet ? "Close" : "Cancel", "btn t-cancel"),
      status: statusLine(),
      t: null,
      cur: "",
      li: null,
      index: -1,
      pick: { from: side(t.from), to: side(t.to) },
      amt: h("input", { class: "input t-in", attrs: { id: "t-amt", type: "text", inputmode: "decimal", autocomplete: "off", enterkeyhint: "done" } }),
      typed: false,
      day: dayField("t-day", localDay(new Date()), dayWord, () => p.sync?.()),
      ...(sheet
        ? {
            sheet: {
              picked: null,
              marking: false,
              note: h("input", { class: "input t-in", attrs: { id: "t-note", type: "text", maxlength: "300", autocomplete: "off" } }),
              tx: h("input", { class: "input t-in mono", attrs: { id: "t-tx", type: "text", autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: "The explorer link, or the hash" } }),
            },
          }
        : {}),
    };
    // one way listed: picked already
    const ways = sheet && this.data.state ? this.payWaysOf(this.data.state, t.to) : [];
    if (p.sheet && ways.length === 1) this.pickWay(p, ways[0]!);
    p.status.id = "t-status";
    p.amt.addEventListener("input", () => {
      p.typed = true;
      p.amt.removeAttribute("aria-invalid");
      p.sync?.();
    });
    p.amt.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" || ev.isComposing) return;
      ev.preventDefault();
      p.save.click();
    });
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
    if (p.sheet) {
      p.li?.querySelector<HTMLElement>('.t-way[aria-pressed="true"], .t-way')?.focus();
      return;
    }
    // nothing to pick: straight to save; else the first one to pick
    (p.save.disabled ? p.li?.querySelector<HTMLElement>('.t-who[aria-pressed="false"]') : p.save)?.focus();
  }

  /** Sign the payment the confirm says, exactly as the assistant's chit_record_payment writes one: from, to, currency,
   * amount (the row's whole, a part, or more), date (today unless another was picked). */
  private savePay(p: PayConfirm): void {
    const t = p.t;
    const cur = p.cur;
    const { from, to } = p.pick;
    if (!t || !cur || !from || !to || this.pay !== p) return;
    const date = p.day.day();
    const way = p.sheet?.marking ? p.sheet.picked : null;
    void runBusy(
      p.save,
      p.status,
      async (step) => {
        const amount = readAmount(p.amt, cur);
        // from the pay sheet: the note and the transaction are checked before the passkey, as the record checks them
        let note = "";
        let tx = "";
        if (way && p.sheet) {
          const typed = cleanInput(p.sheet.note.value, true);
          note = typed ? fieldText(typed, "Note", 300, true) : "";
          if (way.way.kind === "crypto") {
            const pair = pairOf(way.way.network, way.way.token)!;
            const got = txFromInput(p.sheet.tx.value, pair);
            if (got === null) throw new Error(`That isn't a transaction on ${netName(pair.network)}: paste the link from the explorer, or the hash. Or leave it empty.`);
            tx = got;
            // in the note too, written so a reader (or a later lookup) finds it: "Paid in USDC on Base · tx 0x…"
            if (tx && !note.includes(tx)) note = note ? `${note} · tx ${tx}` : `tx ${tx}`;
          }
        }
        // AUTO_RATE: that day's table, asked fresh, before the passkey
        const st0 = this.data.state;
        let table: MarketTable | null = null;
        const tried = !!st0 && this.autoRateOn && !!autoTarget(st0, { currency: cur });
        if (tried) {
          step(date === localDay(new Date()) ? "Getting today's market rate…" : "Getting that day's market rate…");
          table = await this.tableFor(date);
        }
        const paid = await this.sign((st) => {
          // the latest entries came in just before signing and the row changed or went: never sign what it no longer says
          if (!p.li?.isConnected || !p.t || p.t.amount !== t.amount) throw new Error("The balances just changed. Look at Settle up again, then save.");
          // the way as the payee lists it in the record being signed on (newer entries may have come in since the
          // sheet was drawn): never an address they no longer list, which the record refuses anyway
          let via: PayVia | undefined;
          if (way) {
            const now = this.payWaysOf(st, to).find((w) => w.member === way.member && canonical(w.way) === canonical(way.way));
            if (!now) throw new WaysChanged(`${capital(nameOf(st, way.member))} just changed their ways to be paid. Look at them again, then pay.`);
            via = viaOf(now.way, tx || undefined);
          }
          // one payment between the two members, for the amount given (a party's balance moves the same whoever of it is picked)
          const auto = this.autoFor(st, cur, amount, date, table);
          const body = { from, to, currency: cur, amount, date, ...(note ? { note } : {}), ...(via ? { via } : {}) };
          return { type: "payment", body: auto ? { ...body, fx: [auto.fx] } : body };
        }, step);
        const pinned = paid.type === "payment" && !!paid.body.fx?.length;
        const st = this.data.state!;
        const me = this.me()?.member ?? null;
        const ghost = p.li;
        this.pay = null;
        this.renderMoney(st);
        setStatus(
          this.settleStatus,
          "ok",
          `Saved: ${capital(sayName(st, from, me))} paid ${sayName(st, to, me)} ${money(amount, cur)}${way ? ` (${wayLabel(way.way)})` : ""}. It's in History under ${dayWord(date)}.${tried && !pinned ? ` ${NO_RATE_NOW}` : ""}`,
        );
        this.leave(ghost, p.index, p.key);
      },
      (err) => {
        if (err instanceof FieldProblem) showProblem(err, p.status);
        setLabel(p.save, err instanceof StaleError ? "Save again" : "Save with my passkey");
        const msg = describeError(err);
        // the payee's list changed under the confirm (or the record says the way is not on it): back to the sheet,
        // with the ways as they are now and the word why
        if (p.sheet && this.pay === p && (err instanceof WaysChanged || /doesn't list that way to be paid|lists no ways to be paid/.test(msg))) {
          setLabel(p.save, "Save with my passkey");
          p.sheet.marking = false;
          p.sheet.picked = null;
          this.redrawMoney();
          if (p.li?.isConnected) {
            p.li.querySelector<HTMLElement>(".t-way, .t-cancel")?.focus();
            return msg;
          }
        }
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
      const off = this.configReached && !this.marketOn;
      box.appendChild(
        h(
          "div",
          "blk unconv",
          h("p", "blk-h", "Not converted"),
          h("p", null, `No rate into ${cv.currency} was recorded for `, ...cv.missing.flatMap((s, i) => [i ? ", " : "", this.jumpLink(s)]), `.${why}`),
          cv.unknownDays.length
            ? h("p", "muted small", `No market rate known here${off ? "" : " yet"} for ${dayRange(cv.unknownDays[cv.unknownDays.length - 1]!, cv.unknownDays[0]!)}${off ? ": market rates are off on this server" : "; they come in when the server has them"}.`)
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
    return viewCurrencies(st);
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

  /** The row or card highlighted last, and since when. */
  private flashed: { find: string; at: number } | null = null;

  /** Highlight a row or card once (app.css `flash`). `find`: its selector, to find it again after a redraw. */
  private flash(el: HTMLElement, find: string): void {
    el.classList.remove("flash");
    el.style.animationDelay = "";
    void el.offsetWidth;
    el.classList.add("flash");
    this.flashed = { find, at: Date.now() };
  }

  /** Drawn again while the highlight still fades (the settings or the record's news came in right after a tapped
   * notification opened it): the new element goes on from where the old one was. */
  private flashAgain(): void {
    const f = this.flashed;
    if (!f) return;
    const gone = Date.now() - f.at;
    if (gone >= FLASH_MS) {
      this.flashed = null;
      return;
    }
    const el = this.root.querySelector<HTMLElement>(f.find);
    if (!el || el.classList.contains("flash")) return;
    el.style.animationDelay = `-${gone}ms`;
    el.classList.add("flash");
  }

  /** Bring a History row into view (only as far as needed) and flash it once. */
  private showRow(seq: number): void {
    const el = document.getElementById(`e${seq}`);
    if (!el) return;
    el.scrollIntoView({ behavior: motion(), block: "nearest" });
    this.flash(el, `#e${seq}`);
  }

  private jumpLink(seq: number): HTMLElement {
    return h("button", { class: "linkish mono", attrs: { type: "button" }, onclick: () => this.jump(seq) }, `#${seq}`);
  }

  private jump(seq: number): void {
    const st = this.data.state;
    if (!st) return;
    // a tapped payment request still open: its card (the figure, the ways, Pay), not the note in History
    const rq = this.reqEl.querySelector<HTMLElement>(`[data-rq="${seq}"]`);
    if (rq) {
      if (this.tab === "group") this.setTab("money");
      rq.scrollIntoView({ behavior: motion(), block: "center" });
      this.flash(rq, `[data-rq="${seq}"]`);
      return;
    }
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
    this.flash(el, `#e${seq}`);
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
    return {
      state: st,
      meId: me,
      jump: (s: number) => this.jump(s),
      open: this.open,
      mark: (seq, actor) => this.markOf(st, seq, actor),
      showIn: this.showIn || undefined,
      ...(this.chainOn ? { chain: (seq: number) => this.checks.get(seq) } : {}),
    };
  }

  // ---------------------------------------------------------------- History, ticked off by hand (web/ticks.ts)

  private tickKey(): string {
    return TICK_KEY + this.data.group;
  }

  private saveTicks(t: Ticks): void {
    this.writeTicks(t);
    if (this.tickToken()) this.queuePush();
  }

  /** This device's copy only (the server's copy goes with saveTicks). */
  private writeTicks(t: Ticks): void {
    try {
      localStorage.setItem(this.tickKey(), ticksText(t));
      this.ticksUnkept = false;
    } catch {
      this.ticksUnkept = true; // private mode or storage full: the ticks hold for this visit
    }
  }
  /** the browser refused to keep the latest ticks: what it still has is older, never taken over these */
  private ticksUnkept = false;

  // ---------------------------------------------------------------- the same ticks on each of the person's devices
  // (TICK_SYNC, src/server/ticks.ts): a device the person linked with their passkey sends its ticks on top of the
  // revision it last saw, and takes another device's on load, on coming back, and when a save finds theirs newer.
  // One request at a time (a save never crosses a fetch); every copy is brought up to the record shown before a merge.

  /** The server keeps a member's ticks for their linked devices. Until it answers: off. */
  private tickSyncOn = false;
  /** the ticks as last agreed with the server and their revision: what this device changed since is its own to send.
   * `off`: the person's Undos here that the server hasn't confirmed yet, the only thing that ever un-ticks a row. Read from
   * the browser's storage each time (loadSynced): its other tabs of this page share it. The Undos are kept one by one
   * beside it (web/store.ts), so that a tab storing a save's answer never writes over the Undo another tab just noted. */
  private synced: TickBase | null = null;
  private syncedUnkept = false;
  private tickPushTimer: ReturnType<typeof setTimeout> | null = null;
  /** a fetch or a save is out (never both) */
  private tickBusy = false;
  private tickPushAgain = false;
  private tickPullAt = 0;
  private tickPulled = false;

  private syncKey(): string {
    return TICK_SYNC_KEY + this.data.group;
  }

  /** This device's token, while the person it was linked for is the one known here and the server keeps ticks. */
  private tickToken(): string | null {
    const me = this.me();
    if (!this.tickSyncOn || !me) return null;
    const l = loadGroup(this.data.group)?.tick_link;
    return l && l.member === me.member && l.cred === me.cred && !this.deadTokens.has(l.token) ? l.token : null;
  }
  /** tokens the server said no to in this visit: not borrowed again */
  private readonly deadTokens = new Set<string>();
  /** the server took this device's token in this visit: an entry signed here needn't bring a new one */
  private tokenWorks = false;

  /** This browser proved it is the person's in another of their records, or for "Find my tabs": that proof holds here
   * too (the server goes by the passkey itself), so one Face ID links a device for every group and tab of theirs. */
  private borrowLink(): void {
    const me = this.me();
    if (!this.tickSyncOn || !me || this.tickToken()) return;
    const ok = (l: { token: string; member: string; cred: string } | undefined, member: string) => !!l && l.cred === me.cred && l.member === member && !this.deadTokens.has(l.token);
    for (const g of listAll()) {
      const who = g.store.me;
      if (who?.cred !== me.cred) continue;
      const l = [g.store.tick_link, g.store.tabs_link].find((x) => ok(x, who.member));
      if (!l) continue;
      saveGroup(this.data.group, { view_key: this.data.viewKey, tick_link: { token: l.token, member: me.member, cred: me.cred } });
      this.tickPulled = false;
      this.tokenWorks = false;
      return;
    }
  }

  /** The person ticked something off here by hand (not a start this device guessed). Ticks made here before anyone
   * said who they are (a visitor's, "") count as theirs: it is their browser. So do ticks from before this was noted
   * down (no `ticked_by`), when this browser has ticked and these aren't known to be a guess. */
  private isOwn(member: MemberId): boolean {
    const g = loadGroup(this.data.group);
    const by = g?.ticked_by;
    return by === member || by === "" || g?.ticks_of === member || (by === undefined && !g?.ticks_guess && this.hasTicked());
  }

  /** Ticks another member made or brought here (they were signed in on this browser before): never shown to, or sent
   * for, the person now known here; they start from a fresh guess. */
  private dropOthersTicks(me: MemberId | undefined = this.me()?.member): void {
    if (!me || !dropOthersTicks(this.data.group, me)) return;
    this.ticks = null;
    this.synced = null;
    this.tickUndo = null;
    this.forgetTouched();
  }

  private loadSynced(): TickBase | null {
    if (this.syncedUnkept) return this.synced;
    try {
      const raw = localStorage.getItem(this.syncKey());
      const v = raw ? (JSON.parse(raw) as { rev?: unknown; base?: unknown; off?: unknown }) : null;
      // an older build kept the Undos in here: each to its own key, once
      const old = asUndone(v?.off);
      if (old.length) {
        for (const u of old) saveUndo(this.data.group, u);
        localStorage.setItem(this.syncKey(), JSON.stringify({ rev: v!.rev, base: v!.base }));
      }
      this.synced =
        v && typeof v.rev === "number"
          ? { rev: v.rev, base: typeof v.base === "string" ? parseTicks(v.base) : null, off: loadUndos(this.data.group) }
          : null;
    } catch {
      /* storage refused: what this visit remembers */
    }
    return this.synced;
  }

  /** What was agreed with the server now. `counted`: the Undos (their ids) that are done with; every other one stays,
   * also one another tab noted meanwhile. */
  private storeSynced(s: Omit<TickBase, "off">, counted: string[]): void {
    const off = (this.loadSynced()?.off ?? []).filter((u) => !counted.includes(u.id));
    this.synced = { ...s, off };
    try {
      if (this.syncedUnkept) for (const u of off) saveUndo(this.data.group, u);
      localStorage.setItem(this.syncKey(), JSON.stringify({ rev: s.rev, base: s.base ? ticksText(s.base) : null }));
      dropUndos(this.data.group, counted); // after it: another tab may look in between, and must not miss them
      this.syncedUnkept = false;
    } catch {
      this.syncedUnkept = true; // this visit remembers it
    }
  }

  /** An Undo to wait for the server, or what is left of one that waits (same id). */
  private keepUndo(s: TickBase, u: Undone): void {
    this.synced = { ...s, off: [...s.off.filter((x) => x.id !== u.id), u] };
    if (this.syncedUnkept) return;
    try {
      saveUndo(this.data.group, u);
    } catch {
      this.syncedUnkept = true; // this visit remembers it
    }
  }

  /** One Undo of the person's: noted down, under its own id, until the server has counted it. */
  private noteUndo(rows: number[]): void {
    const s = this.loadSynced();
    if (s) this.keepUndo(s, { id: b64(crypto.getRandomValues(new Uint8Array(12))), rows });
  }

  /** The person ticked `rows`: an Undo of one of them that still waits is off. It may have reached the server with its
   * answer lost, so the row counts as not ticked there: this tick goes up either way. Or it may still be on its way: it
   * keeps its id, without those rows (even with none left), so that the late one counts for nothing. */
  private noteTicked(rows: number[]): void {
    const s = this.loadSynced();
    if (!s || !s.off.length) return;
    const now = new Set(rows);
    const again = s.off.flatMap((u) => u.rows).filter((x) => now.has(x));
    if (!again.length) return;
    for (const u of s.off) if (u.rows.some((x) => now.has(x))) this.keepUndo(this.synced ?? s, { id: u.id, rows: u.rows.filter((x) => !now.has(x)) });
    this.storeSynced({ rev: s.rev, base: s.base ? withTicks(s.base, [], again) : null }, []);
  }

  /** The Undos the server hasn't confirmed yet: what may un-tick a row elsewhere. Also of a row the server was never
   * seen to have: the save that ticked it may have arrived with its answer lost. */
  private undoneSince(s: TickBase, cur: Ticks): Undone[] {
    const is = ticker(cur);
    return s.off.map((u) => ({ id: u.id, rows: u.rows.filter((x) => !is(x)) }));
  }

  /** The rows a merge goes over: History's as shown, and every place in the record past it that one of the copies knows
   * of (another tab of this browser, or another device, saw more than this page did): nothing there is dropped. */
  private rowsTo(st: State, ...copies: Array<Ticks | null | undefined>): number[] {
    const rows = this.tickRows(st).map((r) => r.seq);
    const top = Math.max(st.head.seq, ...copies.map((t) => t?.head ?? 0));
    for (let s = st.head.seq + 1; s <= top; s++) rows.push(s);
    return rows;
  }

  private queuePush(): void {
    if (this.tickPushTimer) clearTimeout(this.tickPushTimer);
    this.tickPushTimer = setTimeout(() => {
      this.tickPushTimer = null;
      void this.pushTicks();
    }, TICK_PUSH_MS);
  }

  /** The page goes away (the app closed, another tab): what the server doesn't have yet goes out now, not at the next
   * visit, whatever other request is still out. Nobody may be left to read the answer, so it is sent as "these rows,
   * ticked since", which the server adds to what it has by then; the next look here agrees on the rest. */
  private flushTicks(): void {
    if (this.tickPushTimer) clearTimeout(this.tickPushTimer);
    this.tickPushTimer = null;
    const token = this.tickToken();
    const me = this.me()?.member;
    const st = this.data.state;
    if (!token || !me || !st || !this.ticks) return;
    this.syncTicks(st);
    const cur = this.ticks;
    // linked a moment ago, its first fetch still out: what the person ticked here goes out all the same
    const s = this.loadSynced() ?? { rev: 0, base: null, off: [] };
    const off = this.undoneSince(s, cur);
    if (s.base ? ticksText(s.base) === ticksText(cur) && !off.length : !this.isOwn(me)) return;
    const out = `${s.rev} ${off.map((u) => u.id).join()} ${ticksText(cur)}`;
    if (this.flushed === out) return; // hidden, then closed: once
    this.flushed = out;
    const on = tickDelta(s.base ?? NO_TICKS, cur, this.rowsTo(st, cur, s.base)).on;
    void tickPut(this.data.group, this.data.viewKey, token, ticksText(cur), s.rev, { off, on }).catch(() => {
      this.flushed = null; // still here, and nothing went out: the next look sends it
    });
  }
  private flushed: string | null = null;

  /** After a fetch or a save: a save that waited for it goes now. */
  private tickSyncDone(): void {
    this.tickBusy = false;
    if (this.tickPushAgain) {
      this.tickPushAgain = false;
      if (document.visibilityState === "hidden") void this.pushTicks();
      else this.queuePush();
    }
  }

  /** A page left open takes what the person ticks elsewhere within TICK_PULL_MS, and sends what a lost connection kept
   * back; not for long after they last touched it (the server sleeps when nobody asks). */
  private watchTicks(): void {
    let used = Date.now();
    const touch = () => {
      const away = Date.now() - used >= TICK_WATCH_MS;
      used = Date.now();
      if (away) void this.pullTicks(true);
    };
    for (const e of ["pointerdown", "keydown", "scroll", "focus"]) window.addEventListener(e, touch, { passive: true, capture: true });
    document.addEventListener("visibilitychange", touch);
    window.addEventListener("online", () => {
      if (!this.configReached) this.askConfig();
      void this.pullTicks(true);
    });
    window.setInterval(() => {
      if (!this.configReached && document.visibilityState === "visible") this.askConfig();
      if (document.visibilityState === "visible" && Date.now() - used < TICK_WATCH_MS && !this.busy) void this.pullTicks();
    }, TICK_PULL_MS);
  }

  /** Send this device's ticks on top of the revision it last saw; another device saved first: theirs, then this
   * device's own changes again on top, and send that. Offline: the next change or visit tries again. */
  private async pushTicks(): Promise<void> {
    const token = this.tickToken();
    const me = this.me()?.member;
    if (!token || !me || !this.data.state || !this.ticks || !this.loadSynced()) return;
    if (this.tickBusy) {
      this.tickPushAgain = true;
      return;
    }
    this.tickBusy = true;
    try {
      for (let tries = 0; tries < 5; tries++) {
        if (this.data.state) this.syncTicks(this.data.state); // another tab of this browser may have ticked since
        const cur = this.ticks;
        const s = this.loadSynced();
        if (!cur || !s) return;
        const off = this.undoneSince(s, cur);
        if (s.base && ticksText(s.base) === ticksText(cur) && !off.length) return;
        // nothing agreed yet and never ticked here: only the start this device guessed, not the person's to send
        if (!s.base && !this.isOwn(me)) return;
        try {
          const { rev, kept } = await tickPut(this.data.group, this.data.viewKey, token, ticksText(cur), s.rev, { off });
          if (this.tickToken() !== token) return; // unlinked meanwhile
          this.tokenWorks = true;
          const now = this.loadSynced();
          // another tab of this browser agreed on a later one meanwhile: that one stands
          if (now && now.rev >= (kept?.rev ?? rev) && now.rev > s.rev) continue;
          const sent = off.map((u) => u.id);
          this.storeSynced({ rev, base: cur }, sent);
          // the server had ticks this device didn't: they are here now too
          if (kept && this.takeServer(kept.ticks, kept.rev, sent)) this.redrawTicks();
        } catch (err) {
          if (this.tickToken() !== token) return;
          if (err instanceof TicksMovedError) {
            if (!(await this.caughtUp(err.ticks))) return;
            if (this.tickToken() !== token) return;
            const now = this.loadSynced();
            if (now && now.rev > s.rev && now.rev > err.rev) continue; // another tab took these, or later ones, already
            if (this.takeServer(err.ticks, err.rev, err.undone)) this.redrawTicks();
            continue;
          }
          if (err instanceof UnlinkedError) this.unlinkTicks();
          return;
        }
      }
    } finally {
      this.tickSyncDone();
    }
  }

  /** Another device's ticks came in: History drawn again, the list standing still under the person's eyes. */
  private redrawTicks(): void {
    const st = this.data.state;
    if (st) this.still("view", () => this.renderHistory(st));
  }

  /** The server's copy (another device's): this device's own changes since they last agreed made again on top. All
   * three copies are first brought up to the record shown (reconcile), so only what the person did here counts as
   * theirs. Whether History must be drawn again: this device's ticks changed, or the group counts as ticked in only
   * now (the server's ticks may be the very ones guessed here: then the switch, and a saved "Ticks off", come only so). */
  private takeServer(text: string | null, rev: number, undone: string[]): boolean {
    const st = this.data.state;
    if (!st) return false;
    const touched = this.touchedHere();
    const me = this.me()?.member ?? null;
    const info = this.tickRows(st);
    const up = (t: Ticks) => reconcile(t, info, me, st.head.seq);
    this.loadTicks(st);
    this.syncTicks(st); // a tick made in another tab of this browser a moment ago is in it
    const before = this.loadTicks(st);
    const cur = up(before);
    const server = parseTicks(text);
    const s = this.loadSynced();
    // an Undo the server has counted is done with: a tick of that row there now was made after it
    const off = s ? this.undoneSince(s, cur).filter((u) => !undone.includes(u.id)) : [];
    const back = off.flatMap((u) => u.rows);
    let next = cur;
    if (server) {
      const base = s?.base ?? null;
      const rows = this.rowsTo(st, cur, server, base);
      // the rows ticked here since they last agreed, and those the person took back here: nothing else un-ticks.
      // Nothing agreed yet: the person's own ticks here are kept with the server's; a guessed start gives way
      next = base
        ? mergeSynced(up(server), cur, { on: tickDelta(up(base), cur, rows).on, off: back }, rows, st.head.seq)
        : me && this.isOwn(me)
          ? withTicks(unionTicks(up(server), cur, rows, st.head.seq), [], back)
          : up(server);
      this.tickedOnce();
      if (me) this.ticksOf(me);
    }
    this.storeSynced({ rev, base: server }, undone);
    if (ticksText(next) === ticksText(before)) return !touched && this.touchedHere();
    this.ticks = next;
    this.writeTicks(next);
    return true;
  }

  /** The ticks here are this member's, from the server: nobody else signed in here is ever shown them. */
  private ticksOf(member: MemberId): void {
    const g = loadGroup(this.data.group);
    if (g?.ticks_of === member && !g.ticks_guess) return;
    saveGroup(this.data.group, { view_key: this.data.viewKey, ticks_of: member, ticks_guess: false });
  }

  /** The server's ticks saw more of the record than this page (another device, newer): the page fetches the record
   * first, so every row they speak of is known here. Whether the page is level now (if not, the merge waits for the
   * next try). */
  private async caughtUp(text: string | null): Promise<boolean> {
    const head = parseTicks(text)?.head ?? 0;
    if (!this.data.state || head <= this.data.state.head.seq) return true;
    if (await this.data.pull()) this.still("view", () => this.render());
    return !!this.data.state && head <= this.data.state.head.seq;
  }

  /** What the other devices ticked, taken; this device's unsent changes go up after. */
  private async pullTicks(now = false): Promise<void> {
    const token = this.tickToken();
    const me = this.me()?.member;
    if (!token || !me || !this.data.state || this.tickBusy) return;
    if (!now && justNow(this.tickPullAt, 5_000)) return;
    this.tickPullAt = Date.now();
    this.tickBusy = true;
    try {
      let got: Awaited<ReturnType<typeof tickGet>>;
      try {
        got = await tickGet(this.data.group, this.data.viewKey, token);
      } catch (err) {
        if (err instanceof UnlinkedError && this.tickToken() === token) this.unlinkTicks();
        return;
      }
      if (this.tickToken() !== token) return; // someone else signed in meanwhile
      if (got.member !== me) {
        this.unlinkTicks(); // a token for another person: never theirs to read or write
        return;
      }
      this.tokenWorks = true;
      this.flushed = null;
      if (!(await this.caughtUp(got.ticks)) || this.tickToken() !== token) return;
      const s = this.loadSynced();
      if (s && got.rev < s.rev) return; // older than what this device (or another tab of it) saved since
      if (!s || got.rev !== s.rev) {
        if (this.takeServer(got.ticks, got.rev, got.undone)) this.redrawTicks();
      }
      const now = this.loadSynced();
      if (this.ticks && (!now?.base || ticksText(now.base) !== ticksText(this.ticks) || this.undoneSince(now, this.ticks).length)) this.tickPushAgain = true;
    } finally {
      this.tickSyncDone();
    }
  }

  /** The link ended (the person left, or their passkey changed): this device keeps its own ticks, as before. */
  private unlinkTicks(): void {
    const dead = loadGroup(this.data.group)?.tick_link?.token;
    if (dead) this.deadTokens.add(dead);
    forgetTickLink(this.data.group);
    this.synced = null;
    this.syncedUnkept = false;
    this.tokenWorks = false;
    try {
      localStorage.removeItem(this.syncKey());
      dropUndos(this.data.group);
    } catch {
      /* nothing kept */
    }
    if (this.data.state) this.render();
  }

  /** "Not you? Unlink this phone": the person's ticks go with them; the next one here starts clean. */
  private resetTicks(): void {
    if (this.tickPushTimer) clearTimeout(this.tickPushTimer);
    this.tickPushTimer = null;
    this.tickPushAgain = false;
    forgetTickLink(this.data.group, true);
    dropTicks(this.data.group);
    this.ticks = null;
    this.synced = null;
    this.syncedUnkept = false;
    this.ticksUnkept = false;
    this.tokenWorks = false;
    this.tickUndo = null;
    this.tickPulled = false;
    this.forgetTouched();
    this.hideToast();
  }

  /** "This is me" on a device that doesn't know the person: with tick sync, the same one Face ID links the device. */
  private async thisIsMe(step: (text: string) => void): Promise<void> {
    if (this.tickSyncOn) return this.linkDevice(step);
    return this.knowMe(step);
  }

  /** "This is me" without the server: the person picks their passkey, and this device knows them. */
  private async knowMe(step: (text: string) => void): Promise<void> {
    const st = this.data.state;
    if (!st) throw new Error("The group isn't loaded yet. Try again in a moment.");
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
    if (!m) throw new Error(this.notMineText());
    this.dropOthersTicks(m.id);
    saveGroup(this.data.group, { view_key: this.data.viewKey, me: { member: m.id, cred } });
    this.mineBuiltFor = null;
    this.render();
  }

  private notMineText(): string {
    return this.w("That passkey isn't a member of this group. Pick the one named after you and this group.", "That passkey isn't one of the two here. Pick the one with your name.");
  }

  /** One Face ID: the person's passkey signs the server's challenge, and this device is theirs from now on: it knows
   * who they are, and keeps their ticks with their other devices. `cred`: the passkey this device knows already (the
   * Group tab's "Keep my ticks on all my devices"); without, "This is me", which still works when the server can't
   * link right now (the device then knows the person, and the ticks link another time). */
  private async linkDevice(step: (text: string) => void, cred?: string): Promise<void> {
    const st = this.data.state;
    if (!st) throw new Error("The group isn't loaded yet. Try again in a moment.");
    const problem = passkeyProblem();
    if (problem) throw new Error(problem);
    // another window of this browser may unlink the person, or sign someone else in, before the answer is here
    const who = () => {
      const g = loadGroup(this.data.group);
      return JSON.stringify([g?.me?.member, g?.me?.cred, g?.unlinked]);
    };
    const before = who();
    const same = () => {
      if (who() !== before) throw new Error("Who is signed in on this device changed meanwhile. Try again.");
    };
    step("Getting ready…");
    let challenge: string;
    try {
      challenge = await tickChallenge(this.data.group, this.data.viewKey);
    } catch (err) {
      if (cred) throw err;
      return this.knowMe(step);
    }
    step(cred ? "Use your passkey…" : "Pick your Chit passkey…");
    let sig: Awaited<ReturnType<typeof provePasskey>>;
    try {
      sig = await provePasskey("device", this.data.group, challenge, cred);
    } catch (err) {
      throw new Error(passkeyErrorMessage(err, "looking for your passkey"));
    }
    const pre = (this.data.state ?? st).members.find((x) => x.passkey?.cred === sig.cred && x.removed_seq === null);
    if (!pre) throw new Error(this.notMineText());
    step("Linking this device…");
    let got: Awaited<ReturnType<typeof tickLink>>;
    try {
      got = await tickLink(this.data.group, this.data.viewKey, challenge, sig);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) throw new Error(this.notMineText());
      if (cred) throw err;
      same();
      // the passkey just showed who this is: this device knows them; the ticks link another time
      this.dropOthersTicks(pre.id);
      saveGroup(this.data.group, { view_key: this.data.viewKey, me: { member: pre.id, cred: sig.cred } });
      this.mineBuiltFor = null;
      this.render();
      this.say("This device knows you now. Your ticks will link another time.");
      return;
    }
    same();
    if (!this.takeLink(got, sig.cred, cred !== undefined)) throw new Error(this.notMineText());
    this.mineBuiltFor = null;
    this.render();
    this.say(got.ticks ? "This device is linked. Your ticks from your other devices are here." : "This device is linked.");
  }

  /** The server took this device as the person's (an answered challenge, or an entry they just signed here): it keeps
   * its token, and its ticks join the ones kept for their other devices. `asked`: they pressed the button that keeps
   * this device's ticks. Nothing the person ticked here is ever lost by it. false: no such member. */
  private takeLink(got: LinkedDevice, cred: string, asked: boolean): boolean {
    const cur = this.data.state;
    const m = cur?.members.find((x) => x.id === got.member && x.passkey?.cred === cred && x.removed_seq === null);
    if (!cur || !m) return false;
    this.dropOthersTicks(m.id);
    const kept = loadGroup(this.data.group);
    const knew = this.me()?.member === m.id;
    this.tokenWorks = true;
    this.tickPulled = true;
    if (knew && kept?.tick_link?.member === m.id && this.loadSynced()) {
      // linked already: only the token is new, and what was agreed with the server stands
      saveGroup(this.data.group, { view_key: this.data.viewKey, tick_link: { token: got.token, member: m.id, cred } });
      void this.pullTicks(true);
      return true;
    }
    // this device's ticks are the person's own when they ticked here by hand, or asked to keep them here signed in as
    // themselves; a start the device only guessed gives way to the server's, and is never sent as theirs
    this.loadTicks(cur);
    this.syncTicks(cur);
    const shown = this.loadTicks(cur);
    const now = loadGroup(this.data.group);
    const own = this.isOwn(m.id) || (asked && knew && now?.ticked_by === undefined && !now?.ticks_guess);
    saveGroup(this.data.group, { view_key: this.data.viewKey, me: { member: m.id, cred }, tick_link: { token: got.token, member: m.id, cred }, ...(own ? { ticked_by: m.id } : {}) });
    const info = this.tickRows(cur);
    const up = (t: Ticks) => reconcile(t, info, m.id, cur.head.seq);
    const server = parseTicks(got.ticks);
    const rows = this.rowsTo(cur, shown, server);
    const here = own || knew ? up(shown) : null;
    const mine = own ? here : null;
    // nothing kept on the server yet: what this device shows its person stays as it is; one that only now learns who
    // they are starts from what the record says they confirmed
    const next = server ? (mine ? unionTicks(up(server), mine, rows, cur.head.seq) : up(server)) : (here ?? startTicks({ seen: this.seenAtStart, sealed: m.confirmed_seq ?? null, head: cur.head.seq }));
    this.ticks = next;
    this.writeTicks(next);
    this.storeSynced({ rev: got.rev, base: server }, this.loadSynced()?.off.map((u) => u.id) ?? []);
    if (server) {
      this.tickedOnce();
      this.ticksOf(m.id);
    } else if (!here) saveGroup(this.data.group, { view_key: this.data.viewKey, ticks_guess: true });
    // what the person ticked here goes up; a device that never ticked sends nothing of its own
    if (mine && (!server || ticksText(server) !== ticksText(next))) this.queuePush();
    return true;
  }

  /** On top of History, on a device that knows the person but keeps its ticks to itself: says so, and one Face ID makes
   * them the same everywhere. Built once, so a check in progress keeps its button and status through a redraw. */
  private syncLineEl: HTMLElement | null = null;
  private syncLine(): HTMLElement | null {
    if (!this.tickSyncOn || !this.me() || this.tickToken()) return (this.syncLineEl = null);
    if (this.syncLineEl) return this.syncLineEl;
    const status = statusLine();
    const go = button("Same on all my devices", "btn small", "key");
    go.addEventListener("click", () => {
      void runBusy(go, status, (step) => this.linkDevice(step, this.me()?.cred), (err) => describeError(err));
    });
    return (this.syncLineEl = h("div", "tick-sync", h("p", null, "Your ticks are only on this device."), go, status));
  }

  /** History in full colour on this device (a recap), or seen rows in grey (the default). */
  private recapMem: boolean | null = null;
  private get recap(): boolean {
    if (this.recapMem === null) {
      try {
        this.recapMem = localStorage.getItem(HISTORY_VIEW_KEY) === "colour";
      } catch {
        this.recapMem = false;
      }
    }
    return this.recapMem && this.touchedHere();
  }

  private setRecap(on: boolean): void {
    this.recapMem = on;
    try {
      localStorage.setItem(HISTORY_VIEW_KEY, on ? "colour" : "grey");
    } catch {
      /* this visit remembers it */
    }
    const st = this.data.state;
    if (st) this.renderHistory(st);
    this.say(on ? "Ticks off: every row in full colour." : "Ticks on: seen rows in grey.");
  }

  /** On History's title line once the person ticked in this group: a small "Ticks" switch, on by default. Off, every
   * row is in full colour with no tick circles (a recap); on again, seen rows go back to grey. Small, so the list never
   * moves when it appears. */
  private recapButton(): HTMLElement | null {
    if (!this.touchedHere()) return null;
    const on = !this.recap;
    const b = h(
      "button",
      { class: "tick-switch", attrs: { type: "button", role: "switch", "aria-checked": String(on), title: on ? "Hide ticks: every row in full colour" : "Show ticks: seen rows in grey" } },
      h("span", { class: "ts-track", attrs: { "aria-hidden": "true" } }, h("span", "ts-knob")),
      h("span", "ts-l", "Ticks"),
    );
    b.addEventListener("click", () => {
      const kept = document.activeElement === b; // the keyboard (or a click that focused it) is on it: it stays there
      this.setRecap(!this.recap);
      if (kept) this.historyEl.querySelector<HTMLElement>(".hist-head .tick-switch")?.focus({ preventScroll: true });
    });
    return b;
  }

  /** The Group tab, under the person's links: their ticks on all their devices (one Face ID links this one), or that
   * they are. Built once per state, so a link in progress keeps its button and status through a redraw. */
  private ticksCardEl: { key: string; el: HTMLElement } | null = null;
  private ticksCard(): HTMLElement | null {
    if (!this.tickSyncOn || !this.me()) return null;
    const linked = !!this.tickToken();
    const key = linked ? "linked" : "alone";
    if (this.ticksCardEl?.key === key) return this.ticksCardEl.el;
    let el: HTMLElement;
    if (linked) {
      el = h("div", "card ticks-card", h("p", "tc-t", "Your ticks"), h("p", "muted small", "The same on every device you linked with your passkey. Only you see them."));
    } else {
      const status = statusLine();
      const go = button("Keep my ticks on all my devices", "btn small", "key");
      go.addEventListener("click", () => {
        void runBusy(go, status, (step) => this.linkDevice(step, this.me()?.cred), (err) => describeError(err));
      });
      el = h("div", "card ticks-card", h("p", "tc-t", "Your ticks"), h("p", "muted small", "What you tick off in History is on this device only. One Face ID keeps it the same on your phone, laptop and any other device you link."), go, status);
    }
    this.ticksCardEl = { key, el };
    return el;
  }

  /** This phone's ticks, read once. A phone with none starts from what it already knew: the old "seen" mark or the
   * person's last passkey confirmation, whichever is later; with neither, everything so far counts as ticked. */
  private loadTicks(st: State): Ticks {
    if (this.ticks) return this.ticks;
    this.dropOthersTicks();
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
      saveGroup(this.data.group, { view_key: this.data.viewKey, ticks_guess: true });
      this.saveTicks(t);
    }
    this.ticks = t;
    return t;
  }

  /** Every History row as the tick logic sees it: who logged it, and whose key signed it. */
  private tickRows(st: State): TickRow[] {
    const row = (x: { seq: number; actor: string }) => ({ seq: x.seq, actor: x.actor, passkey: this.data.events[x.seq - 1]?.sig?.alg === "webauthn" });
    return [...st.entries.map(row), ...(st.cash ?? []).map(row), ...(st.assumptions ?? []).map(row)];
  }

  /** Right before a tick or an Undo writes: what another tab of this browser stored meanwhile, taken over (its
   * storage event may not have arrived yet), so the write builds on the latest state, never on an older copy. */
  private syncTicks(st: State): void {
    if (!this.ticks || this.ticksUnkept) return;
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
    const focusBack = this.editor.holdFocus(); // before the rows are drawn: drawing them moves an open form
    const me = this.me()?.member ?? null;
    const is = ticker(this.freshTicks(st, me));
    const entryOf = new Map(st.entries.map((e) => [e.seq, e]));
    // on an expense someone else added, ticked off or not (a row keeps its height when it is ticked), the person's
    // part of it: "your share 4,500.00", whoever paid (the row's line says who). Never what is left to pay or get
    // back: one row is not a balance, and "you owe" or "you get back" on it would read as still open.
    const owe = (seq: number): string | null => {
      const e = entryOf.get(seq);
      if (!me || !e || e.actor === me || e.kind !== "expense" || e.voided) return null;
      const share = e.body.owed.find((x) => x.m === me)?.amt ?? 0;
      return share > 0 ? `your share ${bare(share, e.body.currency)}` : null;
    };
    const ctx: RowCtx = { ...this.rowCtx(st, me), owe, acts: (e) => this.editor.slot(st, e) };
    // each row under the day it happened (its own date; a note has none, so the day it was written), newest day
    // first; within a day, newest logged first
    type Row = HistRow;
    const clip = (t: string) => (t.length > 40 ? `${t.slice(0, 39)}…` : t);
    const rows: Row[] = [
      ...st.entries.map((e): Row => ({ seq: e.seq, day: e.body.date, imported: e.body.imported, name: this.rowName(st, e, me), draw: () => entryRow(e, ctx) })),
      ...(st.cash ?? []).map((c): Row => ({ seq: c.seq, day: c.body.date, name: `${capital(sayName(st, c.body.member, me))} got cash`, draw: () => cashRow(c, ctx) })),
      ...(st.assumptions ?? []).map((a): Row => ({ seq: a.seq, day: localDay(new Date(a.ts)), name: a.request ? this.requestName(st, a.seq, a.said_by ?? a.actor, a.request, me) : `note “${clip(a.text)}”`, draw: () => noteRow(a, ctx) })),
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
    const alone = rows.length ? this.syncLine() : null;
    if (alone) kids.push(alone);
    if (rows.length && this.ticksUnkept) kids.push(h("p", { class: "muted small", attrs: { role: "status" } }, "This browser isn't keeping your ticks: its storage is full or turned off."));
    // a new group: the same start as Balances had (add the first expense), never a blank list
    if (!st.entries.length) kids.push(this.firstRun(me));
    if (list.length) {
      const box = h("div", "slips");
      let rowsOf: HTMLElement | null = null;
      let dayOf = "";
      const drawLine = !this.recap && line.at > 0 && line.at < units.length;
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
    focusBack();
    this.historyEl.classList.toggle("untouched", !this.touchedHere()); // no grey before the person's first tick in this group
    this.historyEl.classList.toggle("recap", this.recap); // all in colour, no ticks: a recap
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
    if (this.recap) return h("div", { class: "trow", attrs: { "data-seq": String(seq) } }, el);
    const w = h("div", { class: `trow${ticked ? " ticked" : ""}`, attrs: { "data-seq": String(seq) } });
    // ticked: nothing of its own to show (grey, under the line, says it); screen readers still hear it
    if (ticked) el.querySelector("summary")?.appendChild(h("span", "sr", " · ticked off"));
    else {
      const b = h(
        "button",
        { class: "tick", attrs: { type: "button", "aria-label": `Tick off until ${label}`, title: this.tickToken() ? "Seen until here? Tick it off. Only you see it." : "Seen until here? Tick it off. Only on this phone, nobody else sees it." } },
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
    const recap = this.recapButton();
    if (this.recap || !n) return [h("div", "hist-head", title, recap)];
    const all = h("button", { class: "btn tick-all", attrs: { type: "button" } }, pencilTick("ta-tick"), h("span", "label", `Tick off all ${n}`));
    all.addEventListener("click", () => this.tickAllNow());
    const out: Node[] = [h("div", "hist-head has-ticks", title, recap ? h("div", "hh-actions", recap, all) : all)];
    // first use on this phone only: one quiet line, gone for good after the first tick
    this.hintThisVisit ??= !this.hasTicked();
    if (this.hintThisVisit) out.push(h("p", "tick-hint", "Tap a circle: seen from here down. Only you see it."));
    if (line.below) {
      const text = line.above ? `${line.below} of them further down` : line.below === 1 ? "It's further down" : "They're further down";
      const further = h("button", { class: "linkish further", attrs: { type: "button" } }, h("span", null, text), icon("chevron", "icon sm"));
      further.addEventListener("click", () => this.jumpFurther());
      out.push(h("p", "tick-further", further));
    }
    return out;
  }

  private seenLineEl(): HTMLElement {
    // between two rows, in a gap of its own, so it never sits on a card's edge
    return h("p", "seen-line", h("span", "seen-tab", pencilTick("seen-tick"), h("span", "seen-l", "You've seen up to here")), pencilLine());
  }

  /** the first-use line stays for the visit it was shown in: taking it away on the first tick would move the list */
  private hintThisVisit: boolean | null = null;
  private tickedOnceMem = false;
  /** the person ticked in this group (web/ticks.ts tickedInGroup); once true, it stays so for this page, until the
   * ticks here stop being theirs (Unlink, someone else signed in, either in another tab too): forgetTouched */
  private touchedMem = false;
  private touchedHere(): boolean {
    if (this.touchedMem) return true;
    this.touchedMem = tickedInGroup(loadGroup(this.data.group));
    return this.touchedMem;
  }
  /** The ticks here are no longer the person's: nothing is grey and there is no switch until whoever is here ticks. */
  private forgetTouched(): void {
    this.touchedMem = false;
    this.historyEl.classList.add("untouched");
  }
  private hasTicked(): boolean {
    if (this.tickedOnceMem) return true;
    try {
      this.tickedOnceMem = localStorage.getItem(TICKED_ONCE_KEY) === "1";
    } catch {
      /* no storage: the line shows until the first tick of this visit */
    }
    return this.tickedOnceMem;
  }
  /** The person ticked here by hand: this device's ticks are theirs (kept, with the server's, when it links for them). */
  private ownTicks(): void {
    const who = this.me()?.member ?? "";
    const by = loadGroup(this.data.group)?.ticked_by;
    // a visitor's tap on ticks a member made here keeps them that member's (never anyone's to take with "This is me")
    if (by === who || (who === "" && by)) return;
    saveGroup(this.data.group, { view_key: this.data.viewKey, ticked_by: who });
  }
  private tickedOnce(): void {
    this.tickedOnceMem = true;
    this.touchedMem = true;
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
    this.noteTicked(seqs);
    this.tickUndo = { seqs, back };
    this.tickedOnce();
    this.ownTicks();
    this.settling = new Set(seqs);
    this.focusAfter = focus;
    this.showToast(`Ticked off ${seqs.length}`);
    this.still(back, () => this.renderHistory(st));
    this.say(`Ticked off ${plural(seqs.length, "row", "rows")}. ${this.tickToken() ? "Only you see them." : "Only on this phone."}`);
  }

  /** Draw again with the list standing still: one row stays exactly where it was on screen, whatever came or went
   * above it (a row, the seen line and its gap). Which row: the one tapped (`seq`, the finger is on it); "all", the
   * first one on screen ("Tick off all", over the list); "view", the one nearest the middle of the screen, where the
   * eyes most likely are when the change comes from elsewhere (another tab, another device, a new row in the record),
   * else the next nearest that is still there after (a row can drop off the first page).
   *
   * "view" keeps nothing when the person isn't reading History (the middle of the screen is off it: the header, the
   * balances, History on another tab) or hasn't scrolled at all: there, as browsers do, what comes in pushes the page
   * down, and the top of the page stays. On a wide screen History is the column kept still.
   *
   * At the foot of the page there is nothing more to scroll down to: the room is made under the page (roomFor). At
   * the very top there is no such way: a row under a line that went away (an Undo near the top) moves up by what the
   * page can't scroll back, 32 px at most. Rows on screen on the other side of a line that moved move by its gap:
   * only one row can stay put. */
  private still(seq: number | "all" | "view", draw: () => void): void {
    const rows = () => [...this.historyEl.querySelectorAll<HTMLElement>(".trow")];
    const vh = window.innerHeight;
    const box = (w: HTMLElement) => w.getBoundingClientRect();
    // a row inside an opened run of imports has the run's own seq when it is its first: told apart by where it sits
    const key = (w: HTMLElement) => `${w.dataset.seq}${w.parentElement?.closest(".trow") ? "/in" : ""}`;
    let refs: HTMLElement[];
    if (seq === "all" || seq === "view") {
      const onScreen = rows().filter((w) => {
        const r = box(w);
        return r.height > 0 && r.bottom > 0 && r.top < vh;
      });
      const hist = box(this.historyEl);
      const reading = window.scrollY > 0 && hist.top <= vh / 2 && hist.bottom >= vh / 2;
      const mid = (w: HTMLElement) => Math.abs((box(w).top + box(w).bottom) / 2 - vh / 2);
      refs = seq === "all" ? onScreen : reading ? onScreen.sort((a, b) => mid(a) - mid(b)) : [];
    } else refs = rows().filter((w) => w.dataset.seq === String(seq)).slice(0, 1);
    const tops = new Map(refs.map((w) => [w, box(w).top]));
    draw();
    const after = new Map<string, HTMLElement>();
    for (const w of rows()) if (!after.has(key(w))) after.set(key(w), w);
    const ref = refs.find((w) => after.has(key(w)));
    if (!ref) return;
    const moved = box(after.get(key(ref))!).top - tops.get(ref)!;
    if (Math.abs(moved) < 1) return;
    if (moved > 0) this.roomFor(moved);
    window.scrollBy({ top: moved, behavior: "instant" });
  }

  /** Room under the page for still(): enough to scroll `down` further. Added at the foot of the page, and taken away
   * again as soon as that moves nothing on screen: once the page is scrolled back up by at least as much (roomGone). */
  private readonly roomEl = h("div", { class: "still-room", attrs: { "aria-hidden": "true", hidden: "" } });
  private roomWatched = false;
  private roomFor(down: number): void {
    const vh = window.innerHeight;
    const left = () => document.documentElement.scrollHeight - vh - window.scrollY;
    if (left() >= down) return;
    const room = this.roomEl;
    const had = room.hidden ? 0 : room.offsetHeight;
    room.hidden = false;
    // first more than enough (on a page shorter than the screen, part of it only fills the screen), then cut to fit
    const big = had + Math.ceil(down) + vh;
    room.style.height = `${big}px`;
    room.style.height = `${Math.max(0, big - Math.floor(left() - down))}px`;
    if (this.roomWatched) return;
    this.roomWatched = true;
    window.addEventListener("scroll", this.roomGone, { passive: true });
  }
  /** The room goes when the page, without it, still reaches where it is scrolled to: nothing on screen moves then. */
  private readonly roomGone = (): void => {
    const room = this.roomEl;
    if (room.hidden) return;
    if (window.scrollY > document.documentElement.scrollHeight - room.offsetHeight - window.innerHeight) return;
    room.hidden = true;
    room.style.height = "";
    window.removeEventListener("scroll", this.roomGone);
    this.roomWatched = false;
  };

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
    this.noteUndo(u.seqs);
    this.hideToast();
    this.settling = null;
    this.focusAfter = u.back;
    this.still(u.back, () => this.renderHistory(st));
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

  /** Right after History is drawn: the rows just ticked fade to grey together (on screen only, SETTLE_MS,
   * none under reduced motion); the focus goes where the tap left it. */
  private afterHistory(): void {
    this.flashAgain();
    const settle = this.settling;
    this.settling = null;
    if (settle?.size && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const vh = window.innerHeight;
      const on = [...this.historyEl.querySelectorAll<HTMLElement>(".trow.ticked")].filter((w) => {
        if (!settle.has(Number(w.dataset.seq))) return false;
        const r = w.getBoundingClientRect();
        return r.height > 0 && r.bottom > 0 && r.top < vh;
      });
      for (const w of on) w.classList.add("settle");
      this.historyEl.querySelector(".seen-line")?.classList.add("draw");
      window.setTimeout(() => {
        for (const w of on) w.classList.remove("settle");
      }, SETTLE_MS + 120);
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
    // a device that keeps its ticks to itself says so (the line on top of History makes them the same everywhere)
    replaceKids(this.toastSub, this.tickSyncOn && this.me() && !this.tickToken() ? "Only on this device so far" : "Only you see your ticks");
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
        if (!isCurrency(cur) && !this.currencies(this.data.state!).includes(cur)) {
          p.input.setAttribute("aria-invalid", "true");
          p.input.focus();
          throw new Error(/^[A-Z]{3}$/.test(cur) ? `${cur} is not a currency. Check the code, like CLP or EUR.` : "Pick a currency, or type its 3-letter code, like CLP.");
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

  // ---------------------------------------------------------------- archiving

  /**
   * Everyone is square: nobody owes anybody, in each currency as paid, or in the main currency with every entry in it
   * (a trip paid back in another currency than it was spent in). Parties count as one, as on Settle up.
   */
  private allSettled(st: State): boolean {
    const all = balances(st);
    if (Object.keys(all).every((c) => !this.card(st, c, all[c]!).transfers.length)) return true;
    const main = this.mainCur(st);
    if (!main) return false;
    try {
      this.fetchDays(marketDays(st.entries, main));
      const cv = viewIn(st, main, {}, this.dayLookup);
      if (!allConverted(cv) || Object.keys(cv.unconverted).length) return false;
      return !this.card(st, main, cv.net, { conv: true }).transfers.length;
    } catch {
      return false;
    }
  }

  /** It looks over: something was spent, somebody paid somebody back, and now nobody owes anybody. Not a group whose
   * expenses merely cancel out, or one person's own costs: those never needed settling. */
  private looksOver(st: State): boolean {
    const live = st.entries.filter((e) => !e.voided);
    return live.some((e) => e.kind === "expense") && live.some((e) => e.kind === "payment") && this.allSettled(st);
  }

  /** "Not yet" on the suggestion, at this head: it comes back only once something new is logged and all is square again */
  private archLaterKey(): string {
    return `chit:arch-later:${this.data.group}`;
  }
  private archLater(): number {
    try {
      return Number(localStorage.getItem(this.archLaterKey()) ?? 0) || 0;
    } catch {
      return 0;
    }
  }

  /** The suggestion (History, Balances), the archived line, the Group tab's card; and the home list's memo. */
  private renderArchive(st: State): void {
    const kept = loadGroup(this.data.group);
    // only from the newest record this phone has seen: an older tab still open must not put back an old answer
    if (kept && st.head.seq >= (kept.head?.seq ?? 0) && kept.archived !== st.archived?.seq) saveGroup(this.data.group, { view_key: this.data.viewKey, archived: st.archived?.seq });
    if (this.tabUi) {
      replaceKids(this.archEl);
      replaceKids(this.archRowEl);
      return;
    }
    const me = this.me()?.member ?? null;
    const can = this.archiveOn && me !== null && this.data.ok;
    const a = st.archived;
    const since = a ? `${fmtDay(localDay(new Date(a.ts)))}, by ${sayName(st, a.actor, me)}` : "";
    if (a) {
      const reopen = can ? h("button", { class: "linkish small", attrs: { type: "button" } }, "Reopen") : null;
      reopen?.addEventListener("click", () => this.setArchive("off", reopen, this.archStatus));
      replaceKids(
        this.archEl,
        h(
          "div",
          { class: "card arch-card is-archived", attrs: { role: "status" } },
          h("p", "arch-t", icon("archive", "icon"), h("span", null, "Archived")),
          h("p", "arch-sub", `${since}. Everything stays readable, and a new entry or fix reopens it.`),
          reopen ? h("div", "arch-row", reopen) : null,
          this.archStatus,
        ),
      );
    } else if (can && this.looksOver(st) && this.archLater() < st.head.seq) {
      const yes = button("Archive", "btn primary", "archive");
      yes.addEventListener("click", () => this.setArchive("on", yes, this.archStatus));
      const later = h("button", { class: "linkish small", attrs: { type: "button" } }, "Not yet");
      later.addEventListener("click", () => {
        try {
          localStorage.setItem(this.archLaterKey(), String(st.head.seq));
        } catch {
          // private mode: it shows again next time
        }
        replaceKids(this.archEl);
      });
      replaceKids(
        this.archEl,
        h(
          "div",
          { class: "card arch-card", attrs: { "aria-labelledby": "arch-t" } },
          h("p", { class: "arch-t", attrs: { id: "arch-t" } }, icon("check", "icon"), h("span", null, "All settled up")),
          h("p", "arch-sub", `Is ${st.name} over? Archive it: it moves under Archived on everyone's home page. Nothing is deleted.`),
          h("div", "arch-row", yes, later),
          this.archStatus,
        ),
      );
    } else if (this.archStatus.classList.contains("ok")) {
      // just reopened from here: the line that says so stays for this visit
      replaceKids(this.archEl, h("div", "card arch-card", this.archStatus));
    } else {
      replaceKids(this.archEl);
    }
    this.renderArchiveCard(st, can, since);
  }

  /** The Group tab: "Archive this group" (a confirm first), or, archived, since when and Reopen. */
  private renderArchiveCard(st: State, can: boolean, since: string): void {
    if (!st.archived && !can) {
      replaceKids(this.archRowEl);
      return;
    }
    let body: Kid[];
    if (st.archived) {
      const reopen = can ? button("Reopen with my passkey", "btn", "key") : null;
      reopen?.addEventListener("click", () => this.setArchive("off", reopen, this.archRowStatus));
      body = [h("p", "arch-t", icon("archive", "icon"), h("span", null, "Archived")), h("p", "arch-sub", `${since}. Everything stays readable, and a new entry or fix reopens it.`), reopen, this.archRowStatus];
    } else if (this.archConfirm) {
      const go = button("Archive with my passkey", "btn primary", "key");
      go.addEventListener("click", () => this.setArchive("on", go, this.archRowStatus));
      const cancel = button("Cancel", "btn");
      cancel.addEventListener("click", () => {
        if (go.getAttribute("aria-busy") === "true") return;
        this.archConfirm = false;
        setStatus(this.archRowStatus, "", "");
        this.renderArchiveCard(st, can, since);
        this.archRowEl.querySelector<HTMLElement>(".arch-open")?.focus();
      });
      body = [
        h("p", "arch-t", h("span", null, `Archive ${st.name}?`)),
        h("p", "arch-sub", "It moves under Archived on everyone's home page. Nothing is deleted, and a new entry or fix reopens it."),
        !st.entries.some((e) => !e.voided) || this.allSettled(st) ? null : h("p", "arch-warn", icon("warn", "icon sm"), h("span", null, "Not everyone is square yet.")),
        h("div", "arch-btns", go, cancel),
        this.archRowStatus,
      ];
    } else {
      const open = button("Archive this group", "btn small arch-open", "archive");
      open.addEventListener("click", () => {
        this.archConfirm = true;
        setStatus(this.archRowStatus, "", "");
        this.renderArchiveCard(st, can, since);
        this.archRowEl.querySelector<HTMLElement>(".arch-btns .btn.primary")?.focus();
      });
      body = [h("p", "arch-sub", `When ${st.name} is over. Nothing is deleted, and a new entry or fix reopens it.`), open, this.archRowStatus];
    }
    replaceKids(this.archRowEl, h("h3", null, "Archive"), h("div", "card arch-box", ...body));
  }

  /** Sign the note that archives ("on") or reopens ("off") the group; one passkey tap. */
  private setArchive(to: "on" | "off", btn: HTMLButtonElement, status: HTMLElement): void {
    void runBusy(
      btn,
      status,
      async (step) => {
        await this.sign((s) => {
          if (to === "on" && s.archived) throw new Error("It's archived already.");
          if (to === "off" && !s.archived) throw new Error("It's open already.");
          const text = to === "on" ? (this.looksOver(s) ? "Archived: all settled." : "Archived.") : "Reopened.";
          return { type: "assumption", body: { text, archive: to } };
        }, step);
        this.archConfirm = false;
        const st = this.data.state;
        // reopened on purpose: the suggestion stays away until something new is logged
        if (to === "off" && st) {
          try {
            localStorage.setItem(this.archLaterKey(), String(st.head.seq));
          } catch {
            // private mode
          }
        }
        // the line first, so the redraw keeps it where it belongs (the archived card, or the "open again" line)
        setStatus(status, "ok", to === "on" ? `Archived. ${st?.name ?? "The group"} is under Archived on the home page now.` : "Open again.");
        this.render();
      },
      (err) => describeError(err),
    );
  }

  // ---------------------------------------------------------------- ways to pay (PAY_TO_WRITES)

  /** The ways a payee takes, as pay-sheet chips: a member's own list, or every list of a party's members. */
  private payWaysOf(st: State, to: string): PayPick[] {
    const out: PayPick[] = [];
    for (const id of to.split("+")) {
      const m = st.members.find((x) => x.id === id);
      m?.pay_to?.ways.forEach((way, i) => out.push({ key: `${id}:${i}`, member: id, way }));
    }
    return out;
  }

  /** A way picked on the sheet: it is who gets the payment (on a party's row too), and the note it suggests. */
  private pickWay(p: PayConfirm, w: PayPick): void {
    if (!p.sheet) return;
    p.sheet.picked = w;
    p.pick.to = w.member;
    p.sheet.note.value = payNote(w.way);
    p.sheet.tx.value = "";
  }

  /** The pay sheet inside a Settle up row: the payee's ways as chips, the picked one's details to copy (nothing is sent
   * from here: the person pays in their own app), then Mark paid. */
  private paySheet(st: State, p: PayConfirm, t: Transfer, cur: Currency, me: MemberId): HTMLElement {
    const sheet = p.sheet!;
    const ways = this.payWaysOf(st, t.to);
    // the list changed under the open sheet (a newer record came in): the pick goes with it
    if (sheet.picked && !ways.some((w) => w.key === sheet.picked!.key && canonical(w.way) === canonical(sheet.picked!.way))) sheet.picked = null;
    const party = isParty(t.to);
    const chips = ways.map((w) => {
      const b = h(
        "button",
        { class: "t-way", attrs: { type: "button", "data-way": w.key, "data-kind": w.way.kind, "aria-pressed": String(sheet.picked?.key === w.key) } },
        h("span", null, party ? `${nameOf(st, w.member)} · ${wayLabel(w.way)}` : wayLabel(w.way)),
      );
      b.addEventListener("click", () => {
        if (payBusy(p)) return;
        this.pickWay(p, w);
        this.redrawMoney();
        p.li?.querySelector<HTMLElement>(`.t-way[data-way="${CSS.escape(w.key)}"]`)?.focus();
      });
      return b;
    });
    const mark = button("Mark paid", "btn t-save");
    mark.disabled = !sheet.picked;
    mark.addEventListener("click", () => {
      if (!sheet.picked || payBusy(p)) return;
      sheet.marking = true;
      if (!payBusy(p)) p.save.disabled = !p.pick.from || !p.pick.to;
      this.redrawMoney();
      p.save.focus();
    });
    return h(
      "div",
      { class: "t-confirm t-sheet", attrs: { role: "group", "aria-label": `Pay ${nameOf(st, t.to)}` } },
      h("p", "t-q", `Pay ${sayName(st, t.to, me)} `, h("span", "amt-txt", money(t.amount, cur))),
      h("div", { class: "t-way-chips", attrs: { role: "group", "aria-label": "How to pay" } }, ...chips),
      sheet.picked
        ? this.wayDetail(st, sheet.picked, t, cur)
        : h("p", "t-hint", ways.length ? "Pick one. Copy the details into your bank or wallet app, then mark it paid here." : `${capital(sayName(st, t.to, me))} lists no ways to be paid now. Ask, or close this and use Mark paid.`),
      h("div", "t-btns", mark, p.cancel),
      p.status,
    );
  }

  /** One way, to copy from: the value in full with Copy, who signed it and when, and a word if it changed lately. */
  private wayDetail(st: State, w: PayPick, t: Transfer, cur: Currency, cryptoLine?: string): HTMLElement {
    const m = st.members.find((x) => x.id === w.member);
    const name = nameOf(st, w.member);
    const copy = (label: string, text: string) => copyButton(() => text, label, "btn t-copy");
    const rows: Kid[] = [];
    const way = w.way;
    if (way.kind === "revolut") {
      const open = h("a", { class: "btn t-copy t-open", attrs: { href: `https://revolut.me/${encodeURIComponent(way.handle)}`, target: "_blank", rel: "noopener noreferrer" } }, "Open Revolut");
      rows.push(h("p", "t-val mono", `@${way.handle}`), h("div", "t-copies", copy("Copy", `@${way.handle}`), open));
    } else if (way.kind === "iban") {
      rows.push(
        h("p", "t-val mono t-iban", ibanGrouped(way.iban)),
        h("p", "t-val t-holder", way.name),
        way.bic ? h("p", "t-val mono t-bic", `BIC ${way.bic}`) : null,
        h("div", "t-copies", copy("Copy IBAN", way.iban), copy("Copy name", way.name), way.bic ? copy("Copy BIC", way.bic) : null),
      );
    } else {
      rows.push(
        h("p", "t-net", `${wayLabel(way)}: send on ${netName(way.network)} only.`),
        h("p", "t-val mono t-addr", way.address),
        h("div", "t-copies", copy("Copy address", way.address)),
        h("p", "t-auto", cryptoLine ?? this.cryptoAmount(way, t, cur)),
      );
    }
    const p = m?.pay_to;
    const day = p ? fmtDay(localDay(new Date(p.ts))) : "";
    const lately = !!p?.changed && Date.now() - Date.parse(p.ts) < CHANGED_WARN_DAYS * DAY_MS;
    return h(
      "div",
      { class: "t-detail", attrs: { "data-kind": way.kind } },
      ...rows,
      h("p", "t-signed", icon("key", "icon xs"), h("span", null, `Signed by ${name}'s passkey · set ${day}`)),
      lately ? h("p", "t-changed", icon("warn", "icon xs"), h("span", null, `Changed on ${day}: if you didn't expect it, check with ${name} before sending.`)) : null,
    );
  }

  /** What to send in crypto: USDC is dollars (the debt at today's market rate into USD, unless it is in USD).
   * No rate: says so, and the amount as owed. */
  private cryptoAmount(way: CryptoWay, t: Transfer, cur: Currency): string {
    const token = way.token;
    const into = token === "USDC" ? "USD" : token;
    if (cur === into) return `Amount: ${bare(t.amount, cur)} ${token}`;
    const today = localDay(new Date());
    const table = this.dayLookup(today);
    if (table === undefined) this.fetchDays([today]);
    const rate = marketRate(table, cur, into);
    if (!rate) return `No market rate here right now: owed ${money(t.amount, cur)}, in ${token} at today's rate.`;
    try {
      return `≈ ${bare(convertMinor(t.amount, cur, into, rate), into)} ${token} at today's rate`;
    } catch {
      return `Owed: ${money(t.amount, cur)}, in ${token} at today's rate.`;
    }
  }

  /** The Group tab's "Ways to pay me", for the person signed in here with their passkey: their list, Remove, Add a way
   * (checked here by the record's own rules before any passkey prompt), and one passkey check for the whole list. */
  private renderPayTo(st: State): void {
    const me = this.me()?.member ?? null;
    const m = me ? st.members.find((x) => x.id === me) : undefined;
    if (!this.payToOn || !m || !this.data.ok) {
      replaceKids(this.payToEl);
      return;
    }
    const f = (this.ptForm ??= this.buildPayTo());
    const saved = m.pay_to?.ways ?? [];
    if (!f.dirty && f.save.getAttribute("aria-busy") !== "true") f.draft = saved.map((w) => ({ ...w }));
    const rows = f.draft.map((w, i) => {
      const remove = h("button", { class: "linkish small pt-remove", attrs: { type: "button", "aria-label": `Remove ${wayLabel(w)}` } }, "Remove");
      remove.addEventListener("click", () => {
        if (f.save.getAttribute("aria-busy") === "true") return;
        f.draft.splice(i, 1);
        f.dirty = canonical(f.draft) !== canonical(saved);
        setStatus(f.status, "", "");
        this.renderPayTo(st);
        this.payToEl.querySelector<HTMLElement>(".pt-remove, .pt-open")?.focus();
      });
      return h(
        "li",
        { class: "pt-way", attrs: { "data-kind": w.kind } },
        h(
          "div",
          "pt-main",
          h("p", "pt-what", wayLabel(w)),
          h("p", "pt-val mono", w.kind === "crypto" ? w.address : wayValue(w)),
          w.kind === "iban" ? h("p", "pt-holder", w.name, w.bic ? ` · BIC ${w.bic}` : "") : null,
        ),
        remove,
      );
    });
    const list = rows.length ? h("ul", "pt-list", ...rows) : h("p", "pt-none", "None yet. Add how people can pay you back.");
    let tail: Kid[];
    if (f.adding) {
      tail = [this.payToAdd(f)];
    } else {
      const open = button("Add a way", "btn small pt-open", "plus");
      open.disabled = f.draft.length >= MAX_WAYS;
      open.addEventListener("click", () => {
        f.adding = true;
        setStatus(f.addStatus, "", "");
        this.renderPayTo(st);
        this.payToEl.querySelector<HTMLElement>(`.pt-kind[aria-pressed="true"]`)?.focus();
      });
      tail = [open, f.draft.length >= MAX_WAYS ? h("p", "hint", `At most ${MAX_WAYS}.`) : null];
    }
    const undo = h("button", { class: "linkish small", attrs: { type: "button" } }, "Undo changes");
    undo.addEventListener("click", () => {
      if (f.save.getAttribute("aria-busy") === "true") return;
      f.dirty = false;
      f.adding = false;
      setStatus(f.status, "", "");
      this.renderPayTo(st);
    });
    replaceKids(
      this.payToEl,
      h("h3", null, "Ways to pay me"),
      h(
        "div",
        "card pt-card",
        h("p", "pt-sub", `${this.w("Everyone in the group sees these.", "You both see these.")} Only your passkey can change them.`),
        // the same list everywhere: the start page saves it to every group and tab ticked there (web/ways-all.ts)
        listAll().length > 1 ? h("p", "pt-all", h("a", { attrs: { href: "/#ways" } }, this.w("Set them for all your groups and tabs at once", "Set them everywhere at once")), " on the start page.") : null,
        list,
        ...tail,
        f.dirty ? h("div", "pt-btns", f.save, undo) : null,
        f.status,
      ),
    );
  }

  /** The controls, made once: the fields of every kind, Add, Save, and the two status lines. */
  private buildPayTo(): PayToForm {
    const input = (id: string, o: Record<string, string> = {}) =>
      h("input", { class: "input pt-in", attrs: { id, type: "text", autocomplete: "off", autocapitalize: "off", spellcheck: "false", ...o } });
    const f: PayToForm = {
      draft: [],
      dirty: false,
      adding: false,
      kind: "revolut",
      handle: input("pt-handle", { placeholder: "@yourtag", maxlength: "60" }),
      iban: input("pt-iban", { placeholder: "DE89 3704 0044 0532 0130 00", maxlength: "50", autocapitalize: "characters" }),
      name: input("pt-name", { placeholder: "Name on the account", maxlength: "70", autocapitalize: "words", autocomplete: "name" }),
      bic: input("pt-bic", { placeholder: "Optional", maxlength: "11", autocapitalize: "characters" }),
      address: input("pt-address", { maxlength: "120" }),
      add: button("Add", "btn primary small pt-add"),
      save: button("Save with my passkey", "btn primary pt-save", "key"),
      addStatus: statusLine(),
      status: statusLine(),
    };
    for (const el of [f.handle, f.iban, f.name, f.bic, f.address]) {
      el.addEventListener("input", () => {
        el.removeAttribute("aria-invalid");
        setStatus(f.addStatus, "", "");
      });
      el.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.isComposing) {
          ev.preventDefault();
          f.add.click();
        }
      });
    }
    f.add.addEventListener("click", () => this.addWay(f));
    f.save.addEventListener("click", () => this.savePayTo(f));
    return f;
  }

  /** "Add a way": the kind, its fields, Add and Cancel. */
  private payToAdd(f: PayToForm): HTMLElement {
    const kinds = WAY_KINDS.map((k) => {
      const b = h("button", { class: "pt-kind", attrs: { type: "button", "data-kind": k.id, "aria-pressed": String(f.kind === k.id) } }, k.label);
      b.addEventListener("click", () => {
        f.kind = k.id;
        setStatus(f.addStatus, "", "");
        if (this.data.state) this.renderPayTo(this.data.state);
        this.payToEl.querySelector<HTMLElement>(`.pt-kind[data-kind="${CSS.escape(k.id)}"]`)?.focus();
      });
      return b;
    });
    const field = (label: string, el: HTMLInputElement, hint?: string) =>
      h("label", { class: "field pt-field", attrs: { for: el.id } }, h("span", null, label), el, hint ? h("span", "hint", hint) : null);
    const pair = PAY_PAIRS.find((p) => p.id === f.kind);
    let fields: Kid[];
    if (f.kind === "revolut") fields = [field("Revolut tag", f.handle, "Your @tag, from your Revolut profile.")];
    else if (f.kind === "iban") fields = [field("IBAN", f.iban), field("Account holder", f.name), field("BIC (optional)", f.bic)];
    else {
      f.address.placeholder = pair?.network === "solana" ? "Your Solana address" : "0x…";
      fields = [field(`Address on ${netName(pair?.network ?? "")}`, f.address, `Only ${pair?.label ?? ""}: money sent on another network can be lost.`)];
    }
    const cancel = button("Cancel", "btn small quiet");
    cancel.addEventListener("click", () => {
      f.adding = false;
      setStatus(f.addStatus, "", "");
      if (this.data.state) this.renderPayTo(this.data.state);
      this.payToEl.querySelector<HTMLElement>(".pt-open")?.focus();
    });
    return h(
      "div",
      { class: "pt-add-box", attrs: { role: "group", "aria-label": "Add a way to pay you" } },
      h("div", { class: "pt-kinds", attrs: { role: "group", "aria-label": "Kind" } }, ...kinds),
      ...fields,
      h("div", "pt-add-btns", f.add, cancel),
      f.addStatus,
    );
  }

  /** Add the typed way to the draft, checked by the record's own rules (core/payto.ts): nothing wrong reaches a
   * passkey prompt. */
  private addWay(f: PayToForm): void {
    let way: PayWay;
    let field: HTMLInputElement;
    if (f.kind === "revolut") {
      way = { kind: "revolut", handle: revolutHandle(f.handle.value) };
      field = f.handle;
    } else if (f.kind === "iban") {
      const bic = ibanCompact(f.bic.value);
      way = { kind: "iban", iban: ibanCompact(f.iban.value), name: cleanInput(f.name.value, true), ...(bic ? { bic } : {}) };
      field = f.iban;
    } else {
      const pair = PAY_PAIRS.find((p) => p.id === f.kind)!;
      way = { kind: "crypto", network: pair.network, token: pair.token, address: f.address.value.trim() };
      field = f.address;
    }
    const problem = wayProblem(way);
    if (problem) {
      // which field: the name and the BIC have their own words
      const bad = /^name\b/.test(problem) ? f.name : /^bic\b/.test(problem) ? f.bic : field;
      bad.setAttribute("aria-invalid", "true");
      setStatus(f.addStatus, "error", `${wayText(problem)}.`);
      bad.focus();
      return;
    }
    if (f.draft.length >= MAX_WAYS) {
      setStatus(f.addStatus, "error", `At most ${MAX_WAYS} ways.`);
      return;
    }
    try {
      checkWays([...f.draft, way]);
    } catch {
      setStatus(f.addStatus, "error", "That one is on the list already.");
      return;
    }
    f.draft.push(way);
    f.dirty = true;
    f.adding = false;
    for (const el of [f.handle, f.iban, f.name, f.bic, f.address]) el.value = "";
    setStatus(f.addStatus, "", "");
    setStatus(f.status, "", "");
    if (this.data.state) this.renderPayTo(this.data.state);
    this.payToEl.querySelector<HTMLElement>(".pt-save")?.focus();
  }

  /** Sign the whole list (`pay_to`, passkey-only): one passkey check. */
  private savePayTo(f: PayToForm): void {
    const ways = f.draft.map((w) => ({ ...w }));
    void runBusy(
      f.save,
      f.status,
      async (step) => {
        await this.sign((st) => {
          const now = st.members.find((x) => x.id === this.me()?.member)?.pay_to?.ways ?? [];
          if (canonical(checkWays(ways)) === canonical(now)) throw new Error("Nothing changed: these are your ways to be paid already.");
          return { type: "pay_to", body: { ways } };
        }, step);
        f.dirty = false;
        setStatus(f.status, "ok", ways.length ? `Saved. ${this.w("Everyone in the group", "You both")} can see how to pay you now.` : "Saved: no ways to pay you listed now.");
        this.render();
      },
      (err) => describeError(err),
    );
  }

  /** For a week after someone changed how to pay them, everyone else sees one line on History and Balances, until
   * they tap Got it (kept on this phone, per change). */
  private renderPayStrip(st: State): void {
    const me = this.me()?.member ?? null;
    const seen = this.paySeen();
    const now = Date.now();
    const changed = st.members.filter((m: Member) => {
      const p = m.pay_to;
      return m.id !== me && m.removed_seq === null && !!p?.changed && p.ways.length > 0 && now - Date.parse(p.ts) < CHANGE_STRIP_DAYS * DAY_MS && seen[m.id] !== p.seq;
    });
    replaceKids(
      this.payStripEl,
      ...changed.map((m) => {
        const p = m.pay_to!;
        const got = h("button", { class: "linkish small", attrs: { type: "button" } }, "Got it");
        got.addEventListener("click", () => {
          try {
            localStorage.setItem(PAY_SEEN_KEY + this.data.group, JSON.stringify({ ...this.paySeen(), [m.id]: p.seq }));
          } catch {
            // private mode: it shows again next time
          }
          if (this.data.state) this.renderPayStrip(this.data.state);
        });
        return h(
          "div",
          { class: "card pt-strip", attrs: { role: "status", "data-m": m.id } },
          icon("info", "icon"),
          h("p", "pt-strip-t", `${m.name} changed their payment details on ${fmtDay(localDay(new Date(p.ts)))}, signed by their passkey. Check with ${m.name} before sending money.`),
          got,
        );
      }),
    );
  }

  // ---------------------------------------------------------------- payment requests (REQUEST_WRITES)

  /** "Ana asked Ben + Cy to pay", "You withdrew the payment request to Ben": a request's row name in History (with
   * the parties as they were when it was asked). */
  private requestName(st: State, seq: number, by: MemberId, r: { from: MemberId; cancel?: "yes" }, me: MemberId | null): string {
    const them = sayName(st, sideAt(st, r.from, seq), me);
    return r.cancel ? `${capital(sayName(st, by, me))} withdrew the payment request to ${them}` : `${capital(sayName(st, by, me))} asked ${them} to pay`;
  }

  /**
   * On a Settle up row someone owes me (or my party): "Ask to pay", or, while a request is open, "Asked · 19 Dec"
   * (which opens Remind and Withdraw). Once per pair of sides: in Each currency, or Per person, the same pair can have
   * several rows. Never between two people who settle as one, and never on a closed tab. True when this row holds the
   * open confirm.
   */
  private askRow(st: State, li: HTMLElement, t: Transfer, me: MemberId, shown: Set<string>): boolean {
    if (st.closed || !hasMe(t.to, me) || hasMe(t.from, me)) return false;
    // the member the request names: on a party's row, the first of them still in the group (the party is asked as one)
    const from = t.from.split("+").find((m) => st.members.some((x) => x.id === m && x.removed_seq === null));
    if (!from || sameSide(st, from, me)) return false;
    const side = sideKey(st, from);
    const pair = `${side}>${sideKey(st, me)}`;
    if (shown.has(pair)) return false;
    shown.add(pair);
    const open = requestBetween(st, me, from);
    // a new ask only when that side owes mine as Settle up counts it (parties together): Per person can show a row
    // that the parties net away
    if (!open && !owedNow(st, from, me, this.dayLookup).rows.length) return false;
    const a = this.ask?.pair === pair ? this.ask : null;
    const btn = h(
      "button",
      { class: `t-ask${open ? " t-asked" : ""}`, attrs: { type: "button", "data-pair": pair, "aria-expanded": String(!!a) } },
      open ? `Asked · ${fmtDay(localDay(new Date(open.ts)))}` : "Ask to pay",
    );
    btn.addEventListener("click", () => this.openAsk(pair, from, side, open?.seq ?? null));
    li.classList.add("askable");
    li.appendChild(btn);
    if (!a) return false;
    li.classList.add("paying");
    li.appendChild(this.askBox(st, a, me, open ?? null));
    return true;
  }

  private openAsk(pair: string, from: MemberId, side: string, openSeq: number | null): void {
    if (this.ask?.busy || (this.pay && payBusy(this.pay))) return;
    this.pay = null;
    const a: AskConfirm = {
      pair,
      from,
      side,
      openSeq,
      save: button("Ask with my passkey", "btn t-save", "key"),
      withdraw: button("Withdraw the request", "btn t-cancel"),
      close: button("Cancel", "btn t-cancel"),
      status: statusLine(),
      busy: false,
    };
    a.save.addEventListener("click", () => this.sendAsk(a, false, a.save));
    a.withdraw.addEventListener("click", () => this.sendAsk(a, true, a.withdraw));
    a.close.addEventListener("click", () => {
      if (a.busy) return;
      this.ask = null;
      this.redrawMoney();
      this.settleEl.querySelector<HTMLElement>(`.t-ask[data-pair="${CSS.escape(pair)}"]`)?.focus();
    });
    this.ask = a;
    this.redrawMoney();
    (a.save.isConnected ? a.save : a.close).focus();
  }

  /** The confirm inside the row: who is asked (their whole side) and how they hear of it; a word when I list no ways. */
  private askBox(st: State, a: AskConfirm, me: MemberId, open: OpenRequest | null): HTMLElement {
    const them = sayName(st, a.side, me);
    const many = a.side.includes("+");
    const fresh = !!open && Date.now() - Date.parse(open.ts) < REMIND_AFTER_MS;
    const noWays = waysOf(st, me).length === 0;
    setLabel(a.save, open ? "Remind with my passkey" : "Ask with my passkey");
    const addWays = h("button", { class: "linkish small rq-add", attrs: { type: "button" } }, "Add your ways");
    addWays.addEventListener("click", () => {
      this.setTab("group");
      this.payToEl.scrollIntoView({ behavior: motion(), block: "start" });
    });
    const told = `${many ? "They each get" : "They get"} a notification (if they turned them on) and ${many ? "their assistants tell them" : "their assistant tells them"} the next time it checks, with your ways to be paid.`;
    const box = h(
      "div",
      { class: "t-confirm rq-confirm", attrs: { role: "group", "aria-label": open ? "Remind or withdraw" : "Ask to pay" } },
      open
        ? h("p", "t-q", `You asked ${them} on ${fmtDay(localDay(new Date(open.ts)))}. A payment from ${many ? "either of them" : "them"} answers it.`)
        : h("p", "t-q", `Ask ${them} to pay you back?`),
      open && fresh ? h("p", "rq-line", "Asked minutes ago: they were told then.") : h("p", "rq-line", `${told} It stands for what Settle up shows when they look: no amount is fixed.`),
      noWays && this.payToOn ? h("p", "rq-line rq-noways", "You list no ways to be paid yet, so they won't see where to send it. ", addWays) : null,
      h("div", "t-btns", open && fresh ? null : a.save, open ? a.withdraw : null, a.close),
      a.status,
    );
    box.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") a.close.click();
    });
    return box;
  }

  /** Sign the request (or its withdrawal): a note with `request`, one passkey check. It is checked again on the record
   * as it is when signing (the latest is fetched first): the same side, the same open request, something still owed. */
  private sendAsk(a: AskConfirm, cancel: boolean, btn: HTMLButtonElement): void {
    if (a.busy) return;
    a.busy = true;
    let them = "";
    void runBusy(
      btn,
      a.status,
      async (step) => {
        await this.sign((st) => {
          const me = this.me()!.member;
          them = nameOf(st, sideKey(st, a.from));
          if (`${sideKey(st, a.from)}>${sideKey(st, me)}` !== a.pair) throw new Error("Who settles as one changed since you opened this: look at Settle up again.");
          const open = requestBetween(st, me, a.from);
          if ((open?.seq ?? null) !== a.openSeq) throw new Error(open ? `${them} ${a.side.includes("+") ? "were" : "was"} asked again meanwhile: look at it again.` : "That request was answered or withdrawn meanwhile: look at Settle up again.");
          if (cancel && !open) throw new Error(`There is no open request to ${them} now.`);
          if (!cancel && open && Date.now() - Date.parse(open.ts) < REMIND_AFTER_MS) throw new Error(`${them} ${a.side.includes("+") ? "were" : "was"} asked minutes ago and told then.`);
          if (!cancel && !owedNow(st, a.from, me, this.dayLookup).rows.length) throw new Error(`Settle up shows nothing owed to you by ${them} now.`);
          const mine = nameOf(st, me);
          return {
            type: "assumption",
            body: cancel ? { text: `${mine} withdrew the request to ${them}`, request: { from: a.from, cancel: "yes" } } : { text: `${mine} asks ${them} to settle up`, request: { from: a.from } },
          };
        }, step);
        this.ask = null;
        setStatus(this.settleStatus, "ok", cancel ? `The request to ${them} is withdrawn.` : `Asked: ${them} ${them.includes("+") ? "are" : "is"} told on their phone and by their assistant.`);
        this.render();
      },
      (err) => describeError(err),
    ).finally(() => {
      a.busy = false;
    });
  }

  /** The Settle up row (parties together) that is exactly a request's figure, if there is one: then Pay can open its
   * sheet. In Each currency, or for a figure in the main currency that mixes several currencies, in the view in it. */
  private requestRow(st: State, mySide: string, theirSide: string, owed: Owed): { cur: Currency; amount: number; conv?: true } | null {
    if (owed.rows.length !== 1) return null;
    const { amt, cur } = owed.rows[0]!;
    const net = balances(st)[cur];
    const hit = net && simplify(st.together.length ? mergeNet(net, st.together) : net).find((t) => t.from === mySide && t.to === theirSide && t.amount === amt);
    if (hit) return { cur, amount: amt };
    // a figure in the main currency made of several currencies: the view in that currency may have it as one row, and
    // a payment can be marked there now
    if (cur !== mainCurrencyOf(st)?.currency) return null;
    try {
      const cv = viewIn(st, cur, {}, this.dayLookup);
      const row = simplify(st.together.length ? mergeNet(cv.net, st.together) : cv.net).find((t) => t.from === mySide && t.to === theirSide && t.amount === amt);
      return row ? { cur, amount: amt, conv: true } : null;
    } catch {
      return null;
    }
  }

  /**
   * For the person signed in here: one card per open request to them (their party included): who asks, what Settle up
   * shows they owe that person now (the main currency, as the views), when it was asked, the asker's ways (signed by
   * their passkey: only a passkey sets them), and Pay. Shown whether or not the server still takes new requests; on a
   * closed tab, with nothing to tap.
   */
  private renderRequests(st: State): void {
    const me = this.me()?.member ?? null;
    const list = me && this.data.ok ? requestsTo(st, me) : [];
    if (!list.length) {
      this.rqPay = null;
      replaceKids(this.reqEl);
      return;
    }
    if (this.rqPay && !list.some((r) => r.seq === this.rqPay!.seq)) this.rqPay = null;
    const main = mainCurrencyOf(st)?.currency;
    if (main) this.fetchDays(marketDays(st.entries, main));
    const mySide = sideKey(st, me!);
    replaceKids(
      this.reqEl,
      ...list.map((r) => {
        const asker = nameOf(st, r.by);
        const theirSide = sideKey(st, r.by);
        const others = sideOf(st, me!).filter((m) => m !== me).map((m) => nameOf(st, m));
        const you = others.length ? `you and ${andList(others)}` : "you";
        const owed = owedNow(st, me!, r.by, this.dayLookup);
        const ways = [...new Set(waysOf(st, r.by).map(wayLabel))];
        const day = fmtDay(localDay(new Date(r.ts)));
        const amount = owed.rows.map((x) => money(x.amt, x.cur)).join(" + ");
        const payable = this.payToOn && ways.length > 0;
        const exact = owed.rows.length ? this.requestRow(st, mySide, theirSide, owed) : null;
        // the ways panel only while it applies: a figure that is one row now, no ways, nothing owed, a closed tab: shut
        if (this.rqPay?.seq === r.seq && (exact || !payable || !owed.rows.length || st.closed)) this.rqPay = null;
        const open = this.rqPay?.seq === r.seq;
        let action: HTMLElement | null = null;
        if (owed.rows.length && !st.closed) {
          action = button(payable ? "Pay" : "Mark paid", "btn primary rq-pay");
          action.setAttribute("aria-expanded", String(open));
          // Settle up has that very figure as one row: its sheet (or Mark paid); else the ways here, in full
          action.addEventListener("click", () => (exact ? this.payRequest(r, exact.cur, payable, !!exact.conv) : this.toggleRequestPay(r.seq, payable)));
          if (open && !exact) action = null;
        }
        const card = h(
          "div",
          { class: `card rq-card${open ? " rq-open" : ""}`, attrs: { role: "status", "data-rq": String(r.seq) } },
          icon("payment", "icon"),
          h(
            "div",
            "rq-main",
            owed.rows.length ? h("p", "rq-t", `${asker} asks ${you} to pay `, h("span", "amt-txt", amount)) : h("p", "rq-t", `${asker} asked ${you} to pay`),
            h("p", "rq-sub", owed.rows.length ? `What Settle up shows now · asked ${day}` : `On ${day}. Settle up shows nothing owed to ${asker} now.`),
            owed.rows.length
              ? h("p", "rq-ways", ways.length ? `${asker}'s ways, signed by their passkey: ${orList(ways)}.` : `${asker} has listed no ways to be paid yet: ask them how, then mark it paid here.`)
              : null,
          ),
          action,
        );
        if (open && owed.rows.length && !st.closed) card.appendChild(this.requestSheet(st, r, mySide, theirSide, owed));
        return card;
      }),
    );
    this.flashAgain();
  }

  /** Pay on a request's card when Settle up has no single row for its figure: the ways shown on the card itself. */
  private toggleRequestPay(seq: number, payable: boolean): void {
    const st = this.data.state;
    if (!st) return;
    if (!payable) {
      // nothing to copy: Settle up's rows, to mark what was paid
      this.toSettle(st);
      return;
    }
    this.rqPay = this.rqPay?.seq === seq ? null : { seq, pick: null };
    this.renderRequests(st);
    this.reqEl.querySelector<HTMLElement>(`[data-rq="${seq}"] .t-way`)?.focus();
  }

  /** The asker's ways as chips; the picked one in full with Copy (as the pay sheet); then how to mark it paid. */
  private requestSheet(st: State, r: OpenRequest, mySide: string, theirSide: string, owed: Owed): HTMLElement {
    const s = this.rqPay!;
    const ways = this.payWaysOf(st, theirSide);
    if (s.pick && !ways.some((w) => w.key === s.pick!.key && canonical(w.way) === canonical(s.pick!.way))) s.pick = null;
    const party = theirSide.includes("+");
    const chips = ways.map((w) => {
      const b = h(
        "button",
        { class: "t-way", attrs: { type: "button", "data-way": w.key, "data-kind": w.way.kind, "aria-pressed": String(s.pick?.key === w.key) } },
        h("span", null, party ? `${nameOf(st, w.member)} · ${wayLabel(w.way)}` : wayLabel(w.way)),
      );
      b.addEventListener("click", () => {
        s.pick = w;
        this.renderRequests(st);
        this.reqEl.querySelector<HTMLElement>(`[data-rq="${r.seq}"] .t-way[data-way="${CSS.escape(w.key)}"]`)?.focus();
      });
      return b;
    });
    const first = owed.rows[0]!;
    const t: Transfer = { from: mySide, to: theirSide, amount: first.amt };
    const crypto = s.pick?.way.kind === "crypto" ? this.cryptoTotal(s.pick.way, owed) : undefined;
    const settle = button("Open Settle up", "btn t-cancel rq-settle");
    settle.addEventListener("click", () => this.toSettle(st));
    const close = button("Close", "btn t-cancel");
    close.addEventListener("click", () => {
      this.rqPay = null;
      this.renderRequests(st);
      this.reqEl.querySelector<HTMLElement>(`[data-rq="${r.seq}"] .rq-pay`)?.focus();
    });
    return h(
      "div",
      { class: "transfer paying rq-sheet" },
      h(
        "div",
        { class: "t-confirm t-sheet", attrs: { role: "group", "aria-label": `Pay ${nameOf(st, r.by)}` } },
        h("div", { class: "t-way-chips", attrs: { role: "group", "aria-label": "How to pay" } }, ...chips),
        s.pick ? this.wayDetail(st, s.pick, t, first.cur, crypto) : h("p", "t-hint", "Pick one. Copy the details into your bank or wallet app."),
        h("p", "rq-line", "Settle up has this in more than one currency, so there's no single row to mark. Once you've paid, tell your assistant what you sent, or mark each row paid on Settle up."),
        h("div", "t-btns", settle, close),
      ),
    );
  }

  /** What to send in crypto for a request's whole figure: every part at today's market rate into the token's currency,
   * summed; when any part has no rate here, no single amount (never the first part passed off as the whole). */
  private cryptoTotal(way: CryptoWay, owed: Owed): string {
    const token = way.token;
    const into = token === "USDC" ? "USD" : token;
    const owes = owed.rows.map((x) => money(x.amt, x.cur)).join(" + ");
    const today = localDay(new Date());
    const table = this.dayLookup(today);
    if (table === undefined) this.fetchDays([today]);
    let sum = 0;
    for (const x of owed.rows) {
      if (x.cur === into) {
        sum += x.amt;
        continue;
      }
      const rate = marketRate(table, x.cur, into);
      if (!rate) return `No single amount here right now: owed ${owes}, in ${token} at today's rate.`;
      try {
        sum += convertMinor(x.amt, x.cur, into, rate);
      } catch {
        return `Owed: ${owes}, in ${token} at today's rate.`;
      }
    }
    return `≈ ${bare(sum, into)} ${token} at today's rate (all of ${owes})`;
  }

  /** Settle up in Each currency (or in `showIn`) with parties together, scrolled to. */
  private toSettle(st: State, showIn: Currency = ""): void {
    this.setTab("money");
    if (this.showIn !== showIn || this.perPerson) {
      this.showIn = showIn;
      this.showInPicked = true;
      this.perPerson = false;
      this.renderMoney(st);
      this.renderHistory(st);
    }
    this.settleEl.scrollIntoView({ behavior: motion(), block: "start" });
  }

  /** Pay from a request's card when Settle up has its figure as one row: that row's pay sheet (or Mark paid), in Each
   * currency with parties together, or (`conv`) in the view in that currency. */
  private payRequest(r: OpenRequest, cur: Currency, payable: boolean, conv = false): void {
    const st = this.data.state;
    const me = this.me()?.member;
    if (!st || !me) return;
    this.toSettle(st, conv ? cur : "");
    const key = `${cur}${conv ? "*" : ""}|${sideKey(st, me)}|${sideKey(st, r.by)}`;
    const row = this.settleEl.querySelector<HTMLElement>(`li[data-key="${CSS.escape(key)}"]`);
    if (!row) return;
    row.querySelector<HTMLButtonElement>(payable ? ".t-pay" : ".t-markpaid")?.click();
    this.settleEl.querySelector<HTMLElement>(`li[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ behavior: motion(), block: "center" });
  }

  private paySeen(): Record<string, number> {
    try {
      const v = JSON.parse(localStorage.getItem(PAY_SEEN_KEY + this.data.group) ?? "{}") as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, number>) : {};
    } catch {
      return {};
    }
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
      const details = memberDetails(m);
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
          details,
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
      // someone who left, or lost their passkey and phone (they come back as a new member): out, with all their links
      if (iAmAdmin && m.joined_seq !== null && m.removed_seq === null && !m.admin) {
        const status = statusLine();
        const out = button("Remove from group", "btn small danger");
        out.addEventListener("click", () => {
          if (
            !window.confirm(
              `Remove ${m.name} from the group? This can't be undone. Their assistant links stop working here and they can't add anything any more. What ${m.name} owes or is owed stays as it is, so settle up first if you can. They can still read the group with a link they kept. Lost their passkey? Remove them, then invite them again: they come back as a new member.`,
            )
          ) return;
          void runBusy(out, status, async (step) => {
            await this.sign(() => ({ type: "remove_member", body: { member: m.id } }), step);
          }, (err) => describeError(err));
        });
        details.append(h("div", "m-out", out, status));
      }
      ul.appendChild(li);
    }
    replaceKids(this.memberList, ul);
    if (!this.adminEl.isConnected || !this.membersEl.contains(this.adminEl)) replaceKids(this.membersEl, h("h3", null, "Members"), this.memberPanels, h("div", "card members-card", this.memberList, this.adminEl));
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
      this.resetTicks();
      this.mineBuiltFor = null;
      this.render();
    });
    this.pruneLinks(st);
    const reuse = this.reuseCard(st, me);
    replaceKids(this.mineEl, h("h3", null, "My links", h("span", "h2-sub", who)), expiry, reuse, h("div", "card", this.mineList, this.mineActions), this.sealCard(st, me.member), this.ticksCard(), forget);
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
    return knownElsewhere(this.data.group);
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

  /** "Use my existing link here too", on the Group tab: the paste form (reuseForm) opens on a tap. */
  private reuseCard(st: State, me: Me): HTMLElement | null {
    if (this.reuseDone) return this.reuseDone;
    if (!this.offerReuse()) return null;
    if (this.reuseEl) return this.reuseEl;
    const who = nameOf(st, me.member);
    const open = button("Use my existing link here too", "btn", "key");
    const { form, input, status } = this.reuseForm(me, { id: "reuse-link", label: "Paste your connector link" });
    form.hidden = true;
    open.addEventListener("click", () => {
      form.hidden = false;
      open.hidden = true;
      input.focus();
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

  /** A welcome that leads with "Already use Chit in Claude?" (web/welcome.ts) gets the same paste form, open. */
  private fillWelcome(welcome: HTMLElement): void {
    const slot = reuseSlot(welcome);
    const me = this.me();
    if (!slot || !me) return;
    const { form, status } = this.reuseForm(me, { id: "w-reuse-link", label: "The link Claude has" });
    slot.fill(form, status);
  }

  /**
   * The person pastes the connector link their assistant already has; this phone reads it in memory, asks the server
   * until when it works, makes the link's proof for exactly this delegate (this group, this member, this moment),
   * wipes the seed, and the passkey signs the delegate. Nothing of the link is kept. Their assistant keeps the same
   * link and sees this group too, adding entries here as this member. One form on the Group tab, one on the welcome.
   */
  private reuseForm(me: Me, o: { id: string; label: string }): { form: HTMLElement; input: HTMLInputElement; status: HTMLElement } {
    const status = statusLine();
    const input = h("input", {
      class: "input mono",
      attrs: { id: o.id, type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: `${location.origin}/mcp/…`, "aria-describedby": `${o.id}-hint` },
    }) as HTMLInputElement;
    const add = button("Add it here with my passkey", "btn primary", "key");
    const form = h(
      "div",
      "reuse-form",
      h("label", { class: "field", attrs: { for: o.id } }, h("span", null, o.label), input),
      h("p", { class: "hint", attrs: { id: `${o.id}-hint` } }, "It is in your assistant's connector settings. This phone checks it and does not keep it."),
      add,
    );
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
            const st = this.data.state;
            if (st) rememberLink(key, st, this.data.group, signed.actor);
            const who = st ? nameOf(st, me.member) : me.member;
            this.reuseEl = null;
            this.reuseDone = h(
              "div",
              { class: "card reuse-card done", attrs: { role: "status" } },
              h("p", "c-main", icon("check"), "Your link works here too"),
              h("p", "muted small", `Nothing to change in your assistant. It adds entries here as ${who}. When something is for this group, say its name.`),
            );
            // the welcome's "Already use Chit in Claude?" says so too, whichever form it was (while it is up)
            const w = this.welcomeEl.querySelector<HTMLElement>(":scope > .welcome");
            if (w) reuseSlot(w)?.done(form);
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
    return { form, input, status };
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
    // a payment request is no agreement to follow: History has it, the Notes do not
    const notes = (st.assumptions ?? []).filter((a) => !a.request);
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

  private buildThisIsMe(_st: State): void {
    const status = statusLine();
    const btn = button("This is me: use my passkey", "btn primary", "key");
    btn.addEventListener("click", () => {
      void runBusy(btn, status, (step) => this.thisIsMe(step), (err) => describeError(err));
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
    const input = h("input", { class: "input", attrs: { id: "invite-name", type: "text", maxlength: "80", placeholder: "Their name", "aria-label": "Their name", autocomplete: "off", enterkeyhint: "done" } });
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
        this.showJoinLink(this.memberPanels, cur.name, member, name, k.seed);
        row.open = false;
        input.value = "";
        setLabel(btn, "Invite");
      }, (err) => {
        if (err instanceof StaleError) setLabel(btn, "Sign again");
        return describeError(err);
      });
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) btn.click();
    });
    const row = h(
      "details",
      "invite-row",
      h("summary", null, h("span", "inv-plus", icon("plus", "icon sm")), h("span", null, "Invite someone")),
      h("div", "inv-body", h("div", "inv-line", input, btn), h("p", "hint", "Your passkey signs it. You get a link to send them."), status),
    );
    row.addEventListener("toggle", () => {
      if (row.open) input.focus({ preventScroll: true });
    });
    replaceKids(this.adminEl, row);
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
