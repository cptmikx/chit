// e2e for a group with people, started from the assistant (MEMBER_GROUPS), run by scripts/e2e.ts after its other flows,
// on a server of its own with MEMBER_GROUPS on, then the same database with it off. Fixture people: Ana, Ben, Cy, Dana,
// Eli.
//   g1  Ana makes "Patagonia" with the create key: her passkey, her Claude link
//   g2  "Make a group for Rio Carnival with Ben, Cy, Dana and Eli": chit_start_group gives a link, writes nothing
//   g3  Ana opens it: the name and the four people filled in, "Claude can log here too" ticked
//   g4  one signature (no new passkey) makes the group, invites the four and brings her Claude link in; each person's
//       join link to send, Send all on a phone that shares
//   g5  "done": the assistant logs the flights for Ana, Ben, Cy and Dana (not Eli), nobody joined yet, nothing to
//       reconnect
//   g6  Ben opens his link: Ana invited him; he joins and sees what he owes
//   g7  the same start link again: the group it made, never a second one
//   g8  join through Claude: Cy, who uses Chit already, pastes her join link into Claude (chit_join); one Face ID with
//       her passkey joins her and brings her Claude link in; on a phone without her passkey, the usual join and why
//   g9  added by passkey: Ana starts Lima, ticks "Ben (Rio Carnival): add without a link?"; his start page says
//       "Ana (Rio Carnival) added you to Lima"; one Face ID, and the view key only comes with his join
//   g10 MEMBER_GROUPS off on the same database: Rio Carnival reads and takes entries; the tool and the page are gone
// Screenshots (390 px): group-start.png, group-links.png, join-claude.png, group-added.png and home-added.png in `screens` (docs/screens with --screens, else the temp
// folder); light and dark of both in $E2E_GROUP_SHOTS when set.
import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { readable } from "./readable.ts";
import type { PhoneLike, TabKit } from "./e2e-tabs.ts";

type Json = any;

const SHOTS = process.env.E2E_GROUP_SHOTS || "";
const FOUR = ["Ben", "Cy", "Dana", "Eli"];

/** Stands in for the phone's share sheet (headless Chrome has none): what was shared is kept in window.__shared. */
const SHARE_SHEET =
  "navigator.share = (d) => { if (window.__closeSheet) { window.__closeSheet = false; return Promise.reject(new DOMException('closed', 'AbortError')); } (window.__shared = window.__shared || []).push(d); return Promise.resolve(); };";
/** The clipboard, kept in window.__copied (the page's Copy buttons call navigator.clipboard.writeText). */
const CLIPBOARD = "(() => { const c = { writeText: (t) => { window.__copied = t; return Promise.resolve(); } }; Object.defineProperty(navigator, 'clipboard', { value: c, configurable: true }); return true; })()";

