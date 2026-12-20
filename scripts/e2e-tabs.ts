// e2e for tabs (two people, no group), run by scripts/e2e.ts after its other flows, on a server of its own with
// TAB_WRITES and MEMBER_TABS on, then the same database with both off. Fixture people: Ana, Dana.
//   t1  Ana makes a group with the create key; Dana joins it (each has a passkey from a group)
//   t2  Ana starts a tab with Dana from home: exactly one passkey signature, no new passkey
//   t3  that one signature let Ana's existing Claude link in too: it reads the tab at once, with no reconnect
//   t4  Ana adds "Lunch 24 EUR, I paid, split evenly" with the form's four choices: one signature
//   t5  Dana opens the link: what she sees; joins with the passkey she already has: one signature
//   t6  the assistant: a write with no group on a link in two ledgers is refused; with group "Dana" it is saved
//   t7  home: People (Dana, where Ana stands) and Groups
//   t7b Dana fixes the name of Ana's lunch on its card; Delete's panel speaks of the two of them; Keep it
//   t8  Ana closes it: one signature; nothing more; her link stops there; readable
//   t9  a fresh one with the balance, in every currency; Dana joins and marks a payment
//   t11 (run before t10) the assistant's own link, opened in another browser of Ana's: one signature, the assistant can
//       log at once; "Find my tabs" brings it to her phone; a second one with the same friend is never made by accident
//   t10 both switches off: tabs read and take entries; closing and starting are refused
//   t12 (--screens only) the README's start page, on a server, database and phones of its own: Ana with tabs with Dana
//       and Eli and three groups, all in EUR, a few weeks of entries; docs/screens/home.png once every number is in
// Screenshots (390 px, light and dark) go to $E2E_TAB_SHOTS when set. Only t12 writes docs/screens (home.png).
import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { readable } from "./readable.ts";

type Json = any;

