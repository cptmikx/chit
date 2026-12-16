// e2e for tabs (two people, no group), run by scripts/e2e.ts after its other flows, on a server of its own with
// TAB_WRITES and MEMBER_TABS on, then the same database with both off. Fixture people: Ana, Dana.
//   t1  Ana makes a group with the create key; Dana joins it (each has a passkey from a group)
//   t2  Ana starts a tab with Dana from home: exactly one passkey signature, no new passkey
//   t3  "Let Claude log here too": one signature; Ana's existing Claude link now reads the tab too
//   t4  Ana adds "Lunch 24 EUR, I paid, split evenly" with the form's four choices: one signature
//   t5  Dana opens the link: what she sees; joins with the passkey she already has: one signature
//   t6  the assistant: a write with no group on a link in two ledgers is refused; with group "Dana" it is saved
//   t7  home: People (Dana, where Ana stands) and Groups
//   t8  Ana closes it: one signature; nothing more; her link stops there; readable
//   t9  a fresh one with the balance, in every currency; Dana joins and marks a payment
//   t10 both switches off: tabs read and take entries; closing and starting are refused
// Screenshots (390 px, light and dark) go to $E2E_TAB_SHOTS when set. Nothing here writes docs/screens.
import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

type Json = any;

export interface PhoneLike {
  name: string;
  errors: string[];
  sessionId: string;
  cdp: { on(fn: (msg: Json) => void): () => void };
  goto(url: string): Promise<void>;
  eval<T = Json>(expression: string): Promise<T>;
  waitFor<T = Json>(expression: string, what: string, timeoutMs?: number): Promise<T>;
  tap(target: string | { button: string; within?: string }): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  screenshot(path: string): Promise<void>;
  send(method: string, params?: Json, timeoutMs?: number): Promise<Json>;
  passkeys(): Promise<{ count: number; signCount: number }>;
  visibleText(): Promise<string>;
}

interface ToolResult {
  text: string;
  data: Json;
  isError: boolean;
}

export interface TabKit {
  step<T>(label: string, fn: () => Promise<T>): Promise<T>;
  check(cond: unknown, what: string, detail?: unknown): boolean;
  must(cond: unknown, what: string, detail?: unknown): asserts cond;
  line(status: "PASS" | "FAIL" | "INFO" | "SKIP", text: string): void;
  openPhone(name: string): Promise<PhoneLike>;
  connect(link: string): Promise<Client>;
  tool(client: Client, name: string, args?: Json): Promise<ToolResult>;
  ok(client: Client, name: string, args?: Json): Promise<ToolResult>;
  startServer(env: { port: number; origin: string; dbPath: string; createKey: string; extra?: Record<string, string> }): Promise<ChildProcess>;
  stopProcess(child: ChildProcess | null): Promise<void>;
  freePort(): Promise<number>;
  randomText(n: number): string;
  sleep(ms: number): Promise<void>;
  dashboardReady(p: PhoneLike): Promise<{ ok: boolean; badge: string }>;
  dashInvite(p: PhoneLike, name: string): Promise<string>;
  errorOr(scope: string, found: string): string;
  hasButton(label: string): string;
}

const SHOTS = process.env.E2E_TAB_SHOTS || "";

/** The words "group" or "groups" anywhere on screen, in each of the dashboard's tabs (History, Balances, Settings). */
const GROUP_WORD = `(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
  const found = [];
  const tabs = [...document.querySelectorAll('.tabs button')];
  const was = document.querySelector('.tabs [aria-selected="true"]');
  for (const t of tabs.length ? tabs : [null]) {
    if (t) { t.click(); await frame(); await frame(); }
    const text = (document.getElementById('app') || document.body).innerText;
    for (const m of text.matchAll(/.{0,40}\\bgroups?\\b.{0,40}/gi)) found.push((t ? t.dataset.tab + ': ' : '') + m[0].replace(/\\s+/g, ' '));
  }
  if (was) { was.click(); await frame(); }
  return found;
})()`;

