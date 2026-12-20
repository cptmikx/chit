// The start page's two blocks about its person: where they stand across every group and tab (on the cobalt band), and
// what they spent (a card under the lists). The numbers are worked out on this device from the records it checked
// (web/stats.ts); nothing about them is sent anywhere, the server is only asked for days' market rates. What was drawn
// last is kept here and drawn at once; the page is drawn again only when the numbers are different, and only once.
import type { Currency, Day, MemberId, State } from "../src/core/types.ts";
import { exponentOf } from "../src/core/money.ts";
import { getRates } from "./api.ts";
import { h, icon, replaceKids, type Kid } from "./dom.ts";
import { fmtDay } from "./links.ts";
import { amountParts, andList, bare, money, type Kind } from "./render.ts";
import { better, groupLine, kindLabel, onePerson, pickCurrency, rangesFor, rateDays, sliceOf, spendOf, standOf, viewCurrencies, type Bucket, type Pick, type RangeId, type Slice, type Spend } from "./stats.ts";
import { keepDay, keepMarket, keptDay, keptMarket, listAll, loadHomeStats, saveHomeStats, HOME_STATS, type KeptMarket } from "./store.ts";

// ------------------------------------------------------------------ each day's market rates, for this page

const RATES_AT_ONCE = 4;
/** days asked for in one visit at most; a past day's table never changes, so the browser itself keeps it for good */
const RATES_PER_VISIT = 1500;

/** Market tables by day: the past ones this device kept, the rest from the server for this visit. */
class DayRates {
  private readonly tables = new Map<Day, KeptMarket>();
  private readonly final = new Set<Day>();
  /** asked, and the server has none (true) or could not be reached (false): not asked again this visit */
  private readonly missing = new Map<Day, boolean>();
  private readonly asking = new Map<Day, Promise<void>>();
  private asked = 0;

  readonly lookup = (day: Day): KeptMarket | null | undefined => {
    const have = this.tables.get(day);
    if (have) return have;
    const kept = keptDay(day);
    if (kept) {
      this.tables.set(day, kept);
      this.final.add(day);
      return kept;
    }
    return this.missing.get(day) ? null : undefined;
  };

  readonly isFinal = (day: Day): boolean => !!this.lookup(day) && this.final.has(day);

  /** Asks for those of `days` not known yet (a day two groups wait for is asked for once). */
  async get(days: Day[]): Promise<void> {
    const todo = days.filter((d) => !this.lookup(d) && !this.missing.has(d));
    for (let i = 0; i < todo.length; i += RATES_AT_ONCE) {
      const some = todo.slice(i, i + RATES_AT_ONCE);
      await Promise.all(some.map((d) => this.asking.get(d) ?? this.ask(d)));
      // offline: the rest won't come either
      if (some.every((d) => this.missing.get(d) === false)) return;
    }
  }

  private ask(d: Day): Promise<void> {
    if (this.lookup(d) || this.missing.has(d) || this.asked >= RATES_PER_VISIT) return Promise.resolve();
    this.asked++;
    const p = getRates(d).then((t) => {
      this.asking.delete(d);
      if (!t) return void this.missing.set(d, t === null);
      this.tables.set(d, t);
      if (!t.final) return;
      this.final.add(d);
      keepDay(t);
    });
    this.asking.set(d, p);
    return p;
  }

  private newest: KeptMarket | null = null;
  /** The newest table there is, for what is open now; offline the one this device kept (a few days old at most). */
  async latest(): Promise<KeptMarket | null> {
    if (this.newest) return this.newest;
    const t = await getRates();
    if (t) keepMarket((this.newest = { day: t.day, source: t.source, rates: t.rates }));
    return this.newest ?? keptMarket();
  }

  /** Coming back to the page: what could not be had may be there now, and a day that wasn't final may be. */
  retry(): void {
    for (const d of [...this.tables.keys()]) if (!this.final.has(d)) this.tables.delete(d);
    this.missing.clear();
    this.newest = null;
    this.asked = 0;
  }
}

