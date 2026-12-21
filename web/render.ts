// Pieces of the dashboard built from a verified State. Pure rendering: no network, no signing.
import { withoutChatQuote } from "../src/core/note-text.ts";
import { dayText, rateText } from "../src/core/show.ts";
import { autoRateDay, isAutoRate } from "../src/core/convert.ts";
import type { Assumption, CashLot, CashLotView, Currency, Entry, Fx, Member, MemberId, Net, PayVia, RequestBody, State, Transfer } from "../src/core/types.ts";
import { shortRef, viaValue, wayLabel } from "../src/core/payto.ts";
import { sideAt } from "../src/core/requests.ts";
import { convertMinor, exponentOf, formatMinor, rateFrom } from "../src/core/money.ts";
import { bareAmount, fmtDay, fmtTime, plural, short, whenText } from "./links.ts";
import { h, icon, stamp, type Kid } from "./dom.ts";
import type { OnchainCheck } from "./api.ts";

// ------------------------------------------------------------------ names, parties, amounts

function oneName(state: State, id: MemberId): string {
  return state.members.find((m) => m.id === id)?.name ?? id;
}

/** A member's name, or a party's names joined with " + " (party keys look like "m2+m3"). */
export function nameOf(state: State, id: MemberId): string {
  return id.includes("+") ? id.split("+").map((p) => oneName(state, p)).join(" + ") : oneName(state, id);
}

export function isParty(id: string): boolean {
  return id.includes("+");
}

/** The id is the viewer, or a party the viewer is in. */
export function hasMe(id: string, meId: MemberId | null): boolean {
  return !!meId && id.split("+").includes(meId);
}

export function partiesText(state: State, together: MemberId[][]): string {
  return together.map((p) => p.map((m) => oneName(state, m)).join(" + ")).join("; ");
}

/** How the viewer reads a name: "you", "you + Cy" for a party they are in, else the name(s). */
export function sayName(state: State, id: string, meId: MemberId | null): string {
  if (!hasMe(id, meId)) return nameOf(state, id);
  return ["you", ...id.split("+").filter((m) => m !== meId).map((m) => oneName(state, m))].join(" + ");
}