export async function groupsFlow(kit: TabKit, tmp: string, screens: string): Promise<void> {
  const { step, check, sleep } = kit;
  const must: TabKit["must"] = kit.must;
  const port = await kit.freePort();
  const origin = `http://localhost:${port}`;
  const env = { port, origin, dbPath: join(tmp, "groups.sqlite"), createKey: kit.randomText(40) };
  let server: ChildProcess | null = await step(`g0. a server of its own on ${origin} with MEMBER_GROUPS on, a temp DB`, () => kit.startServer({ ...env, extra: { MEMBER_GROUPS: "on" } }));
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  mkdirSync(screens, { recursive: true });

  /** light and dark at 390 px: the screen reads well (scripts/readable.ts); `name`.png (light) in `screens`, both in
   * $E2E_GROUP_SHOTS when set (`docs` false: only there, a screen checked but not one the docs show) */
  const shot = async (p: PhoneLike, name: string, prep?: () => Promise<unknown>, docs = true) => {
    for (const scheme of ["light", "dark"]) {
      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      if (prep) await prep();
      await sleep(400);
      const r = await p.eval<Json>(readable("body"));
      check(r.problems.length === 0 && r.texts > 0, `${name} reads well (${scheme})`, r.problems);
      if (scheme === "light" && docs) await p.screenshot(join(screens, `${name}.png`));
      if (SHOTS) await p.screenshot(join(SHOTS, `${name}-${scheme}.png`));
    }
    await p.send("Emulation.setEmulatedMedia", { features: [] });
  };
  const top = (p: PhoneLike) => p.eval("(() => { window.scrollTo(0, 0); return true; })()");
  const signs = async (p: PhoneLike) => (await p.passkeys()).signCount;

  try {
    // ------------------------------------------------------------ g1
    const ana = await kit.openPhone("Ana (groups)");
    // a phone has a share sheet: Send all is offered
    await ana.send("Page.addScriptToEvaluateOnNewDocument", { source: SHARE_SHEET });
    const anaLink = await step('g1. Ana makes "Patagonia" with the create key: her passkey and her Claude link', async () => {
      await ana.goto(`${origin}/new#${env.createKey}`);
      await ana.waitFor("document.querySelector('#g-name')", "the create form");
      await ana.type("#g-name", "Patagonia");
      await ana.type("#me-name", "Ana");
      await ana.tap({ button: "Create group" });
      const link = await ana.waitFor<string>(kit.errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Ana's connector link", 30_000);
      must(!link.startsWith("ERROR"), "Patagonia is made", link);
      return link;
    });
    const mcp = await kit.connect(anaLink);

    // ------------------------------------------------------------ g2
    const asked = await step('g2. "Make a group for Rio Carnival with the guys": chit_start_group gives a link and writes nothing', async () => {
      const tools = await mcp.listTools();
      check(tools.tools.some((x) => x.name === "chit_start_group"), "the tool is offered");
      check(/One Face ID: <link>\. Say done and I'll log the flights\./.test(mcp.getInstructions() ?? ""), "the instructions say the one line");
      const r = await kit.ok(mcp, "chit_start_group", { name: "Rio Carnival", with: FOUR });
      check(new RegExp(`^${origin}/new#name=Rio%20Carnival&with=Ben&with=Cy&with=Dana&with=Eli&link=[A-Za-z0-9_-]{43}$`).test(r.data.url), "the link names the group, the people and which connector asked", r.data.url);
      check(r.text.startsWith("New group Rio Carnival with Ben, Cy, Dana and Eli."), "it says who is in it", r.text);
      const g = await kit.ok(mcp, "chit_group");
      check(!/Rio Carnival/.test(g.text), "nothing was made yet");
      return r.data.url as string;
    });

    // ------------------------------------------------------------ g3
    await step("g3. Ana opens it on her phone: the name and the four people filled in, 'Claude can log here too' ticked, one Face ID said", async () => {
      await ana.goto(asked);
      await ana.waitFor(kit.hasButton("Create with my passkey"), "the start page");
      const form = await ana.eval<Json>(`({
        name: document.querySelector('#gs-name').value,
        people: [...document.querySelectorAll('.gs-row input')].map((x) => x.value),
        me: document.querySelector('.join-as')?.textContent.trim(),
        claude: document.querySelector('#gs-claude').checked && document.querySelector('.tab-claude-opt').getClientRects().length > 0,
        none: document.querySelector('.tab-claude-none').getClientRects().length,
        hint: [...document.querySelectorAll('.gs-start .hint')].map((x) => x.textContent).join(' '),
      })`);
      check(form.name === "Rio Carnival", "the group's name", form.name);
      check(JSON.stringify(form.people) === JSON.stringify(FOUR), "Ben, Cy, Dana and Eli, one row each", form.people);
      check(form.me === "You are Ana, its admin.", "'You are Ana, its admin.'", form.me);
      check(form.claude && form.none === 0, "'Claude can log here too' is there and ticked");
      check(/One Face ID/.test(form.hint), "'One Face ID' said before the tap", form.hint);
      // taking someone out and adding them back works by tap; the rows stay as they were
      await ana.tap('.gs-row:last-child .gs-out');
      check((await ana.eval<number>("document.querySelectorAll('.gs-row').length")) === 3, "a row taken out");
      await ana.tap(".gs-add");
      await ana.type(".gs-row:last-child input", "Eli");
      check(JSON.stringify(await ana.eval<string[]>("[...document.querySelectorAll('.gs-row input')].map((x) => x.value)")) === JSON.stringify(FOUR), "and added back");
      await shot(ana, "group-start", () => ana.eval("(() => { document.activeElement?.blur(); window.scrollTo(0, 0); return true; })()"));
    });

    // ------------------------------------------------------------ g4
    const links = await step("g4. One signature, no new passkey: the group with Ana as admin, the four invited, her Claude link in; then each person's join link", async () => {
      const before = await ana.passkeys();
      await ana.tap({ button: "Create with my passkey" });
      const title = await ana.waitFor<string>(kit.errorOr("#app", "document.querySelector('.gs-links .welcome-title')?.textContent.trim() || null"), "the join links", 30_000);
      must(!title.startsWith("ERROR"), "the group is made", title);
      check(title === "Rio Carnival is ready", "'Rio Carnival is ready'", title);
      const after = await ana.passkeys();
      check(after.count === before.count, "no new passkey", { before, after });
      check(after.signCount === before.signCount + 1, "exactly one signature for the group, the invites and the Claude link", { before, after });
      const panel = await ana.eval<Json>(`({
        claude: document.querySelector('.gs-links .tab-claude-in')?.textContent.trim(),
        names: [...document.querySelectorAll('.gs-person .gs-name')].map((x) => x.textContent),
        buttons: [...document.querySelectorAll('.gs-person')].map((li) => [...li.querySelectorAll('button')].map((b) => b.textContent.trim()).join('/')),
        all: [...document.querySelectorAll('.gs-all')].map((b) => b.textContent.trim()),
        path: location.pathname,
      })`);
      check(panel.claude === "Claude can log here now. Go back to it and say “done”.", "Claude can log here now", panel.claude);
      check(JSON.stringify(panel.names) === JSON.stringify(FOUR), "a row per person", panel.names);
      check(panel.buttons.every((b: string) => b === "Share/Copy"), "Share and Copy on each", panel.buttons);
      check(JSON.stringify(panel.all) === '["Send all"]', "Send all, on a phone that shares", panel.all);
      check(/^\/g\/[A-Za-z0-9_-]{22}$/.test(panel.path), "the address is the group's page now", panel.path);
      await shot(ana, "group-links", () => top(ana));
      // the buttons: a closed share sheet marks nothing; then one person's link, then everyone's in one message
      await ana.eval(CLIPBOARD);
      await ana.eval("(() => { window.__closeSheet = true; return true; })()");
      await ana.tap('.gs-person:nth-child(1) button[aria-label="Share Ben\'s link"]');
      await sleep(300);
      check((await ana.eval<number>("document.querySelectorAll('.gs-person.sent').length")) === 0, "a closed share sheet marks no one as sent");
      await ana.tap('.gs-person:nth-child(1) button[aria-label="Share Ben\'s link"]');
      await ana.tap({ button: "Send all" });
      const shared = await ana.waitFor<Json[]>("window.__shared && window.__shared.length >= 2 ? window.__shared : null", "two shares");
      check(/^Join Rio Carnival on Chit, as Ben: http:\/\/localhost:\d+\/join\/[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]+\.m2\.[A-Za-z0-9_-]{43}$/.test(shared[0].text), "Ben's own message and link", shared[0].text);
      const lines = String(shared[1].text).split("\n");
      check(lines[0] === "Rio Carnival on Chit. Your own link to join (it works once, for you only):" && lines.length === 5, "Send all: one message, a line per person", lines);
      const byName: Record<string, string> = {};
      FOUR.forEach((n, i) => {
        const m = new RegExp(`^${n}: (http://localhost:\\d+/join/[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]+\\.m${i + 2}\\.[A-Za-z0-9_-]{43})$`).exec(lines[i + 1] ?? "");
        check(!!m, `${n}'s line has their own link (m${i + 2})`, lines[i + 1]);
        if (m) byName[n] = m[1]!;
      });
      check(shared[0].text.endsWith(byName.Ben!), "the same link for Ben both ways");
      await ana.tap('.gs-person:nth-child(3) button[aria-label="Copy Dana\'s link"]');
      check((await ana.eval<string>("window.__copied || ''")) === byName.Dana, "Copy gives Dana's link alone");
      const marked = await ana.eval<string[]>("[...document.querySelectorAll('.gs-person.sent .gs-name')].map((x) => x.textContent)");
      check(JSON.stringify(marked) === '["Ben","Dana"]', "the rows shared or copied are marked", marked);
      const states = await ana.eval<string[]>("[...document.querySelectorAll('.gs-person .gs-state')].map((x) => x.textContent)");
      check(JSON.stringify(states) === '["Shared","Not joined yet","Link copied","Not joined yet"]', "each row says what happened", states);
      await ana.eval("(() => { window.__shared = []; return true; })()");
      return byName;
    });

    // ------------------------------------------------------------ g5
    await step("g5. 'Done': the assistant logs the flights with group 'Rio Carnival', for Ana, Ben, Cy and Dana (not Eli), nobody joined yet, no reconnect", async () => {
      const g = await kit.ok(mcp, "chit_group", { group: "Rio Carnival" });
      check(/Ben \(m2, invited, not joined yet\)|Ben \(m2/.test(g.text), "the group lists Ben, invited", g.text.split("\n").slice(0, 4));
      const r = await kit.ok(mcp, "chit_add_expense", {
        group: "Rio Carnival",
        desc: "Plane tickets",
        total: "2400",
        currency: "USD",
        paid_by: "me",
        split_equally: ["me", "Ben", "Cy", "Dana"],
        kind: "flight",
        confirmed: true,
      });
      check(r.data.status === "recorded", "saved at once", r.text.split("\n").slice(0, 3));
      const b = await kit.ok(mcp, "chit_balances", { group: "Rio Carnival" });
      check(/Eli/.test(b.text) === false || /Eli[^\n]*0/.test(b.text), "Eli owes nothing", b.text.split("\n").slice(0, 8));
      // Ana's page shows it without a reload (the next pull) or after one
      await ana.eval("location.reload()");
      const row = await ana.waitFor<string>("[...document.querySelectorAll('.ent-main .desc')].map((x) => x.textContent).find((t) => /Plane tickets/.test(t)) || null", "the flights on Ana's page", 20_000);
      check(!!row, "on Ana's page");
    });

    // ------------------------------------------------------------ g6
    const ben = await kit.openPhone("Ben (groups)");
    let benLink = "";
    const benPage = await step("g6. Ben opens his link: 'Ana invited you to Rio Carnival', as Ben; he joins and sees what he owes", async () => {
      await ben.goto(links.Ben!);
      await ben.waitFor(kit.hasButton("Join"), "Ben's Join button");
      const inv = await ben.eval<Json>("({ from: document.querySelector('.invite-from')?.textContent, name: document.querySelector('.invite-name')?.textContent, as: document.querySelector('.join-as')?.textContent })");
      check(inv.from === "Ana invited you to" && inv.name === "Rio Carnival" && inv.as === "You join as Ben.", "who invited, to what, as whom", inv);
      await ben.tap({ button: "Join" });
      const link = await ben.waitFor<string>(kit.errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Ben's connector link", 30_000);
      must(!link.startsWith("ERROR"), "Ben joined", link);
      benLink = link;
      const benMcp = await kit.connect(link);
      const bal = await kit.ok(benMcp, "chit_balances");
      check(/600(\.00)? USD|USD 600|-600/.test(bal.text), "Ben owes Ana 600 USD", bal.text.split("\n").slice(0, 6));
      // invited in the first entry, Ben is in a group here now, so he may start one himself (his name read from it)
      const page = await ben.eval<string>("location.href");
      const his = await kit.ok(benMcp, "chit_start_group", { name: "Ski week", with: ["Cy"] });
      await ben.goto(his.data.url);
      const me = await ben.waitFor<string>("document.querySelector('.join-as')?.textContent.trim() || document.querySelector('.message h1')?.textContent || null", "Ben's start page");
      check(me === "You are Ben, its admin.", "Ben can start one too: 'You are Ben, its admin.'", me);
      await ben.goto(page); // nothing made: back to Rio Carnival
      return page;
    });

    // ------------------------------------------------------------ g7
    await step("g7. The same start link again on Ana's phone: the group it made, never a second one", async () => {
      await ana.goto(asked);
      const said = await ana.waitFor<string>("document.querySelector('.gs-have h1')?.textContent || null", "the 'already' page");
      check(said === "You started Rio Carnival already", "'You started Rio Carnival already'", said);
      check(await ana.eval<boolean>(kit.hasButton("Start another one")), "a second one only on purpose");
      const g = await kit.ok(mcp, "chit_group");
      const rows = g.text.split("\n").filter((l) => /^ {2}Rio Carnival · /.test(l));
      check(rows.length === 1, "one Rio Carnival in this link's groups", g.text.split("\n").slice(0, 4));
    });

    // ------------------------------------------------------------ g8
    await step("g8. Join through Claude: Cy pastes her join link into Claude; one Face ID with her own passkey joins her and brings her Claude link in", async () => {
      const cy = await kit.openPhone("Cy (groups)");
      await cy.goto(`${origin}/new#${env.createKey}`);
      await cy.waitFor("document.querySelector('#g-name')", "the create form");
      await cy.type("#g-name", "Ski week");
      await cy.type("#me-name", "Cy");
      await cy.tap({ button: "Create group" });
      const cyLink = await cy.waitFor<string>(kit.errorOr("#app", "document.querySelector('.welcome .linkbox')?.textContent.trim() || null"), "Cy's connector link", 30_000);
      must(!cyLink.startsWith("ERROR"), "Cy uses Chit already: Ski week", cyLink);
      const cyMcp = await kit.connect(cyLink);
      check((await cyMcp.listTools()).tools.some((x) => x.name === "chit_join"), "chit_join is offered");
      const r = await kit.ok(cyMcp, "chit_join", { link: links.Cy! });
      check(r.text.startsWith("Join Rio Carnival as Cy."), "'Join Rio Carnival as Cy.'", r.text.slice(0, 24)); // never the link in a log
      check(r.data.url.startsWith(`${links.Cy}&link=`), "her join link, with her Claude link named", r.data.url.length);
      // a phone with no Chit passkey of hers: the usual join, and why
      const other = await kit.openPhone("Cy's other phone (groups)");
      await other.goto(r.data.url);
      const why = await other.waitFor<string>("document.querySelector('.tab-claude-none')?.textContent || null", "the plain line on a phone without her passkey");
      check(/no Chit passkey of yours on this phone, so you join the usual way/.test(why), "'no Chit passkey of yours on this phone…'", why);
      check(await other.eval<boolean>(kit.hasButton("Join")), "the usual Join");
      // her own phone: her passkey, her link, one Face ID
      await cy.goto(r.data.url);
      await cy.waitFor(kit.hasButton("Join with my passkey"), "Join with my passkey");
      const form = await cy.eval<Json>("({ box: document.querySelector('#join-claude')?.checked, as: document.querySelector('.join-as')?.textContent, why: !!document.querySelector('.tab-claude-none') })");
      check(form.box === true && form.as === "You join as Cy." && !form.why, "'You join as Cy.', Claude ticked", form);
      await shot(cy, "join-claude", () => top(cy));
      const before = await cy.passkeys();
      await cy.tap({ button: "Join with my passkey" });
      const done = await cy.waitFor<string>(kit.errorOr("#app", "document.querySelector('#joined-title')?.textContent || null"), "You're in", 30_000);
      must(!done.startsWith("ERROR"), "Cy joined", done);
      check(done === "You're in Rio Carnival", "'You're in Rio Carnival'", done);
      // what to tell Claude first, and the by-hand way, as on the welcome
      const panel = await cy.eval<Json>("(() => { const w = document.querySelector('#joined-title')?.closest('.welcome'); return { say: w?.querySelector('.bubble')?.textContent ?? '', hand: !!w?.querySelector('.w-hand .linkish'), hide: !!w?.querySelector('.welcome-hide') }; })()");
      check(panel.say === "Rio Carnival: I paid 60 for dinner, split evenly" && panel.hand && panel.hide, "then what to tell Claude, the by-hand way and a way to hide it", panel);
      await shot(cy, "joined-claude", () => top(cy), false);
      const after = await cy.passkeys();
      check(after.count === before.count && after.signCount === before.signCount + 1, "one signature, no new passkey", { before, after });
      const g = await kit.ok(cyMcp, "chit_group", { group: "Rio Carnival" });
      check(/Rio Carnival · you are Cy/.test(g.text), "her Claude sees Rio Carnival at once, nothing reconnected", g.text.split("\n").slice(0, 3));
      const again = await kit.tool(cyMcp, "chit_join", { link: links.Cy! });
      check(again.data?.status === "already", "the same join link again: already in", again.data?.status);
    });

    // ------------------------------------------------------------ g9
    await step("g9. Added by passkey: Ana starts Lima with Ben (they share Rio Carnival) and Eli; Ben needs no link: his start page says so, and one Face ID with his passkey joins him with his Claude link", async () => {
      const r = await kit.ok(mcp, "chit_start_group", { name: "Lima", with: ["Ben", "Eli"] });
      check(JSON.stringify(r.data.shared) === '["Ben"]', "the tool says who could be added without a link", r.data.shared);
      check(/Ben shares a group with the person already: the page asks, for each, whether to add them without a link/.test(r.text), "and that the page asks", r.text.split("\n")[1]);
      await ana.goto(r.data.url);
      const offer = await ana.waitFor<Json>("document.querySelector('.gs-nolink') ? { text: document.querySelector('.gs-nolink b').textContent, on: document.querySelector('#gs-nolink-0').checked, n: document.querySelectorAll('.gs-nolink').length } : null", "the choice for Ben");
      check(offer.text === "Ben (Rio Carnival): add without a link?" && offer.on === false && offer.n === 1, "a choice for Ben only, with the group they share, off until tapped", offer);
      await ana.tap("#gs-nolink-0");
      await shot(ana, "group-nolink", () => ana.eval("(() => { document.activeElement?.blur(); document.querySelector('.gs-nolink')?.scrollIntoView({ block: 'center' }); return true; })()"), false);
      const before = await ana.passkeys();
      await ana.tap({ button: "Create with my passkey" });
      const title = await ana.waitFor<string>(kit.errorOr("#app", "document.querySelector('.gs-links .welcome-title')?.textContent.trim() || null"), "Lima is ready", 30_000);
      must(!title.startsWith("ERROR"), "Lima is made", title);
      check((await ana.passkeys()).signCount === before.signCount + 1, "one signature");
      const panel = await ana.eval<Json>(`({
        added: [...document.querySelectorAll('.gs-added-list .gs-person')].map((li) => li.querySelector('.gs-name').textContent + ': ' + li.querySelector('.gs-state').textContent + ' / ' + li.querySelectorAll('button').length),
        links: [...document.querySelectorAll('.gs-links-list:not(.gs-added-list) .gs-name')].map((x) => x.textContent),
      })`);
      check(JSON.stringify(panel.added) === '["Ben: Added: joins from their Chit start page / 1"]', "Ben: added, nothing to send (a link only if Ana wants: 'Send a link instead')", panel.added);
      check(JSON.stringify(panel.links) === '["Eli"]', "Eli: his own link", panel.links);
      await shot(ana, "group-added", () => top(ana));
      // Ben's phone, on its start page: the invite, with no link (his phone proved his passkey when he joined Rio)
      await ben.goto(`${origin}/`);
      const card = await ben.waitFor<string>("document.querySelector('.home-invite .hi-title')?.textContent || null", "Ben's invite card", 20_000);
      check(card === "Ana (Rio Carnival) added you to Lima", "'Ana (Rio Carnival) added you to Lima': the starter as Ben knows her", card);
      await shot(ben, "home-added", () => top(ben));
      await ben.tap(".home-invite a.btn");
      await ben.waitFor(kit.hasButton("Join with my passkey"), "Join with my passkey");
      const form = await ben.eval<Json>("({ from: document.querySelector('.invite-from')?.textContent, as: document.querySelector('.join-as')?.textContent, box: document.querySelector('#join-claude')?.checked, fresh: [...document.querySelectorAll('button')].some((b) => /new passkey/.test(b.textContent)) })");
      check(form.from === "Ana (Rio Carnival) invited you to" && form.as === "You join as Ben." && form.box === true && !form.fresh, "as Ben, Claude ticked, no new-passkey way", form);
      check(!(await ben.eval<string>("location.hash")).includes("."), "no view key in the address before he joins", await ben.eval<string>("location.hash"));
      const b0 = await ben.passkeys();
      await ben.tap({ button: "Join with my passkey" });
      const done = await ben.waitFor<string>(kit.errorOr("#app", "document.querySelector('#joined-title')?.textContent || null"), "You're in", 30_000);
      must(!done.startsWith("ERROR"), "Ben joined Lima", done);
      check(done === "You're in Lima", "'You're in Lima'", done);
      const b1 = await ben.passkeys();
      check(b1.count === b0.count && b1.signCount === b0.signCount + 1, "one signature, no new passkey, no link", { b0, b1 });
      const benMcp = await kit.connect(benLink);
      const g = await kit.ok(benMcp, "chit_group", { group: "Lima" });
      check(/Lima · you are Ben/.test(g.text), "his Claude sees Lima at once", g.text.split("\n").slice(0, 3));
      await ben.goto(`${origin}/`);
      await sleep(1500);
      check((await ben.eval<number>("document.querySelectorAll('.home-invite').length")) === 0, "the card is gone once he is in");
    });

    // ------------------------------------------------------------ g10
    await step("g10. MEMBER_GROUPS off on the same database: Rio Carnival reads and takes entries; no tool, and the page says it is off", async () => {
      await kit.stopProcess(server);
      server = await kit.startServer(env);
      const cfg = await (await fetch(`${origin}/api/config`)).json();
      check(!("member_groups" in cfg), "the config as before", cfg);
      const again = await kit.connect(anaLink);
      check(!(await again.listTools()).tools.some((x) => x.name === "chit_start_group"), "no chit_start_group");
      const r = await kit.ok(again, "chit_add_expense", { group: "Rio Carnival", desc: "Taxi", total: "40", currency: "USD", paid_by: "me", split_equally: ["me", "Ben"], kind: "transport", confirmed: true });
      check(r.data.status === "recorded", "an entry in it, with the switch off", r.text.split("\n").slice(0, 2));
      await ana.goto(asked.replace("Rio%20Carnival", "Ski%20week"));
      const off = await ana.waitFor<string>("document.querySelector('.message h1')?.textContent || null", "the off page");
      check(off === "Not on this server yet", "'Not on this server yet'", off);
      await ben.goto(benPage);
      const dash = await kit.dashboardReady(ben);
      check(dash.ok, "Ben's page still checks out", dash);
    });
  } finally {
    await kit.stopProcess(server);
  }
}