export async function tabsFlow(kit: TabKit, tmp: string): Promise<void> {
  const { step, check, sleep } = kit;
  const must: TabKit["must"] = kit.must;
  const port = await kit.freePort();
  const origin = `http://localhost:${port}`;
  const env = { port, origin, dbPath: join(tmp, "tabs.sqlite"), createKey: kit.randomText(40) };
  const ON = { TAB_WRITES: "on", MEMBER_TABS: "on" };
  let server: ChildProcess | null = await step(`t0. a second server on ${origin} with TAB_WRITES and MEMBER_TABS on, a temp DB`, () => kit.startServer({ ...env, extra: ON }));
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });

  /** light and dark at 390 px; `prep` puts the page where it should be before each */
  const shot = async (p: PhoneLike, name: string, prep?: () => Promise<unknown>) => {
    if (!SHOTS) return;
    for (const scheme of ["light", "dark"]) {
      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      if (prep) await prep();
      await sleep(450);
      await p.screenshot(join(SHOTS, `${name}-${scheme}.png`));
    }
    await p.send("Emulation.setEmulatedMedia", { features: [] });
  };
  const scrollTo = (p: PhoneLike, selector: string, above = 12) =>
    p.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; document.activeElement && document.activeElement.blur && document.activeElement.blur(); window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - ${above}); return true; })()`);
  const top = (p: PhoneLike) => p.eval("(() => { window.scrollTo(0, 0); return true; })()");
  const openTab = (p: PhoneLike, t: "history" | "money" | "group") => p.eval(`(() => { document.querySelector('.tabs [data-tab="${t}"]').click(); window.scrollTo(0, 0); return true; })()`);
  const noGroupWord = async (p: PhoneLike, where: string) => {
    const found = await p.eval<string[]>(GROUP_WORD);
    check(!found.length, `${where}: the word "group" appears nowhere on screen`, found);
  };
  const signs = async (p: PhoneLike) => (await p.passkeys()).signCount;

  try {
    // ------------------------------------------------------------ t1
    const ana = await kit.openPhone("Ana (tabs)");
    const dana = await kit.openPhone("Dana (tabs)");
    const t1 = await step('t1. Ana makes "Flat" with the create key and invites Dana; Dana joins: each has one passkey, from a group', async () => {
      await ana.goto(`${origin}/new#${env.createKey}`);
      await ana.waitFor("document.querySelector('#g-name')", "the create form");
      await ana.type("#g-name", "Flat");
      await ana.type("#me-name", "Ana");
      await ana.tap({ button: "Create group" });
      const anaLink = await ana.waitFor<string>(kit.errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Ana's connector link", 30_000);
      must(!anaLink.startsWith("ERROR"), "Flat is made", anaLink);
      const flat = await ana.eval<string>("location.href");
      const join = await kit.dashInvite(ana, "Dana");
      await dana.goto(join);
      await dana.waitFor(kit.hasButton("Join"), "Dana's Join button");
      await dana.tap({ button: "Join" });
      const danaLink = await dana.waitFor<string>(kit.errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Dana's connector link", 30_000);
      must(!danaLink.startsWith("ERROR"), "Dana joined Flat", danaLink);
      const a = await ana.passkeys();
      const d = await dana.passkeys();
      check(a.count === 1 && d.count === 1, "one passkey on each phone", { a, d });
      return { anaLink, danaLink, flat };
    });

    // ------------------------------------------------------------ t2
    const t2 = await step("t2. Ana's home has People with '+ With a friend'; the start page; 'Start with my passkey' asks for ONE signature and makes no passkey", async () => {
      await ana.goto(`${origin}/`);
      const home = await ana.waitFor<Json>(
        "(() => { const p = document.querySelector('.home-people'); const w = document.querySelector('.with-friend'); return p && w ? { people: p.innerText.replace(/\\s+/g, ' '), groups: document.querySelector('.home-groups')?.innerText.replace(/\\s+/g, ' ') ?? '' } : null; })()",
        "People with '+ With a friend' on Ana's home",
      );
      check(/^People/i.test(home.people) && /^Groups Flat/i.test(home.groups), "home: People first, then Groups (Flat)", home);
      await ana.tap(".with-friend");
      await ana.waitFor("location.pathname === '/tab' && document.querySelector('#tab-with')", "the start page");
      await ana.type("#tab-with", "Dana");
      const page = await ana.eval<Json>("({ band: document.querySelector('.invite-from')?.innerText, title: document.querySelector('h1.invite-name')?.innerText, me: document.querySelector('.join-as')?.innerText, lede: document.querySelector('.slip-lede')?.innerText, hint: document.querySelector('.tab-start .hint')?.innerText, primaries: document.querySelectorAll('#app .btn.primary').length })");
      check(page.band === "With a friend" && page.me === "You are Ana." && /Nobody else can join/.test(page.lede) && page.primaries === 1, "the start page: 'With a friend', 'You are Ana.', nobody else can join, one primary button", page);
      check(/One Face ID/.test(page.hint), "it says: one Face ID", page.hint);
      await noGroupWord(ana, "the start page");
      await shot(ana, "02-start", () => top(ana));
      const before = await ana.passkeys();
      await ana.tap({ button: "Start with my passkey" });
      await ana.waitFor(kit.errorOr("#app", "document.querySelector('.tab-steps') ? true : null"), "the tab's dashboard with its steps", 30_000);
      const err = await ana.eval<string | null>("document.querySelector('.status.error')?.textContent ?? null");
      must(!err, "starting worked", err);
      const after = await ana.passkeys();
      check(after.count === before.count && after.signCount === before.signCount + 1, "exactly one passkey signature, no new passkey", { before, after });
      must((await kit.dashboardReady(ana)).ok, "the tab's dashboard verifies");
      const dash = await ana.eval<string>("location.href");
      const title = await ana.eval<string>("document.querySelector('h1.band-title')?.innerText ?? ''");
      check(title === "Dana", "the title is the other person's name: Dana", title);
      const tabs = await ana.eval<string[]>("[...document.querySelectorAll('.tabs button')].map((b) => b.firstChild.textContent.trim())");
      check(tabs.join(",") === "History,Balances,Settings", "tabs: History, Balances, Settings", tabs);
      const steps = await ana.eval<Json>("[...document.querySelectorAll('.tab-step')].map((s) => ({ n: s.dataset.step, title: s.querySelector('.tab-step-title').textContent, lede: s.querySelector('.tab-step-lede').textContent, buttons: [...s.querySelectorAll('.tab-step-acts button')].map((b) => b.textContent.trim()) }))");
      check(
        steps.length === 2 && steps[0].title === "Send Dana the link" && JSON.stringify(steps[0].buttons) === JSON.stringify(["Share the link", "Later"]),
        "step 1: 'Send Dana the link' with Share the link and an equal Later",
        steps,
      );
      check(
        steps[1]?.title === "Let Claude log here too" &&
          steps[1].lede === "The same Claude link can then read and log in this tab. Anyone who uses that Claude account sees it too." &&
          JSON.stringify(steps[1].buttons) === JSON.stringify(["Let Claude log here", "Not now"]),
        "step 2: 'Let Claude log here too', in the agreed words, with an equal Not now",
        steps[1],
      );
      const joinLink = await ana.eval<string>("document.querySelector('[data-step=\"send\"] .linkbox')?.textContent.trim() ?? ''");
      must(new RegExp(`^${origin}/join/[A-Za-z0-9_-]{16,32}#[A-Za-z0-9_-]+\\.m2\\.[A-Za-z0-9_-]{43}$`).test(joinLink), "Dana's join link (m2)", joinLink.replace(/#.*/, "#..."));
      await shot(ana, "03-send-step", () => scrollTo(ana, ".tab-steps"));
      await shot(ana, "04-claude-step", () => scrollTo(ana, '[data-step="claude"]', 80));
      return { dash, joinLink, group: new URL(dash).pathname.split("/")[2]! };
    });

    // ------------------------------------------------------------ t3
    const anaMcp = await kit.connect(t1.anaLink);
    await step("t3. 'Let Claude log here': one signature; Ana's existing link now reads the tab as 'just you and Dana'", async () => {
      const g0 = await kit.ok(anaMcp, "chit_group");
      check(g0.data.groups === undefined, "before: Ana's link is in one ledger (Flat)", g0.text.split("\n")[0]);
      const s0 = await signs(ana);
      await ana.tap({ button: "Let Claude log here", within: '[data-step="claude"]' });
      const said = await ana.waitFor<string>(kit.errorOr('[data-step="claude"]', "document.querySelector('[data-step=\"claude\"] .status.ok')?.textContent.trim() || null"), "Claude step done", 30_000);
      must(!said.startsWith("ERROR"), "the link was brought in", said);
      check(/^Done\. Tell Claude: “lunch with Dana, I paid 24, split evenly”\.$/.test(said), "it says what to tell Claude", said);
      check((await signs(ana)) === s0 + 1, "one passkey signature");
      const g1 = await kit.ok(anaMcp, "chit_group");
      check(/^This link is in 2 ledgers/.test(g1.text) && /just you and Dana \(group "Dana"\)/.test(g1.text), "chit_group: 2 ledgers, the tab as 'just you and Dana'", g1.text.split("\n").slice(0, 4));
    });

    // ------------------------------------------------------------ t4
    await step("t4. Ana adds 'Lunch, 24 EUR, I paid, split evenly' with the four choices: one signature; History and Balances say it from her side", async () => {
      await ana.eval("(() => { document.querySelector('.add-card').open = true; return true; })()");
      await ana.type("#add-desc", "Lunch");
      await ana.type("#add-amt", "24");
      await ana.eval("(() => { const c = document.getElementById('add-cur'); c.value = 'EUR'; c.dispatchEvent(new Event('change')); return true; })()");
      const form = await ana.eval<Json>(
        "({ choices: [...document.querySelectorAll('#add-split4 .s4')].map((b) => ({ t: b.innerText.replace(/\\s+/g, ' ').trim(), on: b.getAttribute('aria-checked'), h: Math.round(b.getBoundingClientRect().height) })), payer: !document.getElementById('add-payer').getClientRects().length, chips: !document.getElementById('add-split').getClientRects().length, each: document.querySelector('.split4-field .add-each')?.innerText.replace(/\\s+/g, ' ') })",
      );
      check(
        JSON.stringify(form.choices.map((c: Json) => c.t)) === JSON.stringify(["I paid split evenly", "I paid Dana owes all", "Dana paid split evenly", "Dana paid I owe all"]),
        "four choices: I paid split evenly · I paid, Dana owes all · Dana paid split evenly · Dana paid, I owe all",
        form.choices,
      );
      check(form.choices[0].on === "true" && form.choices.every((c: Json) => c.h >= 44), "the first is picked; each at least 44 px tall", form.choices);
      check(form.payer === true && form.chips === true, "no 'Paid by' and no people chips on screen in their place");
      check(form.each === "Your share 12.00 EUR · Dana's 12.00 EUR", "it says each share before signing", form.each);
      await shot(ana, "05-add-four", () => scrollTo(ana, ".add-sec", 72));
      const s0 = await signs(ana);
      await ana.tap({ button: "Add with my passkey" });
      const said = await ana.waitFor<string>(kit.errorOr(".add-actions", "document.querySelector('.add-actions .status.ok')?.textContent.trim() || null"), "the entry to be saved", 30_000);
      must(!said.startsWith("ERROR"), "the lunch was added", said);
      check((await signs(ana)) === s0 + 1, "one passkey signature");
      const wait = await ana.eval<string>("document.querySelector('.tab-wait')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''");
      check(wait === "Dana hasn't joined yet · Send Dana the link", "one quiet line under the title: Dana hasn't joined yet · Send Dana the link", wait);
      const hero = await ana.eval<string>("document.querySelector('.standing')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''");
      check(/^Dana owes you 12\.00\s*EUR/.test(hero), "the header: Dana owes you 12.00 EUR", hero);
      await ana.eval("(() => { document.querySelector('.add-card').open = false; return true; })()");
      await shot(ana, "06-not-joined", () => top(ana));
      await openTab(ana, "history");
      await shot(ana, "07-history", () => scrollTo(ana, ".history-sec", 60));
      await openTab(ana, "money");
      const settle = await ana.eval<string>("document.querySelector('.settle-sec')?.innerText.replace(/\\s+/g, ' ') ?? ''");
      check(/Dana/.test(settle) && /12\.00/.test(settle), "Settle up: one line, Dana pays you 12.00", settle.slice(0, 160));
      await shot(ana, "08-balances", () => scrollTo(ana, ".settle-sec", 60));
      await noGroupWord(ana, "Ana's tab");
      await openTab(ana, "history");
    });

    // ------------------------------------------------------------ t5
    await step("t5. Dana opens the link: 'Ana started a tab with you', the lunch and her share; she joins with the passkey she has: ONE signature, no new passkey", async () => {
      await dana.goto(t2.joinLink);
      const seen = await dana.waitFor<Json>("(() => { const f = document.querySelector('.invite-from'); return f ? { from: f.innerText, title: document.querySelector('h1.invite-name').innerText, as: document.querySelector('.join-as')?.innerText, sofar: document.querySelector('.tab-sofar')?.innerText, hint: document.querySelector('.join-quiet')?.innerText, primaries: document.querySelectorAll('#app .btn.primary').length } : null; })()", "the tab's invite page");
      check(seen.from === "Ana started a tab with you" && seen.title === "You and Ana" && seen.as === "You join as Dana.", "'Ana started a tab with you' · You and Ana · You join as Dana.", seen);
      check(seen.sofar === "Lunch 24.00 EUR, your share 12.00 EUR. You owe Ana 12.00 EUR.", "it shows the lunch from her side: your share 12.00", seen.sofar);
      check(/One Face ID, with the passkey you already use/.test(seen.hint) && seen.primaries === 1, "one Face ID, with the passkey she already has", seen.hint);
      await noGroupWord(dana, "Dana's invite page");
      await shot(dana, "09-dana-invite", () => top(dana));
      const before = await dana.passkeys();
      await dana.tap({ button: "Join with my passkey" });
      await dana.waitFor(kit.errorOr("#app", "document.querySelector('.tab-steps') ? true : null"), "Dana's tab dashboard", 30_000);
      const err = await dana.eval<string | null>("document.querySelector('.status.error')?.textContent ?? null");
      must(!err, "Dana joined", err);
      const after = await dana.passkeys();
      check(after.count === before.count && after.signCount === before.signCount + 1, "exactly one signature, with her existing passkey", { before, after });
      must((await kit.dashboardReady(dana)).ok, "Dana's dashboard verifies");
      const title = await dana.eval<string>("document.querySelector('h1.band-title')?.innerText ?? ''");
      check(title === "Ana", "Dana's title: Ana", title);
      const steps = await dana.eval<string[]>("[...document.querySelectorAll('.tab-step-title')].map((t) => t.textContent)");
      check(JSON.stringify(steps) === JSON.stringify(["Let Claude log here too"]), "after joining, only 'Let Claude log here too' is offered", steps);
      await dana.tap({ button: "Not now", within: '[data-step="claude"]' });
      const later = await dana.eval<string>("document.querySelector('[data-step=\"claude\"] .tab-step-later')?.textContent ?? ''");
      check(later === "Not now. You can do it later in Settings.", "Not now: one line says where it is later", later);
      await noGroupWord(dana, "Dana's tab");
    });

    // ------------------------------------------------------------ t6
    await step("t6. The assistant on Ana's link (two ledgers): a write with no group is refused and saves nothing; with group 'Dana' it is saved and names the ledger", async () => {
      const g0 = await kit.ok(anaMcp, "chit_group", { group: "Dana" });
      const refused = await kit.tool(anaMcp, "chit_add_expense", { desc: "Taxi", total: "10", currency: "USD", paid_by: "Dana", split_equally: ["me", "Dana"], confirmed: true });
      check(refused.isError && /^Not saved: this link is in 2 ledgers, so a write must say which\. Pass group, one of: Flat, Dana \(just you and Dana\)\. Nothing was written\.$/.test(refused.text), "no group: refused, both ledgers listed, nothing written", refused.text);
      const g1 = await kit.ok(anaMcp, "chit_group", { group: "Dana" });
      check(g1.data.head_seq === g0.data.head_seq, "nothing was written", { before: g0.data.head_seq, after: g1.data.head_seq });
      const done = await kit.ok(anaMcp, "chit_add_expense", { group: "Dana", desc: "Taxi", total: "10", currency: "USD", paid_by: "Dana", split_equally: ["me", "Dana"], confirmed: true });
      check(done.data.status === "recorded" && /\nLedger: just you and Dana\n/.test(done.text), "with group 'Dana': saved, and the reply says 'Ledger: just you and Dana'", done.text.split("\n").slice(-3));
    });

    // ------------------------------------------------------------ t7
    await step("t7. Ana's home: People shows Dana with where Ana stands (refreshed in the background), Groups shows Flat", async () => {
      await ana.goto(`${origin}/`);
      const row = await ana.waitFor<string>(
        `(() => { const li = document.querySelector('.home-people li[data-g="${t2.group}"]'); const t = li && li.innerText.replace(/\\s+/g, ' ').trim(); return t && /USD/.test(t) ? t : null; })()`,
        "Dana's row with both currencies",
      );
      check(row === "Dana Dana owes you 12.00 EUR · You owe Dana 5.00 USD", "People: Dana · Dana owes you 12.00 EUR · You owe Dana 5.00 USD", row);
      await shot(ana, "01-home", () => top(ana));
    });

    // ------------------------------------------------------------ t8
    const old = await step("t8. Ana closes it in Settings: a plain confirm, one signature; nothing more can be added; her link stops there (and goes on in Flat); readable", async () => {
      const before = await kit.ok(anaMcp, "chit_balances", { group: "Dana", together: [] });
      await ana.goto(t2.dash);
      must((await kit.dashboardReady(ana)).ok, "the tab verifies");
      await openTab(ana, "group");
      await ana.tap({ button: "Close it", within: ".tab-close-sec" });
      const q = await ana.waitFor<Json>("(() => { const c = document.querySelector('.tab-confirm'); return c ? { q: c.querySelector('.tab-confirm-q').textContent, list: [...c.querySelectorAll('li')].map((l) => l.textContent), buttons: [...c.querySelectorAll('button')].map((b) => b.textContent.trim()) } : null; })()", "the close confirm");
      check(
        q.q === "Close it for good?" &&
          q.list[0] === "Nothing more can be added: not by you, not by Dana, not by Claude." &&
          q.list[1] === "What's here stays: you both can still read it and download it." &&
          JSON.stringify(q.buttons) === JSON.stringify(["Close it with my passkey", "Keep it open"]),
        "the confirm, in plain words, with 'Keep it open' beside it",
        q,
      );
      await shot(ana, "10-close-confirm", () => scrollTo(ana, ".tab-close-sec", 60));
      const s0 = await signs(ana);
      await ana.tap({ button: "Close it with my passkey" });
      const banner = await ana.waitFor<string>(kit.errorOr(".tab-close-sec", "document.querySelector('.tab-closed')?.innerText.replace(/\\s+/g, ' ').trim() || null"), "the closed banner", 30_000);
      must(!banner.startsWith("ERROR"), "closing worked", banner);
      check(/^Closed on .+ by you\. Nothing more can be added\. Everything here stays readable, for both of you\. Start fresh with the balance$/.test(banner), "the banner: Closed on … by you; nothing more; readable; Start fresh with the balance", banner);
      check((await signs(ana)) === s0 + 1, "one passkey signature");
      check(!(await ana.eval<boolean>("!!document.querySelector('.add-card')")), "no add form on a closed tab");
      await shot(ana, "11-closed", () => top(ana));
      const g = await kit.ok(anaMcp, "chit_group");
      check(g.data.groups === undefined && g.data.name === "Flat", "Ana's link: one ledger again (Flat), the closed tab gone from it", g.text.split("\n")[0]);
      await noGroupWord(ana, "the closed tab");
      return { nets: before.data.currencies.map((c: Json) => ({ cur: c.currency, net: Object.fromEntries(c.net.map((r: Json) => [r.name, r.amount])) })) };
    });

    // ------------------------------------------------------------ t9
    const closedDash = t2.dash;
    const closedGroup = t2.group;
    const freshPage = `${origin}/tab#with=Ana&from=${closedGroup}`;
    await step("t9a. Before anyone starts fresh: Dana's closed tab offers 'Start fresh with the balance'; her start page says what comes over, from her side, with her own passkey only", async () => {
      await dana.goto(closedDash);
      must((await kit.dashboardReady(dana)).ok, "Dana's closed tab verifies");
      const offer = await dana.waitFor<string>("document.querySelector('.tab-closed')?.innerText.replace(/\\s+/g, ' ').trim() || null", "Dana's closed banner");
      check(/Start fresh with the balance$/.test(offer), "Dana's banner offers 'Start fresh with the balance'", offer);
      await dana.goto(freshPage);
      const carry = await dana.waitFor<string[]>("(() => { const l = [...document.querySelectorAll('.tab-start .carry li')].map((x) => x.textContent); return l.length ? l : null; })()", "Dana's start page");
      check(JSON.stringify(carry) === JSON.stringify(["You owe Ana 12.00 EUR", "Ana owes you 5.00 USD"]), "Comes over, from Dana's side: You owe Ana 12.00 EUR · Ana owes you 5.00 USD", carry);
      const me = await dana.eval<Json>("({ me: document.querySelector('.join-as')?.innerText, pick: !!document.getElementById('tab-me'), name: document.getElementById('tab-with')?.disabled })");
      check(me.me === "You are Dana." && !me.pick && me.name === true, "only the passkey she used in it: 'You are Dana.', no picker, the name fixed", me);
    });

    await step("t9b. Ana starts fresh: the start and EUR go through, then the connection drops before USD (a start cut short): 3 signatures, 2 records stored, an error on the page", async () => {
      await ana.goto(closedDash);
      must((await kit.dashboardReady(ana)).ok, "Ana's closed tab");
      await ana.tap(".tab-closed .tab-fresh");
      const carry = await ana.waitFor<string[]>("(() => { const l = [...document.querySelectorAll('.tab-start .carry li')].map((x) => x.textContent); return l.length ? l : null; })()", "the start page with what comes over");
      check(JSON.stringify(carry) === JSON.stringify(["Dana owes you 12.00 EUR", "You owe Dana 5.00 USD"]), "Comes over: Dana owes you 12.00 EUR · You owe Dana 5.00 USD", carry);
      await noGroupWord(ana, "the start-fresh page");
      await shot(ana, "12-start-fresh", () => top(ana));
      // the second write to the new tab (the USD balance) never reaches the server
      let posts = 0;
      await ana.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/g/*/events*", requestStage: "Request" }] });
      const off = ana.cdp.on((msg) => {
        if (msg.sessionId !== ana.sessionId || msg.method !== "Fetch.requestPaused") return;
        const { requestId, request } = msg.params;
        if (request.method === "POST" && ++posts === 2) void ana.send("Fetch.failRequest", { requestId, errorReason: "InternetDisconnected" }).catch(() => {});
        else void ana.send("Fetch.continueRequest", { requestId }).catch(() => {});
      });
      const s0 = await signs(ana);
      try {
        await ana.tap({ button: "Start with my passkey" });
        const err = await ana.waitFor<string>("document.querySelector('.tab-start .status.error')?.textContent.trim() || null", "the error when USD can't be saved", 30_000);
        check(/reach the server/i.test(err), "the page says the server couldn't be reached", err);
      } finally {
        off();
        await ana.send("Fetch.disable").catch(() => {});
      }
      check((await signs(ana)) === s0 + 3, "three signatures: the start, EUR, USD (USD never arrived)", { before: s0, after: await signs(ana) });
    });

    await step("t9c. Dana's start page was open all along: she taps Start, the server says Ana got there first; her page says so and writes nothing", async () => {
      const s0 = await signs(dana);
      await dana.tap({ button: "Start with my passkey" });
      const said = await dana.waitFor<Json>("(() => { const m = document.querySelector('.message'); return m ? { title: m.querySelector('h1').textContent, text: m.querySelector('.lede').textContent } : null; })()", "the 'started fresh already' message");
      check(said.title === "Started fresh already" && said.text === "Ana already started a fresh one from this tab. Ask Ana for the link.", "'Started fresh already · Ana already started a fresh one from this tab. Ask Ana for the link.'", said);
      check((await signs(dana)) === s0 + 1, "one signature (her start, refused); no balance entry was signed", { before: s0, after: await signs(dana) });
      const kept = await dana.eval<number>("Object.keys(localStorage).filter((k) => k.startsWith('chit:g:') && JSON.parse(localStorage.getItem(k)).tab?.from).length");
      check(kept === 0, "nothing new is kept on Dana's phone", kept);
    });

    const fresh = await step("t9d. Ana opens the fresh one from home: 'The balance from before isn't all here yet', USD only; one signature finishes it, never EUR twice", async () => {
      await ana.goto(`${origin}/`);
      const href = await ana.waitFor<string>(`(() => { const li = [...document.querySelectorAll('.home-people > ul.grouplist > li[data-g]')].find((x) => x.dataset.g !== ${JSON.stringify(closedGroup)}); return li ? li.querySelector('a').href : null; })()`, "the fresh tab on home");
      await ana.goto(href);
      must((await kit.dashboardReady(ana)).ok, "the fresh tab verifies");
      const banner = await ana.waitFor<string>("document.querySelector('.tab-carry')?.innerText.replace(/\\s+/g, ' ').trim() || null", "the carry banner");
      check(/^The balance from before isn't all here yet\. Still to bring over: You owe Dana 5\.00 USD\. Bring it over with my passkey One Face ID\.$/.test(banner), "'Still to bring over: You owe Dana 5.00 USD.' with one button", banner);
      await shot(ana, "13-carry-resume", () => top(ana));
      check((await ana.eval<string | null>("document.querySelector('.tab-close-wait')?.textContent ?? null"))?.startsWith("First bring over the balance from before") === true, "it can't be cancelled before the balance is over (that would strand the rest)");
      const s0 = await signs(ana);
      await ana.tap({ button: "Bring it over with my passkey" });
      await ana.waitFor("!document.querySelector('.tab-carry')", "the banner to go once all is here", 30_000);
      check(await ana.eval<boolean>("!document.querySelector('.tab-close-wait')"), "then it can be cancelled again");
      check((await signs(ana)) === s0 + 1, "one signature", { before: s0, after: await signs(ana) });
      const carried = await ana.eval<string[]>("[...document.querySelectorAll('.history-sec .slips .trow')].map((r) => r.innerText.replace(/\\s+/g, ' ')).filter((t) => /Balance from before/.test(t))");
      check(carried.length === 2 && carried.filter((t) => /EUR/.test(t)).length === 1 && carried.filter((t) => /USD/.test(t)).length === 1, "exactly one 'Balance from before' per currency", carried);
      const hero = await ana.eval<string>("document.querySelector('.standing')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''");
      check(/^(Dana owes you 12\.00\s*EUR|You owe Dana 5\.00\s*USD)/.test(hero), "the header stands where the closed one did", hero);
      return { dash: await ana.eval<string>("location.href") };
    });

    await step("t9e. The closed tab afterwards: Dana sees 'Ana already started a fresh one. Ask Ana for the link.' in place of the button; Ana's phone links the fresh one; a phone without either passkey is told plainly", async () => {
      await dana.goto(closedDash);
      must((await kit.dashboardReady(dana)).ok, "Dana's closed tab");
      const line = await dana.waitFor<string>("(() => { const c = document.querySelector('.tab-closed .tab-continued'); return c ? c.innerText.replace(/\\s+/g, ' ').trim() : null; })()", "the continued line on Dana's closed tab");
      check(line === "Ana already started a fresh one. Ask Ana for the link.", "Dana: 'Ana already started a fresh one. Ask Ana for the link.'", line);
      check(!(await dana.eval<boolean>("!!document.querySelector('.tab-fresh')")), "no 'Start fresh' button any more on Dana's side");
      await noGroupWord(dana, "Dana's closed tab");
      await shot(dana, "14-closed-other", () => top(dana));
      await dana.goto(freshPage);
      const msg = await dana.waitFor<string>("document.querySelector('.message .lede')?.textContent || null", "Dana's start page now");
      check(msg === "Ana already started a fresh one. Ask Ana for the link.", "her start page says the same, with no button", msg);
      await ana.goto(closedDash);
      must((await kit.dashboardReady(ana)).ok, "Ana's closed tab");
      const mine = await ana.waitFor<Json>("(() => { const c = document.querySelector('.tab-closed .tab-continued'); return c ? { text: c.innerText.replace(/\\s+/g, ' ').trim(), href: c.querySelector('a')?.href } : null; })()", "the link on Ana's closed tab");
      check(mine.text === "The fresh one is on this phone. Open the fresh one" && mine.href === fresh.dash, "Ana: 'The fresh one is on this phone.' with 'Open the fresh one'", mine);
      // a phone that only has the closed tab's view link (no passkey of either person)
      const cy = await kit.openPhone("Cy (tabs)");
      await cy.goto(closedDash);
      must((await kit.dashboardReady(cy)).ok, "the view-only phone reads it");
      await cy.goto(freshPage);
      const no = await cy.waitFor<Json>("(() => { const m = document.querySelector('.message'); return m ? { title: m.querySelector('h1').textContent, text: m.querySelector('.lede').textContent } : null; })()", "the view-only phone's start page");
      check(no.title === "Not with this phone" && /^Only Ana or Dana can start it fresh, each with the passkey they used in it, and this phone doesn't have either\./.test(no.text), "a phone without either passkey: 'Not with this phone'", no);
    });

    await step("t9f. Home: the closed tab sits in 'Closed and hidden'; Ana sends Dana a new link from Settings; Dana joins and marks the EUR paid", async () => {
      await ana.goto(`${origin}/`);
      const fold = await ana.waitFor<Json>("(() => { const f = document.querySelector('.quiet-fold'); return f ? { summary: f.querySelector('summary').textContent.trim(), rows: f.querySelectorAll('li').length } : null; })()", "the quiet fold");
      check(/^Closed and hidden \(1\)$/.test(fold.summary) && fold.rows === 1, "home: 'Closed and hidden (1)' with the closed tab in it", fold);
      await shot(ana, "15-home-fold", async () => {
        await ana.eval("(() => { document.querySelector('.quiet-fold').open = true; window.scrollTo(0, 0); return true; })()");
      });
      await ana.goto(fresh.dash);
      must((await kit.dashboardReady(ana)).ok, "the fresh tab");
      await openTab(ana, "group");
      await ana.tap("#tab-send");
      const joinLink = await ana.waitFor<string>("document.querySelector('[data-step=\"send\"] .linkbox')?.textContent.trim() || null", "a new join link", 30_000);
      await dana.goto(joinLink);
      await dana.waitFor(kit.hasButton("Join with my passkey"), "Dana's Join on the fresh one");
      const sofar = await dana.eval<string>("document.querySelector('.tab-sofar')?.innerText ?? ''");
      check(sofar === "Brought over from before: You owe Ana 12.00 EUR · Ana owes you 5.00 USD.", "Dana sees what came over, from her side", sofar);
      await dana.tap({ button: "Join with my passkey" });
      await dana.waitFor(kit.errorOr("#app", "document.querySelector('.tab-steps') ? true : null"), "Dana in the fresh one", 30_000);
      must((await kit.dashboardReady(dana)).ok, "Dana's fresh tab verifies");
      check(!(await dana.eval<boolean>("!!document.querySelector('.tab-carry')")), "nothing left to bring over on Dana's side either");
      await openTab(dana, "money");
      const nets = await dana.eval<Json>("[...document.querySelectorAll('ul.transfers > li.transfer')].map((li) => li.innerText.replace(/\\s+/g, ' ').trim())");
      check(nets.length === 2, "two rows to settle, one per currency", nets);
      const want = old.nets as Array<{ cur: string; net: Record<string, number> }>;
      const eur = want.find((c) => c.cur === "EUR")!;
      const usd = want.find((c) => c.cur === "USD")!;
      check(eur.net.Ana === 1200 && eur.net.Dana === -1200 && usd.net.Ana === -500 && usd.net.Dana === 500, "the closed tab stood at Ana +12.00 EUR, -5.00 USD", want);
      const mark = await dana.eval<boolean>("(() => { const li = [...document.querySelectorAll('ul.transfers > li.transfer.markable')].find((l) => l.dataset.cur === 'EUR'); if (!li) return false; li.querySelector('.t-mark').setAttribute('data-e2e', 'tab-mark'); return true; })()");
      must(mark, "Dana's EUR row has Mark paid", nets);
      const d0 = await signs(dana);
      await dana.tap('[data-e2e="tab-mark"]');
      const q = await dana.waitFor<string>("document.querySelector('.transfer.paying .t-q')?.textContent.replace(/\\s+/g, ' ').trim() || null", "the confirm in the row");
      check(q === "You paid Ana 12.00 EUR today?", "'You paid Ana 12.00 EUR today?'", q);
      await dana.tap({ button: "Save with my passkey", within: ".transfer.paying" });
      const saved = await dana.waitFor<string>(kit.errorOr(".settle-sec", "document.querySelector('.settle-sec > .status.ok')?.textContent.trim() || null"), "the payment saved", 30_000);
      must(!saved.startsWith("ERROR"), "the payment was saved", saved);
      check((await signs(dana)) === d0 + 1, "one signature");
      const hero = await dana.eval<string>("document.querySelector('.standing')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''");
      check(/^Ana owes you 5\.00\s*USD/.test(hero), "left: Ana owes Dana 5.00 USD", hero);
    });

    // ------------------------------------------------------------ t10
    await step("t10. The same database with both switches off: the tabs read and take entries; closing is refused; /tab says it isn't on", async () => {
      await kit.stopProcess(server);
      server = null;
      server = await kit.startServer(env);
      await ana.goto(fresh.dash);
      must((await kit.dashboardReady(ana)).ok, "the fresh tab still reads and verifies");
      await ana.eval("(() => { document.querySelector('.add-card').open = true; return true; })()");
      await ana.type("#add-desc", "Coffee");
      await ana.type("#add-amt", "4");
      await ana.eval("(() => { const c = document.getElementById('add-cur'); c.value = 'EUR'; c.dispatchEvent(new Event('change')); return true; })()");
      await ana.tap({ button: "Add with my passkey" });
      const said = await ana.waitFor<string>(kit.errorOr(".add-actions", "document.querySelector('.add-actions .status.ok')?.textContent.trim() || null"), "the coffee saved", 30_000);
      check(!said.startsWith("ERROR"), "an entry in a stored tab still goes in with the switches off", said);
      await openTab(ana, "group");
      await ana.tap({ button: "Close it", within: ".tab-close-sec" });
      await ana.tap({ button: "Close it with my passkey" });
      const refused = await ana.waitFor<string>("document.querySelector('.tab-close-sec .status.error')?.textContent.trim() || null", "closing refused", 30_000);
      check(/closing a tab is not switched on/.test(refused), "closing is refused while TAB_WRITES is off", refused);
      await ana.goto(t2.dash);
      must((await kit.dashboardReady(ana)).ok, "the closed tab still reads");
      check(await ana.eval<boolean>("!!document.querySelector('.tab-closed')"), "and still says it is closed");
      await ana.goto(`${origin}/tab#with=Cy`);
      const msg = await ana.waitFor<string>("document.querySelector('.message h1')?.textContent || null", "the /tab message");
      check(msg === "Not on this server yet", "/tab: Not on this server yet", msg);
    });
  } finally {
    await kit.stopProcess(server);
  }
}