export function capital(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** "Ben", "Ben and Cy", "Ana, Ben and Cy" */
export function andList(xs: string[]): string {
  if (xs.length < 2) return xs[0] ?? "";
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** "140,000.00 ARS" */
export function money(a: number, c: Currency): string {
  return formatMinor(a, c);
}

/** "140,000.00" (no code, no sign) */
export function bare(a: number, c: Currency): string {
  return bareAmount(formatMinor(Math.abs(a), c));
}

/** "+12,300.00" / "−12,300.00" */
export function signed(a: number, c: Currency): string {
  return `${a < 0 ? "−" : "+"}${bare(a, c)}`;
}

/** Size in major units, only to tell which of several amounts is the biggest number (never a conversion). */
export function major(a: number, c: Currency): number {
  try {
    return Math.abs(a) / 10 ** exponentOf(c);
  } catch {
    return Math.abs(a);
  }
}

/** An amount for big type, its fraction and code set apart: "+114,844" ".26" " ARS" (text reads "+114,844.26 ARS"). */
export function amountParts(a: number, c: Currency, o: { sign?: boolean; code?: boolean; cls?: string } = {}): HTMLElement {
  const s = bare(a, c);
  const dot = s.indexOf(".");
  return h(
    "span",
    o.cls ?? "big-amt",
    o.sign ? (a < 0 ? "−" : "+") : null,
    dot < 0 ? s : s.slice(0, dot),
    dot < 0 ? null : h("span", "frac", s.slice(dot)),
    o.code === false ? null : h("span", "cur", ` ${c}`),
  );
}

/** "2,500 per EUR" for cash in ARS bought with EUR (the readable way round, like rateText); "1.17 EUR per GBP" when
 * the number is in the other currency. Never "0.0004". */
export function perText(cur: Currency, rate: string, other: Currency): string {
  const t = rateText(cur, rate, other);
  const m = /^1 (\S+) = (.+) (\S+)$/.exec(t);
  if (!m) return t;
  return m[3] === cur ? `${m[2]} per ${m[1]}` : `${m[2]} ${m[3]} per ${m[1]}`;
}

function youPill(): HTMLElement {
  return h("span", "pill you", "you");
}

function who(state: State, id: MemberId, meId: MemberId | null): HTMLElement {
  return h("span", "who", h("span", "nm", nameOf(state, id)), hasMe(id, meId) ? youPill() : null);
}

function orderKey(state: State, id: string): number {
  const first = id.split("+")[0]!;
  const i = state.members.findIndex((m) => m.id === first);
  return i < 0 ? 1e9 : i;
}

/** First letter of a name, as one character (accents and emoji stay whole). */
function initial(name: string): string {
  return ([...name.trim()][0] ?? "?").toUpperCase();
}

/** A round initial for a member, coloured by their place in the group; a party gets its members' circles stacked. */
export function avatar(state: State, id: string, size = ""): HTMLElement {
  const one = (m: string) => {
    const i = state.members.findIndex((x) => x.id === m);
    return h("span", { class: `av av${(i < 0 ? 0 : i) % 5}${size ? ` ${size}` : ""}`, attrs: { "aria-hidden": "true" } }, initial(oneName(state, m)));
  };
  const ids = id.split("+");
  return ids.length > 1 ? h("span", { class: `av-stack${size ? ` ${size}` : ""}`, attrs: { "aria-hidden": "true" } }, ...ids.slice(0, 3).map(one)) : one(id);
}

// ------------------------------------------------------------------ balances

/** One currency's balances as shown: everyone's net (parties merged or not), the payments that settle it. */
export interface MoneyCard {
  cur: Currency;
  net: Net;
  transfers: Transfer[];
  /** the "show everything in" currency, at the rates in the entries */
  conv?: boolean;
  /** in "show everything in" mode: entries in this currency had no rate, so they stay as they are */
  left?: boolean;
}

/** The viewer's line in a net: their own id, or the party they are in. */
export function meKeyOf(net: Net, meId: MemberId | null): string | null {
  if (!meId) return null;
  return Object.keys(net).find((k) => hasMe(k, meId)) ?? null;
}

/** A tile per currency. With a known viewer: their side (green = gets back, red = owes); else what is still open. */
export function tiles(state: State, cards: MoneyCard[], meId: MemberId | null): HTMLElement {
  const box = h("div", `tiles n${cards.length}`);
  for (const c of cards) {
    let cls: string;
    let word: string;
    let amount: HTMLElement;
    if (meId) {
      const k = meKeyOf(c.net, meId);
      const a = k ? c.net[k]! : 0;
      const subj = k ? sayName(state, k, meId) : "you";
      cls = a > 0 ? "pos" : a < 0 ? "neg" : "even";
      word = a > 0 ? `${subj} get back` : a < 0 ? `${subj} owe` : "you're square";
      amount = amountParts(a, c.cur, { sign: a !== 0, code: false, cls: "tile-amt" });
    } else {
      const open = c.transfers.reduce((s, t) => s + t.amount, 0);
      cls = open ? "open" : "even";
      word = open ? "to settle" : "all square";
      amount = amountParts(open, c.cur, { code: false, cls: "tile-amt" });
    }
    if ((amount.textContent ?? "").length > 11) amount.classList.add("long");
    const label = c.conv ? `${c.cur} · converted` : c.left ? `${c.cur} · no rate` : c.cur;
    box.appendChild(h("div", { class: `tile ${cls}`, attrs: { "data-cur": c.cur } }, h("span", "tile-cur", label), amount, h("span", "tile-word", word)));
  }
  return box;
}

/** Everyone (or each party), one line per currency: the words and the colour both say who gets back and who owes. */
export function peopleList(state: State, cards: MoneyCard[], meId: MemberId | null): HTMLElement {
  const ul = h("ul", "people");
  const ids = [...new Set(cards.flatMap((c) => Object.keys(c.net).filter((id) => c.net[id])))];
  ids.sort((a, b) => orderKey(state, a) - orderKey(state, b));
  for (const id of ids) {
    const many = isParty(id);
    const lines = h("ul", "p-nets");
    for (const c of cards) {
      const a = c.net[id];
      if (!a) continue;
      const pos = a > 0;
      lines.appendChild(
        h(
          "li",
          { class: `net ${pos ? "pos" : "neg"}`, attrs: { "data-cur": c.cur } },
          h("span", "net-word", pos ? (many ? "get back" : "gets back") : many ? "owe" : "owes"),
          h("span", "net-val", h("span", "amt", signed(a, c.cur)), h("span", "cur", ` ${c.cur}`)),
        ),
      );
    }
    ul.appendChild(h("li", `person${hasMe(id, meId) ? " me" : ""}`, avatar(state, id), h("div", "p-main", who(state, id, meId), lines)));
  }
  if (!ids.length) ul.appendChild(h("li", "person zero", h("span", "muted", "Everyone is even.")));
  return ul;
}

/** "Ben + Cy → you   114,844.26 ARS": the payments that settle every card, as pills. `extra` may add to a row (the
 * dashboard's "Mark paid"); it gets the row itself, so it can open a confirm inside it. */
export function transferList(state: State, cards: MoneyCard[], meId: MemberId | null, extra?: (li: HTMLElement, t: Transfer, c: MoneyCard) => void): HTMLElement {
  const ul = h("ul", "transfers");
  for (const c of cards) {
    for (const t of c.transfers) {
      const out = hasMe(t.from, meId);
      const inn = hasMe(t.to, meId);
      const li = h(
        "li",
        { class: `transfer${out ? " out" : inn ? " in" : ""}`, attrs: { "data-cur": c.cur } },
        h(
          "span",
          "t-text",
          h("b", { class: out ? "me" : "", attrs: { "data-name": nameOf(state, t.from) } }, capital(sayName(state, t.from, meId))),
          h("span", "sr", isParty(t.from) || out ? " pay " : " pays "),
          icon("arrow", "icon t-arrow"),
          h("b", { class: inn ? "me" : "", attrs: { "data-name": nameOf(state, t.to) } }, sayName(state, t.to, meId)),
        ),
        h("span", "amt", bare(t.amount, c.cur), h("span", "cur", ` ${c.cur}`)),
      );
      extra?.(li, t, c);
      ul.appendChild(li);
    }
  }
  return ul;
}

// ------------------------------------------------------------------ history cards

export interface RowCtx {
  state: State;
  meId: MemberId | null;
  /** scroll to another row */
  jump: (seq: number) => void;
  /** seqs whose card is open (kept across re-renders) */
  open: Set<number>;
  /** whose key stands behind the row: "sealed by Ana" (her passkey) or "logged by assistant" (a connector link only) */
  mark?: (seq: number, actor: MemberId) => Mark | null;
  /** the "show everything in" currency, if one is picked: the amount under an entry's total uses its rate first */
  showIn?: Currency;
  /** on a row the person has not ticked off yet, added by someone else, that has a part for them: "your share 4,500.00" */
  owe?: (seq: number) => string | null;
  /** CHAIN_LOOKUP: what the server found on chain for a crypto payment (GET /api/g/:g/onchain): a chip on its row and
   * what it found inside the card; absent (switch off, not asked yet): nothing shown */
  chain?: (seq: number) => OnchainCheck | null | undefined;
  /** the page's clock ("looked 2 min ago") */
  now?: () => number;
  /** the end of an opened card: Fix and Delete for someone who can sign here, or the one of them that is open */
  acts?: (e: Entry) => HTMLElement | null;
}

/** "your share 4,500.00" at the head of a row's quiet line, or nothing. */
function oweTag(seq: number, ctx: RowCtx): Kid[] {
  const t = ctx.owe?.(seq);
  return t ? [h("span", "owe-tag", t), " "] : [];
}

/**
 * Whose key stands behind a record (the `confirm` event in the record format, said in plain words):
 * - sealed: the member's passkey signed it, on the page (`later` false) or afterwards by sealing everything up to it
 *   (`later` true: their assistant logged it, then they sealed with their passkey: `confirmed_seq`);
 * - assistant: signed by the member's connector link only, not sealed since.
 */
export type Mark = { kind: "sealed"; by: MemberId; later: boolean } | { kind: "assistant"; by: MemberId };

/** The small quiet mark in a card's technical line: "sealed by Ana" or "logged by assistant"; the title says more. */
export function markEl(m: Mark | null, state: State, meId: MemberId | null): HTMLElement | null {
  if (!m) return null;
  const name = nameOf(state, m.by);
  const whose = hasMe(m.by, meId) ? "your" : `${name}'s`;
  if (m.kind === "sealed") {
    const title = m.later
      ? `Logged through ${whose} assistant, then sealed with ${whose} passkey: ${hasMe(m.by, meId) ? "you stand" : `${name} stands`} behind it.`
      : `Signed with ${whose} passkey.`;
    return h("span", { class: "mark ok", attrs: { title } }, icon("check", "icon xs"), `sealed by ${sayName(state, m.by, meId)}`);
  }
  return h(
    "span",
    { class: "mark via", attrs: { title: `Logged through ${whose} assistant link and not sealed with ${whose} passkey since. Assistants can mishear: worth a look.` } },
    "logged by assistant",
  );
}

function seqLink(seq: number, ctx: RowCtx): HTMLElement {
  return h("button", { class: "linkish mono", attrs: { type: "button" }, onclick: () => ctx.jump(seq) }, `#${seq}`);
}

/** What an entry was, from its free-text kind and description. Only picks the icon; the words stay the entry's own. */
export type Kind = "food" | "groceries" | "stay" | "transport" | "flight" | "ticket" | "sport" | "health" | "shopping" | "fees" | "payment" | "cash" | "note" | "imported" | "receipt";

/** The standard categories (src/core/kinds.ts) and a few everyday words for them, straight to an icon. The
 * assistant picks the category when it logs; the word lists further down only serve entries with no category. */
const KIND_ICON: Record<string, Kind> = {
  food: "food", restaurant: "food", drinks: "food", bar: "food", cafe: "food", coffee: "food",
  groceries: "groceries", supermarket: "groceries",
  stay: "stay", hotel: "stay", hostel: "stay", accommodation: "stay", lodging: "stay", rent: "stay", camping: "stay",
  transport: "transport", taxi: "transport", bus: "transport", train: "transport", car: "transport", fuel: "transport",
  flight: "flight", flights: "flight",
  activities: "ticket", activity: "ticket", ticket: "ticket", tickets: "ticket", tour: "ticket", entertainment: "ticket",
  sport: "sport", sports: "sport", gym: "sport",
  health: "health", pharmacy: "health", medical: "health",
  shopping: "shopping", gifts: "shopping", gear: "shopping",
  fees: "fees", fee: "fees", tax: "fees", taxes: "fees", bank: "fees",
  other: "receipt",
};

const KIND_WORDS: Array<[RegExp, Kind]> = [
  [/flight|plane|airline|airfare|\bair\b|letenk|vuelo|pasaje/, "flight"],
  [/stay|hotel|hostel|hostal|hoster|lodg|airbnb|accommodation|\broom|cabin|refugio|camping|campsite|\brent\b|ubytk|\bstan\b|bunk|\btrek\b|alojamiento|caba[nñ]a/, "stay"],
  [/grocer|supermarket|supermercado|\bmarket|\bshop|obchod|n[aá]kup|potravin|emporio|mrkva|almac[eé]n/, "groceries"],
  [/food|dining|liquor|almuerzo|\bcena\b|desayuno|\bobed|ve[cč]er[ae]|ra[nň]ajk|restik|re[sš]taur|bistro|carne|cordero|pollo|\bmaso\b|zemiak|alfajor|k[aá]va\b|piv[aá]r|\bpivo|cakes?\b|\bvoda\b|[cč]a[sš]n[ií][cč]|cabrera|carbera|tapera|parrill|dinner|lunch|breakfast|brunch|meal|restaurant|parrilla|\bcaf|coffee|drink|\bbar\b|beer|wine|snack|pizza|empanada|asado/, "food"],
  [/taxi|uber|\bcab\b|\bbus(?:y|e|em)?\b|\bauto\b|nafta|benz[ií]n|shuttle|katamar[aá]n|terminal|bato[zž]in|colectivo|\bvlak|train|transport|\bcar\b|fuel|\bgas\b|petrol|parking|ferry|metro|subway|\btoll/, "transport"],
  [/\bgym\b|fitness/, "sport"],
  [/lek[aá]r|pharmac|farmaci|doctor/, "health"],
  [/ticket|entertainment|movie|sport|music|muzik|\btours?\b|kayak|\bcerro\b|pucar[aá]|\bgym\b|\bpass\b|vstup|entrada|\bpark\b|museum|\btour|entry|entrance|activit|excursion|concert/, "ticket"],
];

export function kindOf(kind: string | undefined, desc: string | undefined): Kind {
  const std = kind ? KIND_ICON[kind.trim().toLowerCase()] : undefined;
  if (std) return std;
  for (const text of [kind, desc]) {
    if (!text) continue;
    const t = text.toLowerCase();
    for (const [re, k] of KIND_WORDS) if (re.test(t)) return k;
  }
  // money matters with no category of their own
  for (const text of [kind, desc]) {
    if (!text) continue;
    const t = text.toLowerCase();
    if (/bankomat|\batm\b|\bfee\b|poplatok|comisi[oó]n/.test(t)) return "fees";
    if (/vyrovnan|settle|revolut|opening balance/.test(t)) return "payment";
  }
  return "receipt";
}

function iconTile(k: Kind, label: string): HTMLElement {
  return h("span", { class: `ic k-${k}`, attrs: { role: "img", "aria-label": label, title: label } }, icon(k));
}

/** A rate's source with each "#N" that names one of `lots` as a link to that cash card. */
function sourceWithLinks(source: string, lots: number[], ctx: RowCtx): Kid[] {
  const out: Kid[] = [];
  let last = 0;
  for (const m of source.matchAll(/#(\d+)/g)) {
    const n = Number(m[1]);
    if (!lots.includes(n)) continue;
    out.push(source.slice(last, m.index), seqLink(n, ctx));
    last = m.index + m[0].length;
  }
  out.push(source.slice(last));
  return out;
}

function fxLines(cur: Currency, fx: Fx[] | undefined, ctx: RowCtx): HTMLElement[] {
  if (!fx || !fx.length) return [];
  return fx.map((r) => {
    const lots = (r.lots ?? []).map((l) => l.seq);
    // an automatic rate (the market rate of the entry's day, recorded by itself): "market rate, 10 Dec, automatic"
    const autoDay = isAutoRate(r) ? autoRateDay(r) : undefined;
    const source = autoDay ? [`market rate, ${dayText(autoDay)}, automatic`] : sourceWithLinks(r.source, lots, ctx);
    const p = h("p", autoDay ? "fx fx-auto" : "fx", h("span", "mono", rateText(cur, r.rate, r.to)), " · ", ...source);
    if (r.as_of) append(p, ` · ${fmtDay(r.as_of)}`);
    if (r.charged !== undefined) append(p, " · charged ", h("span", "mono", money(r.charged, r.to)));
    // the cash lots, unless the source already names each one (the server writes "cash: ATM, fee included #5")
    const unnamed = lots.filter((n) => !new RegExp(`#${n}(?!\\d)`).test(r.source));
    if (unnamed.length) {
      append(p, " · from cash ");
      unnamed.forEach((n, i) => append(p, i ? ", " : "", seqLink(n, ctx)));
    }
    return p;
  });
}

/** The amount under an entry's total: what it came to in another currency at the entry's own rate (or what was
 * charged). The "show everything in" currency first, else the first rate. null when the entry has no rate. */
function convText(cur: Currency, total: number, fx: Fx[] | undefined, showIn?: Currency): string | null {
  if (!fx || !fx.length) return null;
  const f = (showIn && fx.find((x) => x.to === showIn)) || fx[0]!;
  try {
    return money(f.charged ?? convertMinor(total, cur, f.to, f.rate), f.to);
  } catch {
    return null;
  }
}

function append(el: HTMLElement, ...kids: Kid[]): void {
  for (const k of kids) {
    if (k === null || k === undefined || k === false) continue;
    el.appendChild(typeof k === "string" || typeof k === "number" ? document.createTextNode(String(k)) : k);
  }
}

function voidLine(v: Entry["voided"], ctx: RowCtx): HTMLElement | null {
  if (!v) return null;
  const by = sayName(ctx.state, v.actor, ctx.meId);
  if (v.replaced_by !== undefined) {
    return h("p", "voidnote", "Replaced by ", seqLink(v.replaced_by, ctx), ` · ${by}, ${fmtTime(v.ts)}`);
  }
  return h(
    "p",
    "voidnote",
    `Voided by ${by}, ${fmtTime(v.ts)}`,
    v.reason ? h("span", "reason", ` · “${v.reason}”`) : null,
    v.by_seq ? h("span", "muted", " · ", seqLink(v.by_seq, ctx)) : null,
  );
}

/** The foot of an opened card: who added it (and who said it, when two people share one assistant account: "Added
 * by Ben, said by Cy") and when in words, then the record's own details small (its number, the one it replaces,
 * sealed by / logged by assistant, where it was imported from). */
function footLine(
  seq: number,
  actor: MemberId,
  ts: string,
  ctx: RowCtx,
  o: { verb?: string; imported?: string; replaces?: number; saidBy?: MemberId } = {},
): HTMLElement {
  const mark = markEl(ctx.mark?.(seq, actor) ?? null, ctx.state, ctx.meId);
  const said = o.saidBy !== undefined ? `, said by ${sayName(ctx.state, o.saidBy, ctx.meId)}` : "";
  return h(
    "div",
    "foot",
    h("p", "foot-who", `${o.verb ?? "Added by"} ${sayName(ctx.state, actor, ctx.meId)}${said}, ${fmtTime(ts)}`),
    h(
      "p",
      "foot-tech",
      h("span", "mono", `#${seq}`),
      o.replaces !== undefined ? h("span", "replaces", " · replaces ", seqLink(o.replaces, ctx)) : null,
      mark ? " · " : null,
      mark,
      o.imported ? ` · imported from ${o.imported}` : null,
    ),
  );
}

/** "added by Ben" for the collapsed row, only when someone other than the one who paid put it in; "added by Ben for
 * Cy" when Cy said it through Ben's connector link (shown on the same rule: only when Cy is not the one who paid). */
/**
 * The quiet "added by" on a collapsed row. With said_by it always shows ("added by Ben for Cy": the link's owner
 * signed it, whoever paid), so no one can make an entry look as if Cy had entered it. Without, only where the adder
 * is not the payer (and never on an imported row), as before.
 */
export function addedBy(ctx: RowCtx, actor: MemberId, paid: MemberId[], imported?: string, saidBy?: MemberId): string | null {
  const by = `added by ${sayName(ctx.state, actor, ctx.meId)}`;
  if (saidBy !== undefined) return `${by} for ${sayName(ctx.state, saidBy, ctx.meId)}`;
  if (imported || paid.includes(actor)) return null;
  return by;
}

/** What was said with it, as a bubble (the number it replaces sits in the foot). */
function tail(b: { note?: string }): Kid[] {
  // facts only: an older entry that opens with a quote of the chat shows what comes after it (note-text.ts)
  const facts = b.note ? withoutChatQuote(b.note) : "";
  return [facts ? h("p", "note", facts) : null];
}

/** A history card: the face (icon, title, one quiet line, amount) opens on tap to the rest; open state survives
 * re-renders. `after` sits under the face, always shown (a void or a replacement). */
function card(seq: number, cls: string, ctx: RowCtx, face: HTMLElement, body: Kid[], after: Kid[]): HTMLElement {
  const det = h("details", "ent", face, h("div", "ent-body", ...body));
  if (ctx.open.has(seq)) det.open = true;
  det.addEventListener("toggle", () => {
    if (det.open) ctx.open.add(seq);
    else ctx.open.delete(seq);
  });
  // the unfolding motion only when a person opens it, not each time the list is drawn again
  face.addEventListener("click", () => {
    if (!det.open) det.classList.add("opening");
  });
  det.addEventListener("animationend", () => det.classList.remove("opening"));
  return h("article", { class: `entry ${cls}`, attrs: { id: `e${seq}` } }, det, ...after);
}

/** "imported": a quiet small-caps label on the row's line (where it came from is in the opened card). */
export function importedTag(): HTMLElement {
  return h("span", "imp-tag", "imported");
}

/** The closed card says only what a person scans for: title, one short line (cut with … on a narrow screen), amount.
 * `by` ("added by Ben for Cy") has its own line and is never cut: it must not be possible to hide who signed. */
function face(k: Kind, kindLabel: string, title: Kid[], meta: Kid[], by: string | null, amount: Kid, conv: string | null, voided: string | null): HTMLElement {
  return h(
    "summary",
    "ent-face",
    iconTile(k, kindLabel),
    h("span", "ent-main", h("span", "desc", ...title), h("span", "meta", ...meta), by ? h("span", "meta-by", by) : null),
    // a voided entry: the struck amount, and under it one quiet word (never a stamp across the number)
    h("span", "ent-amt", amount, conv ? h("span", "conv", conv) : null, voided ? h("span", "vlabel", voided) : null),
  );
}

/** "5 Dec → 7 Dec" for something that covers several days, else nothing. */
function spanText(b: { date: string; end_date?: string }): string | null {
  return b.end_date && b.end_date !== b.date ? whenText({ date: b.date, end_date: b.end_date }) : null;
}

/** The opened card's first line: when (with the time), where, and what the closed card leaves out. */
function whenLine(...parts: Array<string | null | undefined>): HTMLElement {
  return h("p", "ent-when", parts.filter(Boolean).join(" · "));
}

function totalEl(a: number, c: Currency): HTMLElement {
  return h("span", "amt total", bare(a, c), h("span", "cur", ` ${c}`));
}

function block(title: string, ...kids: Kid[]): HTMLElement {
  return h("div", "blk", h("p", "blk-h", title), ...kids);
}

export function isImported(e: Entry): boolean {
  return !!e.body.imported;
}

export function entryRow(e: Entry, ctx: RowCtx): HTMLElement {
  const { state, meId } = ctx;
  const voided = e.voided ? (e.voided.replaced_by !== undefined ? "replaced" : "voided") : null;
  const cls = `${e.kind}${e.voided ? " voided" : ""}`;
  const imp = e.body.imported;
  const impMeta: Kid[] = [...oweTag(e.seq, ctx), ...(imp ? [importedTag(), " "] : [])];

  if (e.kind === "expense") {
    const b = e.body;
    const k: Kind = kindOf(b.kind, b.desc); // imported entries get their category icon too; the stamp says where they came from
    const payers =
      b.paid.length === 1
        ? `${sayName(state, b.paid[0]!.m, meId)} paid`
        : `${b.paid.map((p) => `${sayName(state, p.m, meId)} ${bare(p.amt, b.currency)}`).join(", ")} paid`;
    // a kind no icon shows ("museum", "laundry") is said in words; "other" says nothing
    const kindWord = k === "receipt" && b.kind && b.kind.toLowerCase() !== "other" ? b.kind : null;
    const how = b.fx?.some((f) => f.lots?.length) ? "from cash" : null;
    // the day is the heading over the row; only a stay of several days says its own: "you paid · 5 Dec → 7 Dec · Hotel Salta"
    const meta = [payers, spanText(b), b.place].filter((x): x is string => !!x).join(" · ");
    const by = addedBy(ctx, e.actor, b.paid.map((p) => p.m), imp, b.said_by);

    const shares = h("ul", "shares");
    // each share: face, name, a bar for its part of the bill, the amount
    const top = b.owed.reduce((m, s) => Math.max(m, s.amt), 0) || 1;
    for (const s of b.owed) {
      // the width through the CSSOM: the CSP refuses a style="" attribute (the bar then always drew full)
      const fill = h("i");
      fill.style.width = `${Math.max(4, Math.round((s.amt / top) * 100))}%`;
      const bar = h("span", { class: "share-bar", attrs: { "aria-hidden": "true" } }, fill);
      shares.appendChild(h("li", hasMe(s.m, meId) ? "share mine" : "share", avatar(state, s.m, "xs"), who(state, s.m, meId), bar, h("span", "amt", bare(s.amt, b.currency))));
    }
    const even = b.owed.length > 1 && b.owed.every((s) => Math.abs(s.amt - b.owed[0]!.amt) <= 1);
    const body: Kid[] = [whenLine(whenText(b), b.place, kindWord, how), block(even ? "Split evenly" : "Who owes what", shares)];
    if (b.items && b.items.length) {
      const itemSum = b.items.reduce((s, it) => s + it.amt, 0);
      const extra = b.total - itemSum;
      const ul = h("ul", "itemlist");
      for (const it of b.items) {
        ul.appendChild(
          h(
            "li",
            "item",
            h("div", "item-main", h("span", "item-label", it.label), h("span", "item-for", `for ${it.for.map((m) => nameOf(state, m)).join(", ")}`)),
            h("span", "amt", bare(it.amt, b.currency)),
          ),
        );
      }
      if (extra !== 0) {
        ul.appendChild(
          h(
            "li",
            "item extra",
            h("div", "item-main", h("span", "item-label", extra > 0 ? "Tip, tax, service" : "Discount"), h("span", "item-for", "split in proportion to the items")),
            h("span", "amt", `${extra < 0 ? "−" : "+"}${bare(extra, b.currency)}`),
          ),
        );
      }
      body.push(block(plural(b.items.length, "item", "items"), ul));
    }
    body.push(...fxLines(b.currency, b.fx, ctx), ...tail(b), footLine(e.seq, e.actor, e.ts, ctx, { imported: imp, replaces: b.replaces, saidBy: b.said_by }), ctx.acts?.(e));
    const f = face(k, b.kind || (k === "receipt" ? "expense" : k), [b.desc], [...impMeta, meta], by, totalEl(b.total, b.currency), convText(b.currency, b.total, b.fx, ctx.showIn), voided);
    return card(e.seq, cls, ctx, f, body, [voidLine(e.voided, ctx)]);
  }

  const b = e.body;
  const title = `${capital(sayName(state, b.from, meId))} paid ${sayName(state, b.to, meId)}`;
  // what the Chit server found on chain for it (CHAIN_LOOKUP), for a live crypto payment only
  const check = b.via?.kind === "crypto" && !e.voided ? ctx.chain?.(e.seq) : null;
  const chip = check ? chainChip(check) : null;
  const parties = { payer: sayName(state, b.from, meId), payee: sayName(state, b.to, meId), paid: `${bare(b.amount, b.currency)} ${b.currency}` };
  const body: Kid[] = [whenLine(whenText(b)), viaLine(b.via), ...(check ? chainLines(check, parties, ctx) : []), ...fxLines(b.currency, b.fx, ctx), ...tail(b), footLine(e.seq, e.actor, e.ts, ctx, { imported: imp, replaces: b.replaces, saidBy: b.said_by }), ctx.acts?.(e)];
  const f = face("payment", "payment", [title], [...impMeta, ...(chip ? [chip, " "] : []), b.via ? `payment · via ${wayLabel(b.via)}` : "payment"], addedBy(ctx, e.actor, [b.from], imp, b.said_by), totalEl(b.amount, b.currency), convText(b.currency, b.amount, b.fx, ctx.showIn), voided);
  return card(e.seq, cls, ctx, f, body, [voidLine(e.voided, ctx)]);
}

/** How a payment was made, quietly: "via USDC on Base · to 0x4b1e…a07d · tx 0xabab…abab". The address is the one the
 * payee had listed when it was paid. */
function viaLine(via: PayVia | undefined): HTMLElement | null {
  if (!via) return null;
  const to = via.kind === "crypto" ? shortRef(via.to) : viaValue(via);
  return h(
    "p",
    "via",
    `via ${wayLabel(via)} · to `,
    h("span", "mono", to),
    via.kind === "crypto" && via.tx ? " · tx " : null,
    via.kind === "crypto" && via.tx ? h("span", "mono", shortRef(via.tx)) : null,
  );
}

/** "Base" from "base": the networks a payment can name (src/server/chainscan NETWORKS' labels). */
const NETWORK_LABEL: Record<string, string> = { ethereum: "Ethereum", base: "Base", solana: "Solana" };
export function networkName(n: string): string {
  return NETWORK_LABEL[n] ?? n;
}

/** The row's chip once the transfer is found at its amount: "on Base ✓" (final), "on Base · seen", "pending". Else
 * none (a wrong amount, a transaction already taken, an amount not checked yet: only inside the card). */
export function chainChip(c: OnchainCheck): HTMLElement | null {
  if (c.match === "unchecked") return null;
  const net = networkName(c.network);
  if (c.state === "final") return h("span", { class: "chain-chip final", attrs: { title: `Final on ${net}` } }, `on ${net} ✓`);
  if (c.state === "seen") return h("span", "chain-chip seen", `on ${net} · seen`);
  if (c.state === "pending") return h("span", "chain-chip pending", "pending");
  return null;
}

/** "2 min ago": when the server last looked. */
function agoText(iso: string | undefined, now: number): string | null {
  if (!iso) return null;
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(s)) return null;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** "you" -> "your", "Ana" -> "Ana's" */
function whose(name: string): string {
  return name === "you" ? "your" : `${name}'s`;
}

/**
 * Inside the card: what the server found ("Found on Base · 128.82 USDC from 0x9f3a…1c12 · 2 confirmations, not final
 * yet · View tx ↗"; found only by amount and time: "A matching transfer on Base · …"), then one quiet line saying
 * where it comes from. Never part of the record: nothing is signed.
 */
export function chainLines(c: OnchainCheck, who: { payer: string; payee: string; paid: string }, ctx: Pick<RowCtx, "now">): HTMLElement[] {
  const net = networkName(c.network);
  const link = c.url ? h("a", { class: "chain-tx", attrs: { href: c.url, target: "_blank", rel: "noopener noreferrer" } }, "View tx ↗") : null;
  const amount = c.amount ? `${c.amount} ${c.token}${c.match === "close" && c.expected ? ` (≈ ${c.expected} ${c.token} expected)` : ""}` : "";
  const what = c.amount ? ` · ${amount}${c.from ? ` from ` : ""}` : "";
  const from = c.amount && c.from ? h("span", "mono", shortRef(c.from)) : null;
  const conf = c.confirmations !== undefined ? `${c.confirmations} confirmation${c.confirmations === 1 ? "" : "s"}, not final yet` : "not final yet";
  // the payer's own (their transaction, or from an address they listed), or only a transfer that fits amount and time
  const lead = c.proven ? `Found on ${net}` : `A matching transfer on ${net}`;
  const unchecked = c.match === "unchecked" ? ` · ${c.note ?? "the amount isn't checked"}` : "";
  let line: Kid[];
  switch (c.state) {
    case "final":
      line = [lead, what, from, " · final", unchecked];
      break;
    case "seen":
      line = [lead, what, from, ` · ${conf}`, unchecked];
      break;
    case "pending":
      line = [`Pending on ${net}: not in a block yet`, unchecked];
      break;
    case "looking":
      line = [`Looking on ${net}…`];
      break;
    case "not_found": {
      const ago = agoText(c.checked_at, ctx.now?.() ?? Date.now());
      line = [`Not found on ${net}${c.done ? "" : " yet"}${ago ? ` (looked ${ago})` : ""}${c.note ? `: ${c.note}` : ""}`];
      break;
    }
    case "wrong_transfer":
      line = [`That transaction moved no ${c.token} to ${whose(who.payee)} address${c.note ? `: ${c.note}` : ""}`];
      break;
    case "wrong_amount":
      line = [`That transaction moved ${c.amount ?? "another amount of"} ${c.token} to ${whose(who.payee)} address; the payment is ${who.paid}${c.expected ? ` (≈ ${c.expected} ${c.token})` : ""}`];
      break;
    case "taken":
      line = [`That transaction is ${c.note ?? "already matched to another payment"}`];
      break;
    case "failed":
      line = [`Failed on ${net}${c.note ? `: ${c.note}` : ""}`];
      break;
  }
  const found = c.state === "seen" || c.state === "final" || c.state === "pending";
  const out = [h("p", `chain-found ${c.state}`, ...line, link ? " · " : null, link)];
  if (link) {
    const said = !found
      ? "Looked up by the Chit server on a public node."
      : c.proven
        ? "Found by the Chit server on a public node."
        : `Found by the Chit server on a public node by amount and time: it may be someone else's, so check it's ${who.payer === "you" ? "yours" : whose(who.payer)}.`;
    out.push(h("p", "chain-quiet", `${said} View tx to check it yourself.`));
  }
  return out;
}

function cashRate(b: CashLot["body"]): string | null {
  try {
    return rateFrom(b.cost, b.cost_currency, b.amount, b.currency);
  } catch {
    return null;
  }
}

/** "Ana got cash · 1,000,000.00 ARS for 400.00 EUR · ATM, fee included" */
export function cashRow(c: CashLot, ctx: RowCtx): HTMLElement {
  const b = c.body;
  const rate = cashRate(b);
  const voided = c.voided ? (c.voided.replaced_by !== undefined ? "replaced" : "voided") : null;
  const body: Kid[] = [
    whenLine(fmtDay(b.date), b.source),
    h("p", "fx", `${capital(sayName(ctx.state, b.member, ctx.meId))} got `, h("span", "mono", money(b.amount, b.currency)), " for ", h("span", "mono", money(b.cost, b.cost_currency))),
    rate ? h("p", "fx", h("span", "mono", rateText(b.currency, rate, b.cost_currency)), " · fees included") : null,
    ...tail(b),
    footLine(c.seq, c.actor, c.ts, ctx, { replaces: b.replaces, saidBy: b.said_by }),
  ];
  const f = face("cash", "cash", [`${capital(sayName(ctx.state, b.member, ctx.meId))} got cash`], [...oweTag(c.seq, ctx), b.source], addedBy(ctx, c.actor, [b.member], undefined, b.said_by), totalEl(b.amount, b.currency), `for ${money(b.cost, b.cost_currency)}`, voided);
  return card(c.seq, `cash${c.voided ? " voided" : ""}`, ctx, f, body, [voidLine(c.voided, ctx)]);
}

function partiesLine(st: State, a: Assumption): HTMLElement | null {
  if (a.together === undefined) return null;
  return h("p", "meta", a.together.length ? `Counted as one from here on: ${partiesText(st, a.together)}` : "Parties cleared: everyone counts on their own.");
}

/** A note that sets the group's main currency says so under its text. */
function mainCurLine(a: Assumption): HTMLElement | null {
  if (a.main_currency === undefined) return null;
  return h("p", "meta", `Main currency from here on: ${a.main_currency}. Totals show in it.`);
}

export { sideAt };

/** A payment request in the history: who asked whom (or withdrew it); what it stands for on tap. No amount: a request
 * is for what Settle up shows between the two sides, and a payment from the asked side answers it. */
function requestRow(a: Assumption, r: RequestBody, ctx: RowCtx): HTMLElement {
  const st = ctx.state;
  const by = a.said_by ?? a.actor;
  const asker = capital(sayName(st, by, ctx.meId));
  const them = sayName(st, sideAt(st, r.from, a.seq), ctx.meId);
  const title = r.cancel ? `${asker} withdrew the payment request to ${them}` : `${asker} asked ${them} to pay`;
  const meta = a.said_by !== undefined ? `payment request · added by ${sayName(st, a.actor, ctx.meId)}` : "payment request";
  const f = face("payment", "payment request", [title], [...oweTag(a.seq, ctx), meta], null, null, null, null);
  const body: Kid[] = [
    h("p", "meta", r.cancel ? "No longer asked. Settle up still shows what is owed." : "For what Settle up shows between them, not a fixed amount. A payment from them answers it."),
    footLine(a.seq, a.actor, a.ts, ctx, { verb: "Asked by", saidBy: a.said_by }),
  ];
  return card(a.seq, "note-slip rq-slip", ctx, f, body, []);
}

/** A note in the history: the text as the title (two lines at most), who wrote it; the rest on tap. */
export function noteRow(a: Assumption, ctx: RowCtx): HTMLElement {
  if (a.request) return requestRow(a, a.request, ctx);
  const st = ctx.state;
  const parties = a.together === undefined ? null : a.together.length ? `${partiesText(st, a.together)} counted as one` : "parties cleared";
  const main = a.main_currency === undefined ? null : `main currency ${a.main_currency}`;
  const by =
    a.said_by !== undefined
      ? `note by ${sayName(st, a.said_by, ctx.meId)}, added by ${sayName(st, a.actor, ctx.meId)}`
      : `note by ${sayName(st, a.actor, ctx.meId)}`;
  const f = face("note", "note", [`“${a.text}”`], [...oweTag(a.seq, ctx), [by, parties, main].filter(Boolean).join(" · ")], null, null, null, null);
  const body: Kid[] = [
    a.text.length > 90 ? h("p", "n-text", a.text) : null,
    partiesLine(st, a),
    mainCurLine(a),
    footLine(a.seq, a.actor, a.ts, ctx, { verb: "Written by", saidBy: a.said_by }),
  ];
  return card(a.seq, "note-slip", ctx, f, body, []);
}

/** The Notes section: every note, newest first, each with who, when, its # (a link to its card) and its mark. */
export function notesList(notes: Assumption[], ctx: RowCtx): HTMLElement {
  const st = ctx.state;
  const ul = h("ul", "notes");
  for (const n of notes.slice().reverse()) {
    const mark = markEl(ctx.mark?.(n.seq, n.actor) ?? null, st, ctx.meId);
    ul.appendChild(
      h(
        "li",
        "note-item",
        avatar(st, n.actor, "sm"),
        h("p", "n-text", n.text),
        partiesLine(st, n),
        mainCurLine(n),
        h(
          "p",
          "foot",
          h("b", null, nameOf(st, n.actor)),
          hasMe(n.actor, ctx.meId) ? youPill() : null,
          n.said_by !== undefined ? ` · said by ${nameOf(st, n.said_by)}` : null,
          ` · ${fmtTime(n.ts)} · `,
          seqLink(n.seq, ctx),
          mark ? " · " : null,
          mark,
        ),
      ),
    );
  }
  return ul;
}

// ------------------------------------------------------------------ strips and lists

/** Right under the title: one quiet line that leads to the notes ("2 notes · Ben + Cy counted as one"). The notes
 * themselves live in the Notes section: they are not shown up here all the time. null when there is nothing. */
export function notesStrip(st: State, _jump: (seq: number) => void, toNotes: () => void): HTMLElement | null {
  const list = (st.assumptions ?? []).filter((a) => !a.request);
  const together = st.together ?? [];
  if (!list.length && !together.length) return null;
  const parts: string[] = [];
  if (list.length) parts.push(`${list.length} ${list.length === 1 ? "note" : "notes"}`);
  if (together.length) parts.push(`${partiesText(st, together)} counted as one`);
  return h(
    "p",
    { class: "notes-quiet", attrs: { "aria-label": "Notes" } },
    h("button", { class: "linkish", attrs: { type: "button" }, onclick: toNotes }, parts.join(" · ")),
  );
}

/** Cash left: per cash source, how much is left (big), a bar, whose it is and its rate, what it cost. */
export function cashList(st: State, lots: CashLotView[], meId: MemberId | null, jump: (seq: number) => void): HTMLElement {
  const ul = h("ul", "lots");
  for (const l of lots) {
    const over = l.remaining < 0;
    const bar = h("progress", { class: `lot-bar${over ? " over" : ""}`, attrs: { max: String(l.amount), value: String(over ? l.amount : l.remaining), "aria-hidden": "true" } });
    ul.appendChild(
      h(
        "li",
        `lot${over ? " over" : ""}`,
        h("p", "lot-left", amountParts(Math.abs(l.remaining), l.currency, { cls: "lot-amt" }), h("span", "lot-word", over ? " over" : " left")),
        bar,
        h("p", "lot-who", avatar(st, l.member, "xs"), h("span", null, `${sayName(st, l.member, meId)} · `, h("span", "amt-txt", perText(l.currency, l.rate, l.cost_currency)))),
        h(
          "p",
          "lot-src",
          ...(over
            ? ["more was logged than the ", h("span", "amt-txt", bare(l.amount, l.currency)), " it held · "]
            : [h("span", "amt-txt", bare(l.amount, l.currency)), " for ", h("span", "amt-txt", money(l.cost, l.cost_currency)), " · "]),
          `${l.source} · `,
          h("button", { class: "linkish mono", attrs: { type: "button" }, onclick: () => jump(l.seq) }, `#${l.seq}`),
        ),
      ),
    );
  }
  return ul;
}

export function memberStatus(state: State, m: Member): string {
  if (m.removed_seq !== null) return m.joined_seq === null ? "invite cancelled" : "removed";
  if (m.joined_seq === null) return "invited, hasn't joined yet";
  const now = new Date().toISOString();
  const links = state.sessions.filter((s) => s.member === m.id && s.revoked_seq === null && s.expires > now).length;
  // the record's confirmed_seq, in plain words: how far this member's passkey has sealed the record
  const sealed = m.confirmed_seq !== null ? ` · sealed up to #${m.confirmed_seq}` : "";
  return `joined${sealed} · ${plural(links, "Claude link", "Claude links")}`;
}

/** Behind "Details" on a member: the passkey's short id and when they were invited, joined, removed. */
export function memberDetails(m: Member): HTMLElement {
  const when = m.id === "m1" ? [`started the group #${m.invited_seq}`] : [`invited #${m.invited_seq}`];
  if (m.joined_seq !== null && m.id !== "m1") when.push(`joined #${m.joined_seq}`);
  if (m.removed_seq !== null) when.push(`${m.joined_seq === null ? "invite cancelled" : "removed"} #${m.removed_seq}`);
  return h(
    "details",
    "m-more",
    h("summary", null, "Details"),
    h("p", null, m.pkh ? "passkey " : "no passkey yet", m.pkh ? h("span", "mono", short(m.pkh)) : null),
    h("p", null, `${m.id} · ${when.join(" · ")}`),
    // their ways to be paid, by name only (the details are on Settle up's Pay, where money is paid)
    m.pay_to?.ways.length ? h("p", "m-ways", `takes ${m.pay_to.ways.map(wayLabel).join(", ")} · set ${fmtDay(m.pay_to.ts.slice(0, 10))}`) : null,
  );
}

/** The verified badge, a pill: how many signed records were checked here. One tap opens the two check codes (same
 * codes on two phones = same history, same people). */
export function verifiedBadge(
  count: number,
  recordCode: string,
  groupCode: string | null,
  open: boolean,
  onToggle: (open: boolean) => void,
  peopleLabel = "Group check code",
): HTMLElement {
  const det = h(
    "details",
    "badge ok",
    h(
      "summary",
      "badge-pill",
      stamp("verified", "calm"),
      h("span", "badge-main", `${plural(count, "record", "records")} · checked on this phone`),
      h("span", "badge-more", "check codes", icon("chevron", "icon xs chev")),
    ),
    h(
      "div",
      "card codes-card",
      h(
        "dl",
        "codes",
        h("dt", null, "Record check code"),
        h("dd", null, h("span", "mono code fp-ledger", recordCode), h("span", "code-what", "Same on everyone's phone = same history.")),
        h("dt", null, peopleLabel),
        h("dd", null, h("span", "mono code fp-group", groupCode ?? "…"), h("span", "code-what", "Changes only when someone joins or leaves.")),
      ),
      h("p", "codes-how", "Compare them out loud, or with what your assistant says at the end of each answer."),
    ),
  );
  det.open = open;
  det.addEventListener("toggle", () => onToggle(det.open));
  return det;
}