export const dayRates = new DayRates();

/** A group's line for its row, with the rates it needs. `sure`: none of them is missing. */
export async function groupSummary(st: State, me: MemberId): Promise<{ text: string; sure: boolean }> {
  let line = groupLine(st, me, dayRates.lookup);
  if (line.need.length) {
    await dayRates.get(line.need);
    line = groupLine(st, me, dayRates.lookup);
  }
  return { text: line.text, sure: !line.need.length };
}

// ------------------------------------------------------------------ words and small shapes

const KIND_ICON = (k: Kind): HTMLElement => h("span", { class: `ic hs-ic k-${k}`, attrs: { "aria-hidden": "true" } }, icon(k));

/** An amount for a list, rounded to whole units once it is big enough for nobody to miss the cents: "1,235". */
function short(amount: number, cur: Currency): string {
  const a = Math.round(amount);
  const one = 10 ** exponentOf(cur);
  return one > 1 && Math.abs(a) >= 10 * one ? bare(Math.round(a / one) * one, cur).replace(/\.0+$/, "") : bare(a, cur);
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Two days as one stretch: "3 Nov – 19 Dec", "12–18 Dec", "18 Dec". */
function stretch(from: Day, to: Day): string {
  if (from === to) return fmtDay(from);
  return from.slice(0, 7) === to.slice(0, 7) ? `${Number(from.slice(8))}–${fmtDay(to)}` : `${fmtDay(from)} – ${fmtDay(to)}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** A column in words: "18 Dec", "15–19 Dec", "December 2026", "2026". */
function bucketName(b: Bucket, unit: Spend["unit"]): string {
  const [y, z] = [b.from.slice(0, 4), b.to.slice(0, 4)];
  if (unit === "month") return `${MONTHS[Number(b.from.slice(5, 7)) - 1]} ${y}`;
  return unit === "year" ? (y === z ? y : `${y}–${z}`) : stretch(b.from, b.to);
}

const RANGE_LABEL: Record<RangeId, string> = { "30d": "30 days", "12m": "12 months", all: "All" };

function localToday(): Day {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A ledger as loaded and checked for this page. */
export interface Loaded {
  st: State;
  me: { member: MemberId; cred: string };
}

type Shown = { id: string; name: string; tab: boolean; slice: Slice };

// ------------------------------------------------------------------ the two blocks

export class HomeStats {
  /** on the band; a new page is drawn around the same element, so it never blinks */
  readonly band = h("div", { class: "home-stand", attrs: { "aria-live": "polite" } });
  /** the currency the totals are in, at the right of the band's first row */
  readonly tool = h("div", "home-cur");
  readonly card = h("section", "sec home-spend");
  private kept = loadHomeStats();
  private readonly loaded = new Map<string, Loaded>();
  private pick: Pick = null;
  private allKinds = false;
  /** what each block shows, to draw it again only when that changes (an open table, a column being read stay) */
  private readonly drawn = { band: "", tool: "", card: "" };
  /** records looked at whose person is not in them any more (they left): not counted, and not "couldn't be loaded" */
  private nobody = new Set<string>();
  private round = 0;
  /** every ledger was looked at once on this visit */
  private ready = false;

  private readonly refresh: () => void;

  /** `refresh`: looks at every record again, then calls update() */
  constructor(refresh: () => void) {
    this.refresh = refresh;
    // "Not you? Unlink this phone" in another window, or a choice made there: nobody's numbers stay a moment longer
    window.addEventListener("storage", (e) => {
      if (e.key !== null && !e.key.startsWith("chit:g:") && e.key !== HOME_STATS) return;
      this.kept = loadHomeStats();
      this.draw();
    });
  }

  /** The ledgers this page counts: where this device knows someone, and what it kept of them. */
  private known(): Shown[] {
    const all = listAll();
    // a closed tab's balance went on into the fresh one: never both, even when the closed one couldn't be loaded again
    const closed = new Set(all.flatMap((g) => [...(g.store.tab?.closed ? [g.group] : []), ...(g.store.tab?.from ? [g.store.tab.from] : [])]));
    return all.flatMap((g) => {
      const s = this.kept.slices[g.group];
      // the same person as when it was worked out: nobody else's numbers are ever drawn
      if (!s || g.store.me?.cred !== s.cred || g.store.me.member !== s.member || s.cur !== this.kept.cur) return [];
      return [{ id: g.group, name: g.name, tab: !!g.store.tab, slice: closed.has(g.group) ? { ...s, stand: null, rest: [] } : s }];
    });
  }

  /** Ledgers of someone known here that the numbers don't have: not loadable now, and nothing kept of them. */
  private absent(): string[] {
    const here = new Set(this.known().map((x) => x.id));
    return this.ready ? listAll().filter((g) => g.store.me && !here.has(g.group) && !this.nobody.has(g.group)).map((g) => g.name) : [];
  }

  /** Someone is known here in some ledger: the blocks have something to say. */
  get on(): boolean {
    return listAll().some((g) => g.store.me);
  }

  /** The records were looked at: work the numbers out (and again once the rates they need are in), then draw once. */
  async update(loaded: Map<string, Loaded>, nobody: Set<string>): Promise<void> {
    for (const id of loaded.keys()) this.nobody.delete(id);
    for (const id of nobody) {
      this.nobody.add(id);
      this.loaded.delete(id);
    }
    for (const [id, l] of loaded) if (l.st.head.seq >= (this.loaded.get(id)?.st.head.seq ?? 0)) this.loaded.set(id, l);
    await this.work();
    this.ready = true;
    this.draw();
  }

  /** What was loaded here is behind what this browser has seen of that record since (another window): not to be used. */
  behind(g: ReturnType<typeof listAll>[number]): boolean {
    const l = this.loaded.get(g.group);
    return !!l && l.st.head.seq < Math.max(g.store.head?.seq ?? 0, this.kept.slices[g.group]?.seq ?? 0);
  }

  /** A record as loaded here before, if it is still what this browser knows and of the same person. */
  has(g: ReturnType<typeof listAll>[number]): Loaded | null {
    const l = this.loaded.get(g.group);
    return g.store.me && l && !this.behind(g) && l.me.cred === g.store.me.cred && l.me.member === g.store.me.member ? l : null;
  }

  private async setCurrency(cur: Currency): Promise<void> {
    // kept from this moment: whatever is being worked out, here or in another window, ends up in the last one chosen
    this.kept = { ...loadHomeStats(), choice: cur };
    saveHomeStats(this.kept);
    this.wait(true);
    this.drawn.tool = ""; // the pick shows what the numbers end up in, whatever was tapped
    if (!this.ready) return; // the records are on their way: update() takes it
    if (listAll().some((g) => this.behind(g))) return this.refresh();
    await this.work();
    this.draw();
  }

  /** The numbers on screen stay, faded, until the ones in the chosen currency are in. */
  private wait(on: boolean): void {
    for (const el of [this.band, this.card]) el.classList.toggle("is-wait", on);
  }

  /** Works the numbers out and keeps them. A newer call takes over from one still waiting for rates. */
  private async work(): Promise<void> {
    const round = ++this.round;
    const before = loadHomeStats();
    const here = () =>
      listAll().flatMap((g) => {
        const l = this.has(g);
        return l ? [{ id: g.group, ...l }] : [];
      });
    const have = here();
    const cur = before.choice ?? pickCurrency(have.map((x) => x.st), before.cur) ?? before.cur;
    if (!cur) return this.wait(false);
    const settled = (x: { id: string } & Loaded): boolean => {
      const old = before.slices[x.id];
      return !!old && old.final && old.hash === x.st.head.hash && old.cur === cur && old.cred === x.me.cred && old.member === x.me.member;
    };
    const todo = have.filter((x) => !settled(x));
    const [latest] = await Promise.all([todo.length ? dayRates.latest() : null, dayRates.get([...new Set(todo.flatMap((x) => rateDays(x.st, x.me.member, cur)))].sort().reverse())]);
    if (round !== this.round) return;
    // all at once from here: what this browser holds now counts (someone unlinked, another window further on), not what
    // it held before the rates came
    const now = loadHomeStats();
    // another currency was chosen meanwhile: that one, not the one these rates were for
    if (now.choice !== before.choice) return this.work();
    this.kept = now;
    const slices: Record<string, Slice> = {};
    for (const x of here()) {
      const old = now.slices[x.id];
      slices[x.id] = settled(x) && old && old.hash === x.st.head.hash && old.cur === cur ? old : better(old, sliceOf(x.st, x.me, cur, dayRates.lookup, latest, dayRates.isFinal).slice);
    }
    // a ledger that could not be loaded now keeps its last numbers, in the same currency only
    for (const g of listAll()) {
      const old = now.slices[g.group];
      if (!slices[g.group] && !this.nobody.has(g.group) && old && old.cur === cur && g.store.me?.cred === old.cred && g.store.me.member === old.member) slices[g.group] = old;
    }
    // who is who, for as long as the record is listed here: without it two people of one name could be added up
    const records = Object.fromEntries(
      listAll().flatMap((g) => {
        const st = this.loaded.get(g.group)?.st;
        const creds = st ? st.members.flatMap((m) => (m.passkey ? [m.passkey.cred] : [])) : now.records?.[g.group];
        return creds ? [[g.group, creds]] : [];
      }),
    );
    this.kept = { ...now, cur, records, slices };
    saveHomeStats(this.kept);
    this.wait(false);
  }

  /** Draw what is known now: each block only when it would show something else than it does. */
  draw(): void {
    const { who, mine, others } = onePerson(this.known(), Object.values(this.kept.records ?? {}), this.kept.same);
    const today = localToday();
    const ranges = rangesFor(mine.flatMap((x) => x.slice.rows), today);
    const range = this.kept.range && ranges.includes(this.kept.range) ? this.kept.range : "all";
    const absent = this.absent();
    const open = mine.filter((x) => x.slice.stand !== null);
    const changed = (block: keyof HomeStats["drawn"], what: unknown): boolean => {
      const key = JSON.stringify(what);
      if (this.drawn[block] === key) return false;
      this.drawn[block] = key;
      return true;
    };
    const cur = this.kept.cur;
    if (changed("band", [this.on, this.ready && !mine.length, !mine.length, cur, who, others, absent, open.map((x) => [x.name, x.tab, x.slice.stand, x.slice.rest, x.slice.party, x.slice.about])])) this.drawStand(who, mine, open, others, absent);
    this.tool.hidden = this.band.hidden || !mine.length;
    if (cur && mine.length) {
      const curs = new Set<Currency>([cur, "EUR", "USD"]);
      for (const { st } of this.loaded.values()) for (const c of viewCurrencies(st)) curs.add(c);
      const list = [...curs].sort();
      // not while it is open in front of them
      if (document.activeElement?.parentElement !== this.tool && changed("tool", [cur, list])) this.drawTool(cur, list);
    }
    if (changed("card", [cur, today, range, ranges, this.pick, this.allKinds, others.length ? who : null, mine.map((x) => [x.id, x.name, x.tab, x.slice.rows, x.slice.left, x.slice.approx])])) this.drawSpend(mine, range, ranges, today, others.length ? who : null);
  }

  private drawStand(who: string, mine: Shown[], open: Shown[], others: string[], absent: string[]): void {
    this.band.hidden = !this.on || (this.ready && !mine.length);
    if (this.band.hidden) return;
    if (!mine.length) {
      // the first time on this device only: the same height, so nothing jumps when the number comes
      replaceKids(this.band, h("p", "st-label", "All together"), h("p", "st-amt word home-wait", "Adding it up…"));
      return;
    }
    const cur = this.kept.cur!;
    const s = standOf(open.map((x) => x.slice));
    const you = others.length ? who : "you";
    const verb = (a: number) => (others.length ? (a > 0 ? "gets back" : "owes") : a > 0 ? "get back" : "owe");
    const where = open.length === 1 ? (open[0]!.tab ? `With ${open[0]!.name}` : `In ${open[0]!.name}`) : "All together";
    const kids: Kid[] = [];
    if (s.net) {
      const text = amountParts(s.net, cur).textContent!;
      const amt = amountParts(s.net, cur, { cls: "hero-amt" });
      if (s.approx) amt.prepend(h("span", { class: "hs-about", attrs: { title: "With market rates: about" } }, "≈ "));
      kids.push(h("p", "st-label", `${where}, ${you} ${verb(s.net)}`), h("p", `st-amt${text.length > 12 ? " long" : ""}`, amt));
    } else {
      // "even": open both ways for the same amount; "in EUR": something is open in money it has no rate for
      const square = `${s.get ? "even" : "square"}${s.rest.length ? ` in ${cur}` : ""}`;
      kids.push(h("p", "st-label", where), h("p", "st-amt word", others.length ? `${who} is ${square}` : `You're ${square}`));
    }
    if (s.get && s.owe) {
      const bar = h("div", { class: "stand-bar", attrs: { "aria-hidden": "true" } }, h("i", "sb-get"), h("i", "sb-owe"));
      (bar.children[0] as HTMLElement).style.flexGrow = String(s.get / (s.get + s.owe));
      (bar.children[1] as HTMLElement).style.flexGrow = String(s.owe / (s.get + s.owe));
      kids.push(
        bar,
        h(
          "div",
          "stand-two",
          h("p", null, h("i", { class: "sw sb-get", attrs: { "aria-hidden": "true" } }), h("span", "stw-l", others.length ? `Owed to ${who}` : "Owed to you"), h("b", null, bare(s.get, cur))),
          h("p", null, h("i", { class: "sw sb-owe", attrs: { "aria-hidden": "true" } }), h("span", "stw-l", others.length ? `${who} owes` : "You owe"), h("b", null, bare(s.owe, cur))),
        ),
      );
    }
    const notes: string[] = [];
    if (s.rest.length) {
      const said = (word: string, i: 1 | 2) => {
        const list = s.rest.filter((r) => r[i]).map((r) => money(r[i], r[0]));
        return list.length ? [`${word} ${andList(list)}`] : [];
      };
      notes.push(`Not in it, no rate into ${cur}: ${[...said(others.length ? `${who} gets back` : "you get back", 1), ...said(others.length ? `${who} owes` : "you owe", 2)].join("; ")}.`);
    }
    for (const x of open) if (x.slice.party && x.slice.stand) notes.push(`${x.name}: ${you} and ${x.slice.party} count as one.`);
    if (absent.length) notes.push(`Not in it: ${andList(absent)} couldn't be loaded.`);
    if (notes.length) kids.push(h("p", "st-sub", notes.map((n) => n.charAt(0).toUpperCase() + n.slice(1)).join(" ")));
    if (others.length) {
      kids.push(h("p", "st-sub", `Only ${who}'s: ${andList(others)} ${others.length > 1 ? "are" : "is"} on this device too.`));
      kids.push(h("p", "st-me", h("button", { class: "linkish", attrs: { type: "button" }, onclick: () => this.allMe() }, others.length > 1 ? "All of them are me" : "Both are me")));
    }
    replaceKids(this.band, ...kids);
  }

  /** One person under several names or passkeys: from now on their ledgers count together here. */
  private allMe(): void {
    this.kept = { ...loadHomeStats(), same: [...new Set(this.known().map((x) => x.slice.cred))] };
    saveHomeStats(this.kept);
    this.draw();
  }

  private drawTool(cur: Currency, list: Currency[]): void {
    const sel = h("select", { class: "cur-pick", attrs: { "aria-label": "Show the totals in" } }, ...list.map((c) => h("option", { attrs: { value: c } }, c)));
    sel.value = cur;
    sel.addEventListener("change", () => void this.setCurrency(sel.value));
    sel.addEventListener("blur", () => this.draw());
    replaceKids(this.tool, sel, icon("chevron", "icon sm"));
  }

  private drawSpend(mine: Shown[], range: RangeId, ranges: RangeId[], today: Day, whose: string | null): void {
    const ledgers = mine.map((x) => ({ id: x.id, rows: x.slice.rows }));
    const whole = spendOf(ledgers, range, today);
    this.card.hidden = !whole;
    if (!whole) return replaceKids(this.card);
    const cur = this.kept.cur!;
    // a row picked that this range doesn't show: all of it again (the row is also what takes the pick back)
    const p = this.pick;
    if (p && !("kind" in p ? whole.kinds.some((k) => k.kind === p.kind) : whole.ledgers.length > 1 && whole.ledgers.some((l) => l.id === p.ledger))) this.pick = null;
    const pick = this.pick;
    const part = pick ? spendOf(ledgers, range, today, pick)! : null;
    const nameOfLedger = (id: string) => {
      const x = mine.find((m) => m.id === id);
      return x ? (x.tab ? `With ${x.name}` : x.name) : "";
    };
    const left = mine.reduce((n, x) => n + x.slice.left, 0);
    const about = mine.some((x) => x.slice.approx) ? "≈ " : "";

    // the readout: the whole range, the picked row, or the column under the finger
    const title = h("p", "hs-k");
    const total = h("p", "hs-total");
    const sub = h("p", "hs-sub");
    const say = (t: string, a: number, s: string) => {
      title.textContent = t;
      replaceKids(total, about || null, amountParts(a, cur, { cls: "hs-amt" }));
      sub.textContent = s;
    };
    const rest = () => {
      if (pick) {
        const x = "kind" in pick ? whole.kinds.find((k) => k.kind === pick.kind)! : whole.ledgers.find((l) => l.id === pick.ledger)!;
        const pct = Math.round((x.share / whole.share) * 100);
        say("kind" in pick ? kindLabel(pick.kind) : nameOfLedger(pick.ledger), x.share, `${plural(x.n, "expense")} · ${pct < 1 ? "under 1" : pct}% of ${whose ? "their" : "your"} spending`);
      } else {
        const each = whole.days > 1 ? ` · ${about}${short(whole.share / whole.days, cur)} a day` : "";
        say(`${whose ? `${whose}'s` : "Your"} share, ${stretch(whole.from, whole.to)}`, whole.share, `${plural(whole.n, "expense")}${each} · ${whose ? "they" : "you"} paid ${short(whole.paid, cur)}`);
      }
    };
    rest();

    const cols = this.columns(whole, part, cur, (b) => (b ? say(bucketName(b, whole.unit), b.share, b.n ? plural(b.n, "expense") : "Nothing spent") : rest()));
    const few = whole.kinds.slice(0, 5);
    const kinds = this.allKinds || whole.kinds.length <= 6 || (pick && "kind" in pick && !few.some((k) => k.kind === pick.kind)) ? whole.kinds : few;
    const most = whole.kinds[0]!.share;
    const row = (o: { on: boolean; pick: Pick; lead: Kid; name: string; share: number; max: number }) => {
      const bar = h("i", "hs-bar");
      bar.style.width = `${Math.max(0.6, (o.share / o.max) * 100)}%`;
      const b = h("button", { class: `hs-row${pick && !o.on ? " dim" : ""}`, attrs: { type: "button", "aria-pressed": String(o.on) } }, o.lead, h("span", "hs-name", o.name), h("span", "hs-val", short(o.share, cur)), h("span", { class: "hs-track", attrs: { "aria-hidden": "true" } }, bar));
      b.addEventListener("click", () => this.redraw(() => (this.pick = o.on ? null : o.pick), o.pick));
      b.dataset.pick = JSON.stringify(o.pick);
      return h("li", null, b);
    };
    const unitWord = { day: "Day", week: "Week", month: "Month", year: "Year" }[whole.unit];
    replaceKids(
      this.card,
      h(
        "div",
        "home-head",
        h("h2", null, whose ? `What ${whose} spent` : "What you spent"),
        ranges.length > 1
          ? h(
              "div",
              { class: "seg hs-range", attrs: { role: "group", "aria-label": "Time" } },
              ...ranges.map((r) => {
                const b = h("button", { class: "seg-btn", attrs: { type: "button", "aria-pressed": String(r === range), "data-range": r } }, RANGE_LABEL[r]);
                b.addEventListener("click", () =>
                  this.redraw(() => {
                    this.kept = { ...this.kept, range: r };
                    saveHomeStats({ ...loadHomeStats(), range: r });
                  }),
                );
                return b;
              }),
            )
          : null,
      ),
      h(
        "div",
        "card hs-card",
        h("div", { class: "hs-read", attrs: { "aria-live": "polite" } }, title, total, sub),
        cols,
        h("h3", "hs-h", "By kind"),
        h("ul", "hs-rows", ...kinds.map((k) => row({ on: !!pick && "kind" in pick && pick.kind === k.kind, pick: { kind: k.kind }, lead: KIND_ICON(k.kind), name: kindLabel(k.kind), share: k.share, max: most }))),
        kinds.length < whole.kinds.length ? this.moreKinds(whole.kinds.length - kinds.length) : null,
        ...(whole.ledgers.length > 1
          ? [
              h("h3", "hs-h", "Where"),
              h("ul", "hs-rows hs-where", ...whole.ledgers.map((l) => row({ on: !!pick && "ledger" in pick && pick.ledger === l.id, pick: { ledger: l.id }, lead: null, name: nameOfLedger(l.id), share: l.share, max: whole.ledgers[0]!.share }))),
            ]
          : []),
        h(
          "details",
          "hs-table",
          h("summary", null, "As a table"),
          h(
            "table",
            null,
            h("thead", null, h("tr", null, h("th", { attrs: { scope: "col" } }, unitWord), h("th", { class: "hs-num", attrs: { scope: "col" } }, `${pick ? ("kind" in pick ? kindLabel(pick.kind) : nameOfLedger(pick.ledger)) : whose ? `${whose}'s share` : "Your share"}, ${cur}`))),
            h("tbody", null, ...(part ?? whole).buckets.map((b) => h("tr", null, h("td", null, bucketName(b, whole.unit)), h("td", "hs-num", bare(b.share, cur))))),
          ),
        ),
      ),
      h("p", "muted small hs-foot", `Worked out on this device. Payments between you aren't spending.${left ? ` ${plural(left, "expense")} with no rate into ${cur} ${left === 1 ? "isn't" : "aren't"} in it.` : ""}`),
    );
  }

  /** A tap that changes what is shown: the same button keeps the keyboard's focus in the redrawn card. */
  private redraw(change: () => void, focus?: Pick): void {
    const was = document.activeElement instanceof HTMLElement && this.card.contains(document.activeElement) && document.activeElement.matches(":focus-visible") ? document.activeElement.dataset : null;
    const wantPick = was && focus !== undefined ? JSON.stringify(focus) : null;
    const wantRange = was?.range;
    change();
    this.draw();
    const el = [...this.card.querySelectorAll<HTMLElement>("button")].find((b) => (wantPick ? b.dataset.pick === wantPick : wantRange !== undefined && b.dataset.range === wantRange));
    el?.focus({ preventScroll: true });
  }

  private moreKinds(n: number): HTMLElement {
    return h("button", { class: "linkish small hs-more", attrs: { type: "button" }, onclick: () => this.redraw(() => (this.allKinds = true)) }, `${n} more`);
  }

  /** The columns: one hue, the tallest one's amount on the line above them; a picked row shows its part of each. The
   * finger (or the arrow keys) reads a column out above. */
  private columns(whole: Spend, part: Spend | null, cur: Currency, read: (b: Bucket | null) => void): HTMLElement {
    const max = Math.max(...whole.buckets.map((b) => b.share), 1);
    const shown = part ?? whole;
    const els = whole.buckets.map((b, i) => {
      const bar = h("i", `hs-col-bar${part ? " ctx" : ""}`);
      bar.style.height = b.share > 0 ? `${Math.max(1.5, (b.share / max) * 100)}%` : "0";
      const kids: HTMLElement[] = [bar];
      if (part) {
        const p = part.buckets[i]!.share;
        const on = h("i", "hs-col-bar on");
        on.style.height = p > 0 ? `${Math.max(1.5, (p / max) * 100)}%` : "0";
        kids.push(on);
      }
      return h("span", "hs-col", ...kids);
    });
    const { unit } = whole;
    const several = unit === "year" && whole.buckets.some((b) => b.from.slice(0, 4) !== b.to.slice(0, 4));
    const each = several ? "stretch" : unit;
    const box = h("div", { class: `hs-cols${els.length > 20 ? " many" : ""}`, attrs: { tabindex: "0", role: "group", "aria-label": `Spending by ${each}. The left and right arrow keys read each ${each}.` } }, ...els);
    let cur_ = -1;
    const go = (i: number) => {
      if (i === cur_) return;
      els[cur_]?.classList.remove("hit");
      cur_ = i;
      els[i]?.classList.add("hit");
      box.classList.toggle("reading", i >= 0);
      read(i < 0 ? null : shown.buckets[i]!);
    };
    const under = (x: number) => {
      const r = box.getBoundingClientRect();
      return Math.min(els.length - 1, Math.max(0, Math.floor(((x - r.left) / r.width) * els.length)));
    };
    box.addEventListener("pointermove", (e) => go(under(e.clientX)));
    box.addEventListener("pointerdown", (e) => {
      box.focus({ preventScroll: true }); // so that a tap anywhere else takes the readout back
      go(under(e.clientX));
    });
    // a finger lifted leaves its column read out until the next tap elsewhere; a mouse gone takes it back
    box.addEventListener("pointerleave", (e) => e.pointerType === "mouse" && go(-1));
    box.addEventListener("blur", () => go(-1));
    box.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (step) {
        e.preventDefault();
        go(cur_ < 0 ? (step > 0 ? 0 : els.length - 1) : Math.min(els.length - 1, Math.max(0, cur_ + step)));
      } else if (e.key === "Escape") go(-1);
    });
    const first = whole.buckets[0]!;
    const last = whole.buckets[whole.buckets.length - 1]!;
    const end = (b: Bucket, side: "from" | "to") => (unit === "month" ? `${MONTHS[Number(b.from.slice(5, 7)) - 1]!.slice(0, 3)} ${b.from.slice(0, 4)}` : unit === "year" ? b[side].slice(0, 4) : fmtDay(b[side]));
    return h(
      "div",
      "hs-cols-box",
      els.length > 1 ? h("p", "hs-cols-top", `${short(max, cur)} in the biggest ${each}`) : null,
      box,
      els.length > 1 ? h("p", "hs-cols-x", h("span", null, end(first, "from")), h("span", null, end(last, "to"))) : null,
    );
  }
}