export interface PhoneLike {
  name: string;
  errors: string[];
  sessionId: string;
  authenticatorId: string;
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
  const ON = { TAB_WRITES: "on", MEMBER_TABS: "on", TICK_SYNC: "on" };
  let server: ChildProcess | null = await step(`t0. a second server on ${origin} with TAB_WRITES and MEMBER_TABS on, a temp DB`, () => kit.startServer({ ...env, extra: ON }));
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });

  /** light and dark at 390 px: the screen reads well (scripts/readable.ts), and a picture of it when $E2E_TAB_SHOTS is
   * set; `prep` puts the page where it should be before each */
  const shot = async (p: PhoneLike, name: string, prep?: () => Promise<unknown>) => {
    for (const scheme of ["light", "dark"]) {
      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      if (prep) await prep();
      await sleep(SHOTS ? 450 : 300);
      const r = await p.eval<Json>(readable("body"));
      check(r.problems.length === 0 && r.texts > 0, `${name} reads well (${scheme})`, r.problems);
      if (SHOTS) await p.screenshot(join(SHOTS, `${name}-${scheme}.png`));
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
  const noGroupWordIn = async (p: PhoneLike, selector: string) => {
    const text = await p.eval<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
    check(text !== "" && !/\bgroups?\b/i.test(text), `${selector}: no word "group"`, text);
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
      const opt = await ana.eval<Json>("(() => { const l = document.querySelector('.tab-claude-opt'); const b = document.querySelector('#tab-claude'); return l && b ? { seen: l.getClientRects().length > 0, on: b.checked, text: l.innerText.replace(/\\s+/g, ' ').trim(), h: Math.round(l.getBoundingClientRect().height) } : null; })()");
      check(
        opt?.seen && opt.on && opt.h >= 44 && opt.text === "Claude can log here too Your Claude link reads and logs in this tab. Anyone who uses that Claude account sees it too.",
        "a ticked box says Claude can log here too, and who sees it then",
        opt,
      );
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
        steps.length === 1 && steps[0].title === "Send Dana the link" && JSON.stringify(steps[0].buttons) === JSON.stringify(["Share the link", "Later"]),
        "one step: 'Send Dana the link' with Share the link and an equal Later",
        steps,
      );
      const inNow = await ana.eval<string>("document.querySelector('.tab-claude-in')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''");
      check(inNow === "Claude can log here now: “lunch with Dana, I paid 24, split evenly”.", "it says Claude can log here now, and what to tell it", inNow);
      const joinLink = await ana.eval<string>("document.querySelector('[data-step=\"send\"] .linkbox')?.textContent.trim() ?? ''");
      must(new RegExp(`^${origin}/join/[A-Za-z0-9_-]{16,32}#[A-Za-z0-9_-]+\\.m2\\.[A-Za-z0-9_-]{43}$`).test(joinLink), "Dana's join link (m2)", joinLink.replace(/#.*/, "#..."));
      await shot(ana, "03-send-step", () => scrollTo(ana, ".tab-steps"));
      return { dash, joinLink, group: new URL(dash).pathname.split("/")[2]! };
    });

    // ------------------------------------------------------------ t3
    const anaMcp = await kit.connect(t1.anaLink);
    await step("t3. Ana's existing link, with nothing more done and no reconnect, reads the tab as 'just you and Dana'", async () => {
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
      await dana.waitFor("document.querySelector('[data-step=\"claude\"]') ? true : null", "Dana's Claude step, once her records were read");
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

    // ------------------------------------------------------------ t7b
    await step("t7b. Dana fixes the name of Ana's lunch on its History card (Fix, the form, one signature); the line on whose it is speaks of the two of them; Delete on the taxi opens its panel, Keep it writes nothing", async () => {
      must((await kit.dashboardReady(dana)).ok, "Dana's tab verifies");
      await openTab(dana, "history");
      const find = (desc: string) => `(() => { const e = [...document.querySelectorAll('.history-sec article.entry:not(.voided)')].find((a) => a.querySelector('summary .desc')?.textContent.trim() === ${JSON.stringify(desc)}); return e ? Number(e.id.slice(1)) : null; })()`;
      const lunch = await dana.waitFor<number>(find("Lunch"), "the lunch in Dana's History");
      await dana.tap(`#e${lunch} > details > summary`);
      await dana.waitFor(`document.querySelector('#e${lunch} .ent-fix') || null`, "Fix on the opened card");
      await dana.tap(`#e${lunch} .ent-fix`);
      const who = await dana.waitFor<string>(`document.querySelector('#e${lunch} .fix-form .edit-who')?.textContent ?? null`, "the fix form");
      check(who === "Ana added this, and sees that you changed it.", "'Ana added this, and sees that you changed it.'", who);
      await noGroupWordIn(dana, `#e${lunch} .fix-form`);
      await dana.type("#fix-desc", "Lunch by the river");
      await shot(dana, "07b-fix-tab", () => scrollTo(dana, `#e${lunch} .fix-form`, 90));
      const s0 = await signs(dana);
      await dana.tap({ button: "Save with my passkey", within: `#e${lunch}` });
      const said = await dana.waitFor<string>(`(() => { const t = document.querySelector('.ent-said .status')?.textContent.trim() ?? ''; const e = document.querySelector('.fix-form .status.error')?.textContent.trim(); return e ? 'ERROR: ' + e : t || null; })()`, "the fix saved", 30_000);
      check(said === `Saved. It takes the place of #${lunch}.` && (await signs(dana)) === s0 + 1, "saved in its place, one signature", said);
      const g = await kit.ok(anaMcp, "chit_history", { group: "Dana", limit: 5 });
      const now = (g.data.entries as Json[]).find((e) => e.replaces === lunch);
      check(now?.desc === "Lunch by the river" && now.total === 2400 && now.actor_name === "Dana", "the record: 'Lunch by the river', 24.00 EUR as before, by Dana", now);
      const taxi = await dana.waitFor<number>(find("Taxi"), "the taxi in Dana's History");
      await dana.tap(`#e${taxi} > details > summary`);
      await dana.waitFor(`document.querySelector('#e${taxi} .ent-del') || null`, "Delete on the taxi");
      await dana.tap(`#e${taxi} .ent-del`);
      const del = await dana.waitFor<string>(`document.querySelector('#e${taxi} .ent-edit .edit-who')?.textContent ?? null`, "the delete panel");
      check(del === "Ana added this, and sees that you deleted it.", "'Ana added this, and sees that you deleted it.'", del);
      await noGroupWordIn(dana, `#e${taxi} .ent-edit`);
      await dana.tap({ button: "Keep it", within: `#e${taxi}` });
      await dana.waitFor(`!document.querySelector('#e${taxi} .ent-edit') || null`, "the panel to close");
      check((await signs(dana)) === s0 + 1, "Keep it signs nothing");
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
      // meanwhile Dana has a fix of the lunch open on her phone
      await openTab(dana, "history");
      const river = await dana.waitFor<number>("(() => { const e = [...document.querySelectorAll('.history-sec article.entry:not(.voided)')].find((a) => a.querySelector('summary .desc')?.textContent.trim() === 'Lunch by the river'); return e ? Number(e.id.slice(1)) : null; })()", "the lunch in Dana's History");
      if (!(await dana.eval<boolean>(`!!document.querySelector('#e${river} > details')?.open`))) await dana.tap(`#e${river} > details > summary`);
      await dana.waitFor(`document.querySelector('#e${river} .ent-fix') || null`, "Fix on Dana's card");
      await dana.tap(`#e${river} .ent-fix`);
      await dana.waitFor("document.getElementById('fix-desc')", "Dana's fix form");
      await dana.type("#fix-desc", "Lunch by the lake");
      const d0 = await signs(dana);
      const s0 = await signs(ana);
      await ana.tap({ button: "Close it with my passkey" });
      const banner = await ana.waitFor<string>(kit.errorOr(".tab-close-sec", "document.querySelector('.tab-closed')?.innerText.replace(/\\s+/g, ' ').trim() || null"), "the closed banner", 30_000);
      must(!banner.startsWith("ERROR"), "closing worked", banner);
      check(/^Closed on .+ by you\. Nothing more can be added\. Everything here stays readable, for both of you\. Start fresh with the balance$/.test(banner), "the banner: Closed on … by you; nothing more; readable; Start fresh with the balance", banner);
      check((await signs(ana)) === s0 + 1, "one passkey signature");
      check(!(await ana.eval<boolean>("!!document.querySelector('.add-card')")), "no add form on a closed tab");
      await shot(ana, "11-closed", () => top(ana));
      await openTab(ana, "history");
      const first = await ana.eval<number>("Number(document.querySelector('.history-sec article.entry:not(.voided)')?.id.slice(1) ?? 0)");
      await ana.tap(`#e${first} > details > summary`);
      await ana.waitFor(`document.querySelector('#e${first} > details')?.open || null`, "a card to open on the closed tab");
      check(!(await ana.eval<boolean>(`!!document.querySelector('#e${first} .ent-acts')`)), "a closed tab: an opened card offers neither Fix nor Delete");
      // Dana saves her fix after the close (tapped in the page: it may have heard of the close already): said in its place, no passkey
      await dana.eval(`(() => { document.querySelector('#e${river} .fix-form .add-actions .btn.primary')?.click(); return true; })()`);
      const late = await dana.waitFor<string>(`document.querySelector('#e${river} .ent-said .status')?.textContent.trim() || null`, "what Dana's card says", 30_000);
      check(late === "Ana closed this tab, so nothing more can be added. Nothing was signed." && (await signs(dana)) === d0, "Dana's fix, saved after the close: 'Ana closed this tab, so nothing more can be added. Nothing was signed.', no passkey", late);
      await openTab(ana, "money");
      const settle = await ana.eval<Json>("({ rows: document.querySelectorAll('ul.transfers > li.transfer').length, marks: document.querySelectorAll('ul.transfers .t-mark').length })");
      check(settle.rows > 0 && settle.marks === 0, "Settle up on the closed tab: the balances, and no Mark paid (nothing more can be added)", settle);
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

    await step("t9g. Flat grows to three while Ana has 'Dana paid, I owe all' typed in: the ordinary form keeps it (paid by Dana, only Ana in)", async () => {
      await ana.goto(t1.flat);
      must((await kit.dashboardReady(ana)).ok, "Flat verifies");
      await ana.eval("(() => { document.querySelector('.add-card').open = true; return true; })()");
      await ana.type("#add-desc", "Tickets");
      await ana.type("#add-amt", "30");
      await ana.tap('#add-split4 [data-c="them-all"]');
      await kit.dashInvite(ana, "Eli");
      await openTab(ana, "history");
      const form = await ana.waitFor<Json>("(() => { const p = document.querySelector('#add-payer'); if (!p.getClientRects().length) return null; return { payer: p.selectedOptions[0].textContent, amt: document.querySelector('#add-amt').value, sum: document.querySelector('.more-sum').textContent, on: [...document.querySelectorAll('#add-split .pchip[aria-pressed=\"true\"]')].map((c) => c.querySelector('.pchip-n').textContent) }; })()", "the ordinary form, three people");
      check(form.payer === "Dana" && form.amt === "30" && JSON.stringify(form.on) === '["Ana"]' && /Ana$/.test(form.sum), "paid by Dana, only Ana in, the amount still there", form);
    });

    await step("t9h. Flat of three: 10.00 split three ways says who has the odd cent; Ana's keys (paid by her, all hers) stay all hers through a fix while Eli's invite is cancelled and Flat becomes two: the money is signed exactly as it was", async () => {
      // the add form t9g left typed: all three in, 10.00
      await ana.type("#add-amt", "10");
      const flip = (who: string[]) => ana.eval(`(() => { for (const c of document.querySelectorAll('#add-split .pchip')) if (${JSON.stringify(who)}.includes(c.querySelector('.pchip-n').textContent)) c.click(); return true; })()`);
      await flip(["Dana", "Eli"]);
      const three = await ana.eval<string>("document.querySelector('.add-card .add-each')?.textContent.replace(/\\s+/g, ' ').trim() ?? ''");
      check(/^3\.33 ([A-Z]{3}) each, split evenly between 3 \(Ana 3\.34 \1\)$/.test(three), "'3.33 each, split evenly between 3 (Ana 3.34)', not 3.34 each", three);
      await flip(["Dana", "Eli"]);
      await ana.type("#add-amt", "30");
      const keys = await kit.ok(anaMcp, "chit_add_expense", { group: "Flat", desc: "Keys", currency: "EUR", total: "10", paid_by: "me", split_equally: ["me"], confirmed: true });
      must(keys.data?.status === "recorded", "Ana's assistant logs the keys, all hers", keys.text);
      const seq = keys.data.seq as number;
      const record = async (n: number) => ((await kit.ok(anaMcp, "chit_record", { group: "Flat", after_seq: n - 1, limit: 3 })).data.events as Json[]).find((e) => e.seq === n);
      const was = await record(seq);
      await ana.goto(t1.flat);
      must((await kit.dashboardReady(ana)).ok, "Flat verifies");
      await openTab(ana, "history");
      await ana.waitFor(`document.querySelector('#e${seq} > details') || null`, "the keys in History");
      await ana.tap(`#e${seq} > details > summary`);
      await ana.waitFor(`document.querySelector('#e${seq} .ent-fix') || null`, "Fix on the keys");
      await ana.tap(`#e${seq} .ent-fix`);
      await ana.waitFor("document.getElementById('fix-desc')", "the keys' fix form");
      await ana.type("#fix-desc", "Keys, two copies");
      // Eli's invite cancelled while the form is open: Flat is two again
      await openTab(ana, "group");
      const cancelled = await ana.eval<boolean>("(() => { const li = [...document.querySelectorAll('ul.members > li.member')].find((l) => l.querySelector('.m-name')?.firstChild?.textContent === 'Eli'); const b = li && [...li.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Cancel invite'); if (!b) return false; b.click(); return true; })()");
      must(cancelled, "Eli has 'Cancel invite'");
      await ana.waitFor("(() => { const t = [...document.querySelectorAll('ul.members > li.member')].map((l) => l.innerText.replace(/\\s+/g, ' ')).join(' | '); return /Eli invite cancelled/.test(t) || null; })()", "Eli's invite cancelled", 30_000);
      await openTab(ana, "history");
      const form = await ana.waitFor<Json>(`(() => { const f = document.querySelector('#e${seq} .fix-form'); if (!f) return null; return { desc: document.getElementById('fix-desc').value, four: !f.querySelector('.split4-field').hidden, rows: [...f.querySelectorAll('.sp-rows:not([hidden]) .sp-in')].map((i) => i.value) }; })()`, "the fix form after Flat became two");
      check(form.desc === "Keys, two copies" && !form.four && JSON.stringify(form.rows.filter(Boolean)) === '["10.00"]', "the form keeps what was typed, and the keys as all Ana's (by amounts, not 'half each')", form);
      await shot(ana, "12c-fix-two-now", () => scrollTo(ana, `#e${seq} .fix-form`, 90));
      const s0 = await signs(ana);
      await ana.eval(`(() => { document.querySelector('#e${seq} .fix-form .add-actions .btn.primary')?.click(); return true; })()`);
      const said = await ana.waitFor<string>(`(() => { const t = document.querySelector('.ent-said .status')?.textContent.trim() ?? ''; const e = document.querySelector('#e${seq} .fix-form .status.error')?.textContent.trim(); return e ? 'ERROR: ' + e : t || null; })()`, "the fix saved", 30_000);
      check(said === `Saved. It takes the place of #${seq}.` && (await signs(ana)) === s0 + 1, "saved, one signature", said);
      const now = ((await kit.ok(anaMcp, "chit_record", { group: "Flat", after_seq: seq, limit: 5 })).data.events as Json[]).find((e) => e.body?.replaces === seq);
      const rest = (b: Json) => { const { desc: _d, replaces: _r, ...x } = b; return JSON.stringify(Object.entries(x).sort()); };
      check(now?.body.desc === "Keys, two copies" && now.body.replaces === seq && rest(now.body) === rest(was.body), "the correction: the new name, and the money byte for byte as it was (paid by Ana, all Ana's)", { was: was?.body, now: now?.body });
    });

    // ------------------------------------------------------------ t10
    // ------------------------------------------------------------ t11
    /** Another browser of the same person: their passkey, and Flat opened there with "This is me". */
    const otherBrowser = async (from: PhoneLike, name: string): Promise<PhoneLike> => {
      const { credentials } = await from.send("WebAuthn.getCredentials", { authenticatorId: from.authenticatorId });
      const p = await kit.openPhone(name);
      for (const c of credentials) {
        await p.send("WebAuthn.addCredential", {
          authenticatorId: p.authenticatorId,
          credential: { credentialId: c.credentialId, isResidentCredential: true, rpId: c.rpId, privateKey: c.privateKey, userHandle: c.userHandle, signCount: c.signCount },
        });
      }
      await p.goto(t1.flat);
      must((await kit.dashboardReady(p)).ok, `Flat in ${name}`);
      await p.waitFor(kit.hasButton("This is me: use my passkey"), "'This is me'");
      await p.tap({ button: "This is me: use my passkey" });
      await p.waitFor(kit.errorOr("#app", "!!document.querySelector('#link-label') || null"), "known there", 30_000);
      return p;
    };
    const rows = (p: PhoneLike) => p.eval<string[]>("[...document.querySelectorAll('.home-people li[data-g] .gl-name')].map((x) => x.textContent)");
    const message = "(() => { const m = document.querySelector('.tab-have'); return m ? { title: m.querySelector('h1').textContent, text: m.querySelector('.lede').textContent, buttons: [...m.querySelectorAll('button, a.btn')].map((b) => b.textContent.trim()) } : null; })()";

    await step("t11a. The assistant gives Ana a link for Cy; she opens it in another browser: one signature, and the same assistant logs there at once", async () => {
      const asked = await kit.ok(anaMcp, "chit_start_tab", { with: "Cy" });
      check(new RegExp(`^${origin}/tab#with=Cy&link=[A-Za-z0-9_-]{43}$`).test(asked.data.url), "the link names the friend and which connector asked (its public key)", asked.data.url);
      const laptop = await otherBrowser(ana, "Ana's laptop (tabs)");
      await laptop.goto(asked.data.url);
      await laptop.waitFor(kit.hasButton("Start with my passkey"), "the start page in the other browser");
      check(await laptop.eval<boolean>("document.querySelector('#tab-claude').checked && document.querySelector('.tab-claude-opt').getClientRects().length > 0 && !document.querySelector('.tab-claude-none').getClientRects().length"), "'Claude can log here too' is there and ticked, though this browser never made the link");
      await shot(laptop, "16-asked", () => top(laptop));
      const s0 = await signs(laptop);
      await laptop.tap({ button: "Start with my passkey" });
      const said = await laptop.waitFor<string>(kit.errorOr("#app", "document.querySelector('.tab-claude-in')?.innerText.trim() || null"), "started", 30_000);
      check(said === "Claude can log here now. Go back to it and say “done”.", "'Claude can log here now. Go back to it and say “done”.'", said);
      check((await signs(laptop)) === s0 + 1, "one signature for both");
      const done = await kit.ok(anaMcp, "chit_add_expense", { group: "Cy", desc: "Museum", total: "18", currency: "EUR", paid_by: "Cy", split_equally: ["me", "Cy"], confirmed: true });
      check(done.data.status === "recorded" && /just you and Cy/.test(done.text), "the assistant logs with group 'Cy', no reconnect", done.text.split("\n").slice(-3));
    });

    await step("t11b. Ana's phone, linked by what she signed on it, lists it by itself; a phone never linked doesn't until 'Find my tabs', one signature, which then holds for her ticks in every record too", async () => {
      await ana.goto(`${origin}/`);
      const signed0 = await signs(ana);
      const cyGroup = await ana.waitFor<string>("[...document.querySelectorAll('.home-people li[data-g]')].find((x) => x.querySelector('.gl-name').textContent === 'Cy')?.dataset.g ?? null", "Cy on home by itself");
      check((await signs(ana)) === signed0 && !(await ana.eval<boolean>("!!document.querySelector('.find-tabs button')")), "no signature asked for, and no button");
      // her phone as an older build left it: nothing on it is linked, and Cy never came
      await ana.eval(`(() => { for (const k of Object.keys(localStorage)) { if (k === 'chit:g:${cyGroup}' || k.startsWith('chit:tick-sync:')) { localStorage.removeItem(k); continue; } if (!k.startsWith('chit:g:')) continue; const g = JSON.parse(localStorage.getItem(k)); for (const f of ['tick_link', 'tabs_link', 'tabs_dead']) delete g[f]; localStorage.setItem(k, JSON.stringify(g)); } return true; })()`);
      await ana.goto(`${origin}/`);
      await ana.waitFor("document.querySelector('.find-tabs button') ? true : null", "'Find my tabs' on home");
      check(!(await rows(ana)).includes("Cy"), "Cy isn't here yet", await rows(ana));
      await noGroupWordIn(ana, ".find-tabs");
      await shot(ana, "17-find", () => scrollTo(ana, ".find-tabs", 200));
      const s0 = await signs(ana);
      await ana.tap({ button: "Find my tabs" });
      const row = await ana.waitFor<string>(
        kit.errorOr(".find-tabs", "(() => { const li = [...document.querySelectorAll('.home-people li[data-g]')].find((x) => x.querySelector('.gl-name').textContent === 'Cy'); return li && li.querySelector('.gl-sum') ? li.innerText.replace(/\\s+/g, ' ').trim() : null; })()"),
        "Cy on home",
        30_000,
      );
      check(row === "Cy You owe Cy 9.00 EUR · Cy hasn't joined yet", "People: Cy · You owe Cy 9.00 EUR · Cy hasn't joined yet", row);
      check((await signs(ana)) === s0 + 1, "one signature");
      check(!(await ana.eval<boolean>("!!document.querySelector('.find-tabs button')")), "the button is gone");
      // that one proof is the person's, not one record's: her ticks with Cy go up with it, nothing more asked
      const cyDash = await ana.eval<string>(`document.querySelector('.home-people li[data-g="${cyGroup}"] a').href`);
      await ana.goto(cyDash);
      await ana.waitFor(`JSON.parse(localStorage.getItem('chit:g:${cyGroup}') || '{}').tick_link && localStorage.getItem('chit:tick-sync:${cyGroup}') ? true : null`, "the tab with Cy linked by the same proof");
      check((await signs(ana)) === s0 + 1 && !(await ana.eval<boolean>("!!document.querySelector('.tick-sync')")), "still the one signature; nothing says the ticks are only here");
      await ana.goto(`${origin}/tab#with=cy`);
      const have = await ana.waitFor<Json>(message, "'You already have one'");
      check(have.title === "You already have one with Cy" && have.text === "Claude can log here already." && JSON.stringify(have.buttons) === JSON.stringify(["Open you and Cy", "A different Cy? Start a new one"]), "starting another with Cy leads to the one she has", have);
    });

    await step("t11c. Dana has one with Ben that Claude isn't in, made in another browser; the assistant's link on her phone: no second one is made, one more signature lets Claude into it", async () => {
      const danaMcp = await kit.connect(t1.danaLink);
      const laptop = await otherBrowser(dana, "Dana's laptop (tabs)");
      await laptop.goto(`${origin}/tab#with=Ben`);
      await laptop.waitFor(kit.hasButton("Start with my passkey"), "the start page");
      await laptop.tap(".tab-claude-opt");
      check(!(await laptop.eval<boolean>("document.querySelector('#tab-claude').checked")), "she unticks Claude");
      await laptop.tap({ button: "Start with my passkey" });
      await laptop.waitFor(kit.errorOr("#app", "document.querySelector('.tab-steps') ? true : null"), "started", 30_000);
      check(!(await laptop.eval<boolean>("!!document.querySelector('.tab-claude-in, .tab-noclaude')")), "nothing about Claude: she said no");
      const made = new URL(await laptop.eval<string>("location.href")).pathname.split("/")[2]!;
      const asked = await kit.ok(danaMcp, "chit_start_tab", { with: "Ben" });
      check(asked.data.status === "link", "the assistant isn't told of a tab it isn't in", asked.text.split("\n")[0]);
      // her phone as an older build left it: not linked, so it never heard of the one from the laptop
      await dana.eval(`(() => { for (const k of Object.keys(localStorage)) { if (k === 'chit:g:${made}') { localStorage.removeItem(k); continue; } if (!k.startsWith('chit:g:')) continue; const g = JSON.parse(localStorage.getItem(k)); for (const f of ['tick_link', 'tabs_link', 'tabs_dead']) delete g[f]; localStorage.setItem(k, JSON.stringify(g)); } return true; })()`);
      await dana.goto(asked.data.url);
      await dana.waitFor(kit.hasButton("Start with my passkey"), "the start page on her phone, which doesn't know that one");
      await dana.tap({ button: "Start with my passkey" });
      const have = await dana.waitFor<Json>(message, "'You already have one'", 30_000);
      check(
        have.title === "You already have one with Ben" && /^Claude isn't in it yet\. The same Claude link can then read and log/.test(have.text) && have.buttons[0] === "Let Claude log here",
        "no second one: 'You already have one with Ben', with 'Let Claude log here'",
        have,
      );
      await noGroupWord(dana, "the 'already have one' page");
      await shot(dana, "18-have-one", () => top(dana));
      const href = await dana.eval<string>("document.querySelector('.tab-have a.btn').href");
      check(new URL(href).pathname.split("/")[2] === made, "it is the one from the other browser", href.replace(/#.*/, "#..."));
      await dana.goto(href);
      const line = await dana.waitFor<string>("document.querySelector('.tab-noclaude')?.innerText.replace(/\\s+/g, ' ').trim() || null", "the line under its title");
      check(line === "Claude can't see this yet · Let Claude log here", "opened: 'Claude can't see this yet · Let Claude log here'", line);
      await shot(dana, "19-noclaude", () => top(dana));
      await dana.goto(asked.data.url);
      await dana.waitFor(message, "'You already have one', at once now");
      const s0 = await signs(dana);
      await dana.tap({ button: "Let Claude log here" });
      const said = await dana.waitFor<string>(kit.errorOr(".tab-have", "document.querySelector('.tab-have .status.ok')?.textContent.trim() || null"), "Claude let in", 30_000);
      check(said === "Done: Claude can log here now. Go back to it and say “done”.", "'Done: Claude can log here now. Go back to it and say “done”.'", said);
      check((await signs(dana)) === s0 + 1, "one signature");
      const g = await kit.ok(danaMcp, "chit_group", { group: "Ben" });
      check(/just you and Ben/.test(g.text), "the same assistant reads it at once, by name", g.text.split("\n")[0]);
    });

    await step("t11d. Ana's home across all of it: the number on top is what the rows add up to, what she spent by kind and by place; drawn at once the next time, and gone with 'Not you?'", async () => {
      const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
      const add = (o: Json) => kit.ok(anaMcp, "chit_add_expense", { group: "Flat", currency: "EUR", paid_by: "me", split_equally: ["me", "Dana"], confirmed: true, ...o });
      await add({ desc: "Rent", total: "640", kind: "stay", date: day(44), paid_by: "Dana" });
      await add({ desc: "Big shop", total: "96.40", kind: "groceries", date: day(20) });
      await add({ desc: "Dinner", total: "58", kind: "food", date: day(9) });
      await add({ desc: "Bus passes", total: "44", kind: "transport", date: day(2) });
      const BAND = "(() => { const b = document.querySelector('.home-stand'); const t = (q) => b?.querySelector(q)?.textContent.replace(/\\s+/g, ' ').trim() ?? ''; return b && b.querySelector('.hero-amt') ? { label: t('.st-label'), amount: t('.hero-amt'), get: t('.stand-two p:first-child b'), owe: t('.stand-two p:last-child b'), sub: t('.st-sub') } : null; })()";
      const CARD = "(() => { const c = document.querySelector('.home-spend'); if (!c || c.hidden || !c.querySelector('.hs-total')) return null; const t = (e) => e.textContent.replace(/\\s+/g, ' ').trim(); return { title: t(c.querySelector('.hs-k')), total: t(c.querySelector('.hs-total')), sub: t(c.querySelector('.hs-sub')), kinds: [...c.querySelectorAll('.hs-rows:not(.hs-where) .hs-row')].map((r) => t(r.querySelector('.hs-name')) + ' ' + t(r.querySelector('.hs-val'))), where: [...c.querySelectorAll('.hs-where .hs-row')].map((r) => t(r.querySelector('.hs-name')) + ' ' + t(r.querySelector('.hs-val'))), ranges: [...c.querySelectorAll('.hs-range button')].map(t), cols: c.querySelectorAll('.hs-col').length }; })()";
      await ana.goto(`${origin}/`);
      await ana.waitFor("/Dana/.test(document.querySelector('.home-groups li .gl-sum')?.textContent ?? '') || null", "Flat's row, refreshed here without opening it");
      const band = await ana.waitFor<Json>(BAND, "the number on top");
      const rowTexts = await ana.eval<string[]>("[...document.querySelectorAll('.home-people > ul li .gl-sum, .home-groups > ul li .gl-sum')].map((x) => x.textContent)");
      // the rows in words, added up here in cents: "Dana owes you 12.00 EUR" counts up, "You owe Dana 5.00 EUR" down
      let get = 0;
      let owe = 0;
      for (const m of rowTexts.join(" · ").matchAll(/(You owe [^·]*?|[^·]*? owes you) ([\d,]+\.\d\d) EUR/g)) {
        const c = Math.round(Number(m[2]!.replace(/,/g, "")) * 100);
        if (m[1]!.startsWith("You owe")) owe += c;
        else get += c;
      }
      const eur = (c: number) => (c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      check(get + owe > 0 && band.amount === `${eur(Math.abs(get - owe))} EUR` && band.label === (get > owe ? "All together, you get back" : "All together, you owe"), "the number on top is the rows added up", { band, rowTexts, get, owe });
      check(!get || !owe || (band.get === eur(get) && band.owe === eur(owe)), "and what is owed to her and what she owes, apart", { band, get, owe });
      check(/USD/.test(rowTexts.join(" ")) === /^Not in it, no rate into EUR: .*USD/.test(band.sub), "dollars with no rate are named, not added", { band, rowTexts });
      const card = await ana.waitFor<Json>(CARD, "what she spent");
      check(card.kinds[0] === "Places to stay 320" && card.kinds.includes("Groceries 48") && card.kinds.includes("Getting around 22") && card.where[0].startsWith("Flat ") && card.ranges.join() === "30 days,All", "by kind (her halves), by place, two ranges", card);
      await shot(ana, "21-numbers", () => top(ana));
      await shot(ana, "22-spent", () => scrollTo(ana, ".home-spend"));
      await ana.tap('.hs-range [data-range="30d"]');
      const month = await ana.eval<Json>(CARD);
      check(month.cols <= 30 && !month.kinds.some((k: string) => k.startsWith("Places")) && month.kinds[0] === "Groceries 48", "30 days: the rent before that is out", month);
      await ana.tap(".hs-rows .hs-row");
      const one = await ana.eval<Json>(CARD);
      check(one.title === "Groceries" && one.total === "48.20 EUR" && /^1 expense · \d+% of your spending$/.test(one.sub), "a kind tapped is read out on top", one);
      await shot(ana, "23-one-kind", () => scrollTo(ana, ".home-spend"));
      await ana.tap('.hs-range [data-range="all"]');

      // the next visit: no "Adding it up…", the same numbers in the very first picture, and nothing drawn twice; a table
      // opened meanwhile stays open (watched from the page's first moment)
      const watch = await ana.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.__draws = []; window.__top = []; new MutationObserver((l) => { for (const m of l) { const e = m.target.closest && m.target.closest('.home-stand, .home-spend, .home-cur'); if (e && m.target === e && m.addedNodes.length) window.__draws.push(e.className); } const t = document.querySelector('.home-stand')?.innerText; if (t && t !== window.__top.at(-1)) window.__top.push(t); }).observe(document, { childList: true, subtree: true });`,
      });
      await ana.goto(`${origin}/`);
      const again = await ana.waitFor<Json>(BAND, "the number on top again");
      await ana.eval("(() => { document.querySelector('.hs-table').open = true; return true; })()");
      check(JSON.stringify(again) === JSON.stringify(band), "the same numbers at once", { again, band });
      await sleep(1500);
      const seen = await ana.eval<Json>("({ draws: window.__draws, top: window.__top, open: document.querySelector('.hs-table').open, kept: Object.keys(JSON.parse(localStorage.getItem('chit:home-stats')).slices).length })");
      check(seen.top.length === 1 && seen.draws.filter((d: string) => d.includes("home-stand")).length <= 1 && seen.draws.filter((d: string) => d.includes("home-spend")).length <= 1 && seen.open === true, "drawn once, and left alone by the check that follows", seen);
      await ana.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: watch.identifier });

      // the same words as on Flat's own page
      const flatRow = await ana.eval<string>("document.querySelector('.home-groups li .gl-sum').textContent");
      await ana.goto(t1.flat);
      must((await kit.dashboardReady(ana)).ok, "Flat");
      const head = await ana.eval<string>("(document.querySelector('.standing .st-label').textContent + ' ' + (document.querySelector('.standing .hero-amt')?.textContent ?? '')).trim()");
      check(head === flatRow, "Flat's row says what Flat's page says", { head, flatRow });

      // dollars on top: what has no rate into them is named instead
      await ana.goto(`${origin}/`);
      await ana.waitFor(BAND, "the number on top");
      await ana.eval("(() => { const s = document.querySelector('.cur-pick'); s.value = 'USD'; s.dispatchEvent(new Event('change')); return true; })()");
      const usd = await ana.waitFor<string>("(() => { const t = document.querySelector('.home-stand').textContent; return /no rate into USD/.test(t) ? t : null; })()", "in USD");
      check(/EUR/.test(usd), "USD picked: the euros are named", usd);
      await ana.goto(`${origin}/`);
      check((await ana.waitFor<string>("document.querySelector('.cur-pick')?.value || null", "the pick")) === "USD", "the currency picked stays");
      await ana.eval("(() => { const s = document.querySelector('.cur-pick'); s.value = 'EUR'; s.dispatchEvent(new Event('change')); return true; })()");
      await ana.waitFor("/no rate into EUR/.test(document.querySelector('.home-stand').textContent) || !/no rate/.test(document.querySelector('.home-stand').textContent) || null", "EUR again");

      // another phone of hers, unlinked in Flat: none of its numbers stay, on the page or in the browser
      const p = await otherBrowser(ana, "Ana's old phone (tabs)");
      await p.goto(`${origin}/`);
      await p.waitFor(CARD, "her numbers there");
      await p.eval("(() => { for (const k of Object.keys(localStorage).filter((x) => x.startsWith('chit:g:'))) { const g = JSON.parse(localStorage.getItem(k)); if (g.me) g.me = { member: g.me.member, cred: 'c29tZW9uZSBlbHNl' }; localStorage.setItem(k, JSON.stringify(g)); } return true; })()");
      // as another window of that browser would have done it: this one is told, and shows it at once
      await p.eval("(() => { window.dispatchEvent(new StorageEvent('storage', { key: Object.keys(localStorage).find((x) => x.startsWith('chit:g:')) })); return true; })()");
      check(await p.eval<boolean>("(document.querySelector('.home-stand')?.hidden ?? true) && (document.querySelector('.home-spend')?.hidden ?? true)"), "changed in another window: her numbers go from this one at once");
      await p.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__first = null; new MutationObserver(() => { window.__first ??= document.querySelector('.home-stand')?.innerText || null; }).observe(document, { childList: true, subtree: true });" });
      await p.goto(`${origin}/`);
      const first = await p.waitFor<string>("window.__first || null", "the first picture after someone else signed in");
      check(/Adding it up/.test(first), "someone else here now: nothing of hers is drawn from what was kept", first);
      const gone = await p.waitFor<Json>("(() => { const b = document.querySelector('.home-stand'); return !b || b.hidden ? { card: !!document.querySelector('.home-spend:not([hidden])'), sums: [...document.querySelectorAll('.home-groups .gl-sum')].map((x) => x.textContent), kept: Object.keys(JSON.parse(localStorage.getItem('chit:home-stats')).slices).length } : null; })()", "no numbers once the records are in");
      check(!gone.card && !gone.sums.length && gone.kept === 0, "and nothing is worked out for a passkey that isn't in the records", gone);
    });

    await step("t11e. Ways to pay me, once for all: Ana makes 'Lake weekend'; her start page lists her groups and tabs, the closed tab left out and said why; with a way half typed there is no Save; one Revolut tag, saved to each ticked one with one passkey check each (a second tap does nothing); the tab she unticked stays unticked; Flat, changed on her laptop meanwhile, isn't replaced unseen while the others save, and Replace says what it overwrites; a cancelled check stops the rest; every dashboard then shows it, and its Group tab points to the start page", async () => {
      // her laptop, opened before Lake weekend's passkey exists (it signs in to Flat with the one she has there)
      const laptop = await otherBrowser(ana, "Ana's laptop (ways)");
      await ana.goto(`${origin}/new#${env.createKey}`);
      await ana.waitFor("document.querySelector('#g-name')", "the create form");
      await ana.type("#g-name", "Lake weekend");
      await ana.type("#me-name", "Ana");
      await ana.tap({ button: "Create group" });
      const lake = await ana.waitFor<string>(kit.errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Lake weekend's connector link", 30_000);
      must(!lake.startsWith("ERROR"), "Lake weekend is made", lake);
      await ana.goto(`${origin}/`);
      await ana.waitFor("document.querySelector('#ways > summary') || null", "'Ways to pay me' on the start page");
      await ana.tap("#ways > summary");
      const WHERE = "(() => { const l = [...document.querySelectorAll('.ways-where > li')]; if (!l.length) return null; return l.map((li) => ({ g: li.dataset.g, name: li.querySelector('.ways-name').firstChild.textContent, tab: !!li.querySelector('.ways-tab:not(.ways-also)'), kind: li.className.replace('ways-at ', ''), on: li.querySelector('input').checked, off: li.querySelector('input').disabled, line: li.querySelector('.ways-line').textContent, now: li.querySelector('.ways-line + .ways-line')?.textContent ?? null, replace: li.querySelector('.ways-replace')?.textContent ?? null })); })()";
      const DONE = "(() => { const s = document.querySelector('#ways-body > .status'); return s && (s.classList.contains('ok') || s.classList.contains('error')) ? s.textContent.trim() : null; })()";
      const SAY = "document.getElementById('ways-say')?.textContent ?? ''";
      const tick = (g: string) => ana.eval(`(() => { document.querySelector('#ways input[data-g="${g}"]').click(); return true; })()`);
      const listed = await ana.waitFor<Json[]>(WHERE, "her groups and tabs, looked at", 30_000);
      const closed = listed.filter((x) => x.kind === "out");
      const open = listed.filter((x) => x.kind !== "out");
      check(
        listed.some((x) => x.name === "Flat" && !x.tab) && listed.some((x) => x.name === "Lake weekend" && !x.tab) && open.some((x) => x.tab) && open.every((x) => x.kind === "none" && !x.on && x.line === "No ways there yet."),
        "Flat, Lake weekend and her open tabs: 'No ways there yet.', nothing to tick while the list is empty",
        listed,
      );
      check(closed.length >= 1 && closed.every((x) => x.off && !x.on && x.line === "Closed: nothing more can be added."), "the closed tab with Dana: left out, 'Closed: nothing more can be added.'", closed);
      const flat = open.find((x) => x.name === "Flat" && !x.tab);
      const cy = open.find((x) => x.name === "Cy" && x.tab);
      must(!!flat && !!cy && open[0]?.g === flat.g, "Flat first, and her tab with Cy", open);
      await ana.tap("#ways .pt-open");
      await ana.waitFor("document.getElementById('pt-handle') || null", "the Revolut field");
      await ana.type("#pt-handle", "anatravels");
      await ana.tap("#ways .pt-add");
      await ana.waitFor("document.querySelector('#ways .pt-list .pt-way') || null", "the tag on the list");
      const ticked = await ana.eval<Json[]>(WHERE);
      check(ticked.filter((x) => x.kind !== "out").every((x) => x.on && !x.off), "with the tag on the list, every open one is ticked", ticked);
      const many = (n: number, one: string) => (n ? `${n} ${one}${n === 1 ? "" : "s"}` : "");
      const sayFor = (groups: number, tabs: number) => `Saves to ${[many(groups, "group"), many(tabs, "tab")].filter(Boolean).join(" and ")}: your phone asks for your passkey up to ${groups + tabs} times, once for each.`;
      const groups = open.filter((x) => !x.tab).length;
      const tabs = open.length - groups;
      const say = await ana.eval<string>(SAY);
      check(say === sayFor(groups, tabs), "said before the tap: where it goes, and up to how many passkey checks", say);
      // a way half typed: no Save until it is added or cancelled (a list emptied to retype one is never signed by a slip)
      await ana.tap("#ways .pt-open");
      await ana.waitFor("document.getElementById('pt-handle') || null", "the add form again");
      await ana.type("#pt-handle", "anaother");
      const waiting = await ana.eval<Json>(`({ save: !!document.querySelector('#ways .pt-save'), say: ${SAY} })`);
      check(!waiting.save && waiting.say === "Add this way or cancel it, then save.", "a way half typed: no Save, 'Add this way or cancel it, then save.'", waiting);
      await ana.tap({ button: "Cancel", within: "#ways" });
      await ana.waitFor("document.querySelector('#ways .pt-save') || null", "Save back once the way is cancelled");
      // the tab with Cy unticked by hand
      await tick(cy.g);
      check((await ana.eval<string>(SAY)) === sayFor(groups, tabs - 1), "the tab with Cy unticked: one passkey check fewer", await ana.eval<string>(SAY));
      await shot(ana, "12d-ways-all", () => scrollTo(ana, "#ways", 12));
      // meanwhile, on her laptop, Flat gets another list
      await openTab(laptop, "group");
      await laptop.waitFor("document.querySelector('.pt-sec .pt-open') || null", "the laptop's Ways to pay me card");
      await laptop.tap({ button: "Add a way", within: ".pt-sec" });
      await laptop.type("#pt-handle", "analaptop");
      await laptop.tap({ button: "Add", within: ".pt-sec" });
      await laptop.tap({ button: "Save with my passkey", within: ".pt-sec" });
      const elsewhere = await laptop.waitFor<string>(kit.errorOr(".pt-sec", "document.querySelector('.pt-sec .status.ok')?.textContent.trim() || null"), "the laptop's list saved in Flat", 30_000);
      must(/^Saved\./.test(elsewhere), "Flat has the laptop's list", elsewhere);
      const s0 = await signs(ana);
      // two taps in a row: the second does nothing
      await ana.eval("(() => { const b = document.querySelector('#ways .pt-save'); b.click(); b.click(); return true; })()");
      const done = await ana.waitFor<string>(DONE, "every ticked place tried", 90_000);
      const tried = open.length - 1;
      check(done === `Saved in ${tried - 1}. Not saved: Flat. Why is said beside each.` && (await signs(ana)) === s0 + tried - 1, `Flat not saved, the other ${tried - 1} saved with one passkey check each, not two`, { done, signs: (await signs(ana)) - s0 });
      const after = await ana.eval<Json[]>(WHERE);
      const at = (g: string) => after.find((x) => x.g === g) ?? {};
      check(
        at(flat.g).line === "Changed on another device meanwhile, so nothing was signed there." && at(flat.g).now === "Flat has others now: Revolut @analaptop." && at(flat.g).replace === "Replace" && !at(flat.g).on,
        "Flat, changed on her laptop meanwhile: not replaced unseen; what is there now, and Replace",
        at(flat.g),
      );
      check(after.filter((x) => x.kind !== "out" && x.g !== flat.g && x.g !== cy.g).every((x) => x.line === "Saved." && !x.on), "the others: 'Saved.'", after);
      check(at(cy.g).kind === "none" && !at(cy.g).on && at(cy.g).line === "No ways there yet.", "the tab with Cy, unticked by hand, stays unticked after the save", at(cy.g));
      await shot(ana, "12e-ways-saved", () => scrollTo(ana, ".ways-where", 60));
      // Replace in Flat, and the tab with Cy ticked: those two
      await ana.eval(`(() => { document.querySelector('#ways li[data-g="${flat.g}"] .ways-replace').click(); return true; })()`);
      await tick(cy.g);
      check((await ana.eval<string>(SAY)) === sayFor(1, 1), "Flat and the tab with Cy ticked", await ana.eval<string>(SAY));
      const s1 = await signs(ana);
      await ana.tap("#ways .pt-save");
      const done2 = await ana.waitFor<string>(DONE, "Flat and the tab with Cy saved", 60_000);
      check(done2 === "Saved in all 2." && (await signs(ana)) === s1 + 2, "'Saved in all 2.': replaced in Flat, added in the tab with Cy", { done2, signs: (await signs(ana)) - s1 });
      // the list cleared, and the first passkey check cancelled (as the phone answers a cancel or a timeout): the rest aren't asked
      await ana.tap("#ways .pt-remove");
      await ana.waitFor("document.querySelector('#ways .pt-save') || null", "Save, with the cleared list to save");
      check((await ana.eval<string>(SAY)) === sayFor(groups, tabs).replace("Saves to", "Clears your ways in"), "an emptied list says it clears them", await ana.eval<string>(SAY));
      await ana.eval("(() => { window.__get = navigator.credentials.get.bind(navigator.credentials); navigator.credentials.get = () => Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')); return true; })()");
      const s2 = await signs(ana);
      try {
        await ana.eval("(() => { document.querySelector('#ways .pt-save').click(); return true; })()");
        const stop = await ana.waitFor<string>("(() => { const s = document.querySelector('#ways-body > .status'); return s && s.classList.contains('error') ? s.textContent.trim() : null; })()", "saving to stop", 60_000);
        const lines = (await ana.eval<Json[]>(WHERE)).filter((x) => x.kind !== "out").map((x) => x.line);
        check(
          lines[0] === "The passkey check was cancelled or timed out, so nothing was signed here." &&
            lines.slice(1).every((l: string) => l === "Not asked: a passkey check before it was cancelled or timed out.") &&
            (await signs(ana)) === s2 &&
            stop.startsWith("Not saved: Flat. Not asked: ") &&
            stop.endsWith(" Why is said beside each."),
          "a cancelled (or timed out) passkey check stops the rest: nothing signed, the others not asked, each said and counted",
          { stop, lines },
        );
      } finally {
        await ana.eval("(() => { if (window.__get) navigator.credentials.get = window.__get; return true; })()");
      }
      const hrefs = await ana.eval<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll('.home-lists li[data-g] a.grouplink')].map((a) => [a.closest('li').dataset.g, a.href]))`);
      for (const x of open) {
        must(!!hrefs[x.g], `${x.name} is on the start page`, hrefs);
        await ana.goto(hrefs[x.g]!);
        must((await kit.dashboardReady(ana)).ok, `${x.name} verifies`);
        await openTab(ana, "group");
        const shown = await ana.waitFor<Json>("(() => { const v = [...document.querySelectorAll('.pt-list .pt-val')].map((e) => e.textContent); return v.length ? { v, all: document.querySelector('.pt-all a')?.getAttribute('href') ?? null } : null; })()", `the ways in ${x.name}`);
        check(shown.v.length === 1 && /anatravels/.test(shown.v[0]) && shown.all === "/#ways", `${x.name}'s Group tab: the Revolut tag, and the line to the start page`, shown);
      }
    });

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
      // two people have the four choices; shares and amounts are one tap further, and Evenly leads back
      const SPLIT = `(() => { const on = (q) => { const e = document.querySelector(q); return !!e && e.getClientRects().length > 0; }; return { four: on('#add-split4'), payer: on('#add-payer'), seg: on('#add-mode'), rows: [...document.querySelectorAll('#add-rows .sp-row')].filter((r) => r.getClientRects().length).map((r) => r.querySelector('.sp-who').innerText.replace(/\\s+/g, ' ').trim()), line: document.querySelector('.add-each').innerText.replace(/\\s+/g, ' ').trim() }; })()`;
      await ana.tap("#add-other-way");
      const shares = await ana.eval<Json>(SPLIT);
      check(!shares.four && shares.payer && shares.seg && JSON.stringify(shares.rows) === JSON.stringify(["Ana 2.00 EUR", "Dana 2.00 EUR"]), "'Split by shares or amounts' puts Paid by and a row each where the four choices were", shares);
      await shot(ana, "20-two-shares", () => scrollTo(ana, ".add-sec", 72));
      await ana.tap('#add-mode [data-mode="even"]');
      const back = await ana.eval<Json>(SPLIT);
      check(back.four && !back.payer && !back.seg && !back.rows.length, "Evenly: the four choices again", back);
      await ana.tap("#add-other-way");
      await ana.tap('#add-mode [data-mode="amounts"]');
      await ana.eval("(() => { const i = document.querySelectorAll('#add-rows .sp-in'); i[0].value = '1'; i[0].dispatchEvent(new Event('input')); i[1].value = '3'; i[1].dispatchEvent(new Event('input')); return true; })()");
      const sums = await ana.eval<Json>(SPLIT);
      check(sums.line === "Adds up to 4.00 EUR.", "1 and 3 of 4: 'Adds up to 4.00 EUR.'", sums);
      await ana.tap({ button: "Add with my passkey" });
      const said = await ana.waitFor<string>(kit.errorOr(".add-actions", "document.querySelector('.add-actions .status.ok')?.textContent.trim() || null"), "the coffee saved", 30_000);
      check(!said.startsWith("ERROR"), "an entry in a stored tab still goes in with the switches off", said);
      const coffee = await ana.waitFor<string>("[...document.querySelectorAll('.history-sec .trow')].map((r) => r.textContent.replace(/\\s+/g, ' ')).find((t) => /Coffee/.test(t)) || null", "the coffee in History");
      check(/1\.00/.test(coffee) && /3\.00/.test(coffee) && (await ana.eval<Json>(SPLIT)).four, "the card holds 1.00 and 3.00; the form is back to the four choices", coffee);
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

    // ------------------------------------------------------------ t12
    if (process.argv.includes("--screens")) await readmeHome(kit, tmp, ON, shot, top);
  } finally {
    await kit.stopProcess(server);
  }
}

/** Ana's start page as the README shows it (docs/screens/home.png), on a server, a database and phones of its own, so
 * no step above changes: tabs with Dana and Eli (each joined) and three groups, each in EUR with EUR its main currency,
 * a few entries in each over three weeks, logged by her Claude. The picture is taken once every row, the number on top
 * and the chart are in and stay put, with nothing loading and nothing in the console. */
async function readmeHome(
  kit: TabKit,
  tmp: string,
  on: Record<string, string>,
  shot: (p: PhoneLike, name: string, prep?: () => Promise<unknown>) => Promise<void>,
  top: (p: PhoneLike) => Promise<unknown>,
): Promise<void> {
  const { step, check, sleep } = kit;
  const must: TabKit["must"] = kit.must;
  await step("t12. The README's start page (--screens): Ana with Dana and Eli, Flat, Lisbon trip and Ski week, all in EUR, three weeks of entries; docs/screens/home.png once it has settled", async () => {
    const port = await kit.freePort();
    const origin = `http://localhost:${port}`;
    const createKey = kit.randomText(40);
    const server = await kit.startServer({ port, origin, dbPath: join(tmp, "home.sqlite"), createKey, extra: on });
    try {
      const ana = await kit.openPhone("Ana (home)");
      const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

      // a group made on her phone, EUR its main currency, the others invited; her Claude connected to it
      const group = async (name: string, others: string[]): Promise<Client> => {
        await ana.goto(`${origin}/new#${createKey}`);
        await ana.waitFor("(() => { const c = document.getElementById('g-cur'); return !!document.querySelector('#g-name') && !!c && !c.closest('.field').hidden; })()", "the create form with 'Main currency'");
        await ana.type("#g-name", name);
        await ana.type("#me-name", "Ana");
        await ana.type("#g-cur", "EUR");
        await ana.tap({ button: "Create group" });
        const link = await ana.waitFor<string>(kit.errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), `${name} made`, 30_000);
        must(!link.startsWith("ERROR"), `${name} is made`, link);
        for (const o of others) await kit.dashInvite(ana, o);
        return kit.connect(link);
      };
      const flat = await group("Flat", ["Cy"]);
      const lisbon = await group("Lisbon trip", ["Ben", "Cy"]);
      const ski = await group("Ski week", ["Ben", "Eli"]);

      // a tab her Claude asked for (on the Lisbon trip's link), started on her phone; the friend joins on theirs
      const tab = async (friend: string): Promise<void> => {
        const asked = await kit.ok(lisbon, "chit_start_tab", { with: friend });
        await ana.goto(asked.data.url);
        await ana.waitFor(kit.hasButton("Start with my passkey"), `the start page for ${friend}`);
        await ana.tap({ button: "Start with my passkey" });
        const joinLink = await ana.waitFor<string>(kit.errorOr("#app", "document.querySelector('[data-step=\"send\"] .linkbox')?.textContent.trim() || null"), `the tab with ${friend} and its join link`, 30_000);
        must(!joinLink.startsWith("ERROR"), `the tab with ${friend} is started`, joinLink);
        const phone = await kit.openPhone(`${friend} (home)`);
        await phone.goto(joinLink);
        await phone.waitFor(kit.hasButton("Join with my passkey"), `${friend}'s Join`);
        await phone.tap({ button: "Join with my passkey" });
        await phone.waitFor(kit.errorOr("#app", "document.querySelector('.tab-steps') ? true : null"), `${friend} in the tab`, 30_000);
        must((await kit.dashboardReady(phone)).ok, `${friend}'s tab verifies`);
      };
      await tab("Dana");
      await tab("Eli");

      const add = (c: Client, group: string, desc: string, total: string, kind: string, ago: number, paid_by: string, split: string[]) =>
        kit.ok(c, "chit_add_expense", { group, desc, total, currency: "EUR", kind, date: day(ago), paid_by, split_equally: split, confirmed: true });
      await add(ski, "Ski week", "Chalet deposit", "300", "stay", 22, "Eli", ["me", "Ben", "Eli"]);
      await add(ski, "Ski week", "Lift passes", "174", "sport", 21, "Ben", ["me", "Ben", "Eli"]);
      await add(ski, "Ski week", "Fondue night", "96.60", "food", 20, "me", ["me", "Ben", "Eli"]);
      await add(lisbon, "Lisbon trip", "Apartment, 3 nights", "354.90", "stay", 18, "me", ["me", "Ben", "Cy"]);
      await add(lisbon, "Lisbon trip", "Dinner at the harbour", "86.40", "food", 17, "Ben", ["me", "Ben", "Cy"]);
      await add(lisbon, "Lisbon trip", "Tram passes", "21.60", "transport", 16, "Cy", ["me", "Ben", "Cy"]);
      await add(lisbon, "Lisbon trip", "Sintra tickets", "36", "activities", 16, "Ben", ["me", "Ben", "Cy"]);
      await add(flat, "Flat", "Big shop", "64.80", "groceries", 13, "Cy", ["me", "Cy"]);
      await add(lisbon, "Dana", "Concert tickets", "90", "activities", 11, "me", ["me", "Dana"]);
      await add(flat, "Flat", "Internet, December", "40", "fees", 9, "me", ["me", "Cy"]);
      await add(lisbon, "Dana", "Lunch", "27.40", "food", 6, "Dana", ["me", "Dana"]);
      await add(flat, "Flat", "Cleaning things", "18.50", "shopping", 5, "Cy", ["me", "Cy"]);
      await add(lisbon, "Eli", "Taxi to the airport", "32", "transport", 4, "Eli", ["me", "Eli"]);
      await add(flat, "Flat", "Groceries", "51.30", "groceries", 2, "Cy", ["me", "Cy"]);
      await add(lisbon, "Eli", "Coffee and cake", "9.20", "food", 1, "me", ["me", "Eli"]);

      // the start page, read until it stays the same: every row's standing, the number on top, the chart
      const errorsBefore = ana.errors.length;
      /** what the page's own log says failed to load (its address), to tell the test server's missing rates apart */
      const failed: string[] = [];
      const unwatch = ana.cdp.on((msg) => {
        if (msg.sessionId === ana.sessionId && msg.method === "Log.entryAdded" && msg.params.entry?.level === "error") failed.push(String(msg.params.entry.url ?? msg.params.entry.text));
      });
      await ana.goto(`${origin}/`);
      const READ = `(async () => {
        await document.fonts.ready;
        const t = (e) => (e ? e.textContent.replace(/\\s+/g, ' ').trim() : '');
        const rows = (q) => [...document.querySelectorAll(q + ' > ul.grouplist > li')].map((li) => t(li.querySelector('.gl-name')) + ' · ' + t(li.querySelector('.gl-sum')));
        const band = document.querySelector('.home-stand');
        const card = document.querySelector('.home-spend');
        if (!band || band.hidden || band.classList.contains('is-wait') || !band.querySelector('.hero-amt')) return null;
        if (!card || card.hidden || card.classList.contains('is-wait') || !card.querySelector('.hs-total')) return null;
        if (/Loading|Adding it up/.test(document.body.innerText)) return null;
        return {
          people: rows('.home-people'),
          groups: rows('.home-groups'),
          top: [t(band.querySelector('.st-label')), t(band.querySelector('.hero-amt')), t(band.querySelector('.stand-two p:first-child b')), t(band.querySelector('.stand-two p:last-child b')), t(band.querySelector('.st-sub'))],
          spent: [t(card.querySelector('.hs-k')), t(card.querySelector('.hs-total')), t(card.querySelector('.hs-sub'))],
          bars: [...card.querySelectorAll('.hs-col > .hs-col-bar')].filter((b) => parseFloat(b.style.height) > 0).length,
        };
      })()`;
      let seen = await ana.waitFor<Json>(READ, "the start page with its numbers", 30_000);
      for (let i = 0; i < 30; i++) {
        await sleep(1000);
        const again = await ana.eval<Json>(READ);
        if (again && JSON.stringify(again) === JSON.stringify(seen)) break;
        seen = again ?? seen;
      }
      check(
        JSON.stringify(seen.people) === JSON.stringify(["Dana · Dana owes you 31.30 EUR", "Eli · You owe Eli 11.40 EUR"]) &&
          JSON.stringify(seen.groups) === JSON.stringify(["Flat · You owe Cy 47.30 EUR", "Lisbon trip · Cy and Ben owe you 188.60 EUR", "Ski week · You owe Eli 93.60 EUR"]),
        "People: Dana, Eli; Groups: Flat, Lisbon trip, Ski week; each with where Ana stands in EUR",
        seen,
      );
      check(JSON.stringify(seen.top) === JSON.stringify(["All together, you get back", "67.60 EUR", "219.90", "152.30", ""]), "on top: all together, she gets back 67.60 EUR (219.90 owed to her, 152.30 she owes), nothing left out", seen.top);
      check(/^Your share, /.test(seen.spent[0]) && seen.spent[1] === "523.10 EUR" && /^15 expenses · .* · you paid 591$/.test(seen.spent[2]) && seen.bars >= 10, "what she spent: 523.10 EUR over 15 expenses, she paid 591, a bar for each day with some", { spent: seen.spent, bars: seen.bars });
      const fits = await ana.eval<Json>("(() => { window.scrollTo(0, 0); const g = document.querySelector('.home-groups').getBoundingClientRect(); return { bottom: Math.round(g.bottom), screen: innerHeight }; })()");
      check(fits.bottom <= fits.screen, "the number on top, People and Groups are all in the first screen", fits);
      unwatch();
      // a test server has no market rates (MARKET_RATES off): /api/rates answers 404, which the page takes as "no table"
      // and the browser still logs. That and nothing else.
      const said = ana.errors.slice(errorsBefore);
      const noRates = (u: string) => URL.canParse(u, origin) && new URL(u, origin).pathname === "/api/rates";
      check(
        said.length === failed.length && said.every((e) => e === "log: Failed to load resource: the server responded with a status of 404 (Not Found)") && failed.every(noRates),
        "nothing in the console but the test server's 404 for market rates",
        { said, failed },
      );
      await shot(ana, "24-readme-home", () => top(ana));
      await ana.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      // the same frame as the README's dashboard picture beside it (scripts/e2e.ts README_FRAME)
      await ana.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 880, deviceScaleFactor: 2, mobile: true });
      await top(ana);
      await sleep(450);
      await ana.screenshot(join(import.meta.dirname, "..", "docs", "screens", "home.png"));
      await ana.send("Emulation.setEmulatedMedia", { features: [] });
      await ana.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    } finally {
      await kit.stopProcess(server);
    }
  });
}
