// Tabs in the web app: just two people, no group. /tab#with=Dana starts one with the passkey this phone already uses
// in a group (one Face ID); the steps after it (send Dana the link; let Claude log here too, a separate consent); the
// tab's own cards in Settings (send the link again, Claude, close it for good, start fresh with the balance); the
// invite page Dana sees. Pure parts are in tab-view.ts.
import type { B64, EventBodyOf, ExpenseBody, MemberId, PasskeyRef, SignedEvent, State, UnsignedEvent } from "../src/core/types.ts";
import { applyEvent, ledgerFingerprint } from "../src/core/chain.ts";
import { b64, eventHash, nameKey, sha256, utf8 } from "../src/core/codec.ts";
import { ApiError, HaveTabError, StaleError, createTab, getConfig, getContinued, getEvents, maybeSaved, postEvent, type LinkedDevice } from "./api.ts";
import { brandBar, button, copyButton, h, icon, nameText, replaceKids, runBusy, setLabel, setStatus, shareButton, statusLine } from "./dom.ts";
import { GroupData, asksFor, describeError } from "./groupdata.ts";
import { dashboardUrl, fmtDay, joinUrl, laterIso, tabUrl } from "./links.ts";
import { loadCopy, within } from "./localcopy.ts";
import { dropIfGone, keepTabs, syncMyTabs } from "./mytabs.ts";
import { ED25519_MISSING, ed25519Supported, newEd25519Key, passkeyErrorMessage, passkeyProblem, randomB64, rememberLink, signWithPasskey } from "./passkey.ts";
import { forgetGroup, listAll, loadGroup, saveGroup } from "./store.ts";
import { avatar, money } from "./render.ts";
import { mountDashboard } from "./dashboard.ts";
import { carryOver, missingCarry, otherOf, standingText, tabMemo, tabName, waitingFor } from "./tab-view.ts";

// ---------------------------------------------------------------- the passkeys this phone has used

/** A passkey this phone signed with somewhere, read from the records it keeps (nothing secret). */
export interface MyPasskey {
  passkey: PasskeyRef;
  /** the person's name there */
  name: string;
  group: string;
  groupName: string;
  /** that record is a tab (a closed one: `closed`) */
  tab: boolean;
  closed: boolean;
}

/** The events of a record this phone knows: its own copy, else the server's, page by page. */
async function eventsOf(group: string, viewKey: string): Promise<SignedEvent[] | null> {
  const kept = await within(loadCopy(group), 1500, null);
  if (kept?.length) return kept;
  try {
    const events: SignedEvent[] = [];
    for (let more = true; more; ) {
      const page = await getEvents(group, viewKey, events.length);
      if (page.events.length && page.events[0]!.seq !== events.length + 1) return null; // not the page asked for
      events.push(...page.events);
      more = page.more && page.events.length > 0;
    }
    return events;
  } catch {
    return null;
  }
}

/**
 * Every passkey this phone has used, with the name and the record it was used in: from each record's genesis or the
 * person's join (where its public key is). One entry per passkey; a group before a tab. Not checked here: the server
 * checks the signature, and who may start a tab, itself.
 */
export async function myPasskeys(): Promise<MyPasskey[]> {
  const out: MyPasskey[] = [];
  for (const g of listAll()) {
    const me = g.store.me;
    if (!me) continue;
    const events = await eventsOf(g.group, g.viewKey);
    const gen = events?.[0];
    if (!events || !gen || gen.type !== "genesis") continue;
    const body = gen.body as { admin_name: string; passkey: PasskeyRef; name: string; tab?: { name: string }; invites?: Array<{ name: string }> };
    let passkey: PasskeyRef | undefined;
    let name: string | undefined;
    if (me.member === "m1") {
      passkey = body.passkey;
      name = body.admin_name;
    } else {
      const join = events.find((e) => e.type === "join" && (e.body as { member?: string }).member === me.member);
      passkey = (join?.body as { passkey?: PasskeyRef } | undefined)?.passkey;
      const invites = events.filter((e) => e.type === "invite" && (e.body as { member?: string }).member === me.member);
      // invited by its own event, else in the first entry: a tab's m2, or a group's m2, m3, ... in order (MEMBER_GROUPS)
      name = (invites[invites.length - 1]?.body as { name?: string } | undefined)?.name ?? (me.member === "m2" ? body.tab?.name : undefined) ?? body.invites?.[Number(me.member.slice(1)) - 2]?.name;
    }
    if (!passkey || passkey.cred !== me.cred || !name) continue;
    out.push({ passkey, name, group: g.group, groupName: body.name, tab: !!body.tab, closed: events.some((e) => e.type === "close") });
  }
  // one per passkey, a group's first (only a group makes a person able to start a tab)
  out.sort((a, b) => Number(a.tab) - Number(b.tab));
  return out.filter((p, i) => out.findIndex((q) => q.passkey.cred === p.passkey.cred) === i);
}

/** A live connector link of the person's, as the records say it (nothing secret: its public key, name and end). */
export interface MyLink {
  key: B64;
  label: string;
  expires: string;
}

/**
 * The live connector links this passkey granted, the one that runs longest first: read from the records this device
 * holds (each checked), never from what this browser happened to make. So a tab started in any browser finds the link
 * the person's assistant really uses. `notIn`: the record to leave out (the tab being offered them).
 */
export async function linksOfPasskey(cred: B64, notIn = ""): Promise<MyLink[]> {
  const now = new Date().toISOString();
  const best = new Map<B64, MyLink>();
  await Promise.all(
    listAll()
      .filter((g) => g.group !== notIn && g.store.me?.cred === cred)
      .map(async (g) => {
        const data = new GroupData(g.group, g.viewKey);
        data.known = true;
        try {
          await data.loadAll();
        } catch {
          return; // can't be read now: its links aren't offered
        }
        const st = data.state;
        if (!st || !data.ok || st.closed) return;
        const me = st.members.find((m) => m.id === g.store.me!.member && m.passkey?.cred === cred && m.removed_seq === null);
        for (const s of me ? st.sessions : []) {
          if (s.member !== me!.id || s.revoked_seq !== null || s.expires <= now) continue;
          const had = best.get(s.key);
          if (!had || s.expires > had.expires) best.set(s.key, { key: s.key, label: s.label, expires: s.expires });
        }
      }),
  );
  return [...best.values()].sort((a, b) => (a.expires < b.expires ? 1 : a.expires > b.expires ? -1 : 0));
}

/** How long the start page waits for the links before it is drawn without the Claude line. */
const LINKS_MS = 6_000;

// ---------------------------------------------------------------- a fresh tab's invite link, while this page is open

/** The invite seed of a tab just started (or a link made again) on this page: never stored, gone on reload. */
const pending = new Map<string, Uint8Array>();

function joinLinkOf(data: GroupData, seed: Uint8Array): string {
  return joinUrl(location.origin, data.group, data.viewKey, "m2", b64(seed));
}

// ---------------------------------------------------------------- what the dashboard lends a tab

/** The dashboard, as a tab's cards use it: its record, who is signed in, and its signer (one passkey check, then the
 * dashboard draws itself again). */
export interface TabHost {
  data: GroupData;
  me(): { member: MemberId; cred: string } | null;
  sign(make: (st: State) => EventBodyOf, step: (t: string) => void): Promise<SignedEvent>;
  /** to Settings, onto one of its cards */
  openSettings(focus?: string): void;
  /** draw the dashboard again (something a card waited for has arrived) */
  redraw(): void;
}

// ---------------------------------------------------------------- /tab: start one

const RESIGN_MS = 8 * 60_000;

export async function renderStartTab(root: HTMLElement, r: { with: string; from?: string; link?: string; anew?: boolean }): Promise<void> {
  replaceKids(root, h("p", "loading", h("span", "spinner", ""), "Getting ready…"));
  // the tabs from the person's other devices first: one with this friend may be there already
  const [cfg, ed] = await Promise.all([getConfig(), ed25519Supported(), r.from ? null : within(syncMyTabs().catch(() => false), 4_000, false)]);
  if (!cfg.tabs || !cfg.member_tabs) {
    startMessage(root, "Not on this server yet", "Keeping things with one friend isn't switched on here yet.");
    return;
  }
  if (!ed) {
    startMessage(root, "This browser can't check signatures", ED25519_MISSING);
    return;
  }

  // a fresh start after a close: the closed record, the people in it, its balance. Only the passkey this phone used in
  // that very tab starts it fresh: its person is the new tab's starter, and the balance follows them (never another
  // person who happens to use this phone too); the server holds the same rule, by passkey
  let fresh: { data: GroupData; st: State; me: MemberId; other: string; mine: MyPasskey } | null = null;
  if (r.from) {
    const kept = loadGroup(r.from);
    const data = kept ? new GroupData(r.from, kept.view_key) : null;
    try {
      if (data) await data.loadAll();
    } catch {
      // shown below
    }
    const st = data?.state;
    if (!kept || !data || !st || !data.ok || !st.tab || !st.closed) {
      startMessage(root, "Can't start fresh from here", "Open the closed one on this phone first, then tap “Start fresh with the balance”.");
      return;
    }
    const meM = kept.me ? st.members.find((m) => m.id === kept.me!.member && m.passkey?.cred === kept.me!.cred && m.joined_seq !== null && m.removed_seq === null) : undefined;
    const o = meM ? otherOf(st, meM.id) : undefined;
    if (!meM?.passkey || !o) {
      const [a, b] = st.members.map((m) => m.name);
      startMessage(
        root,
        "Not with this phone",
        `Only ${a} or ${b} can start it fresh, each with the passkey they used in it, and this phone doesn't have either. Open it on your own phone, or ask the other one to start it.`,
      );
      return;
    }
    const c = await getContinued(r.from, kept.view_key);
    if (c?.by) {
      const said = continuedText(st, meM.id, c.by, r.from);
      startMessage(root, said.title, said.text, said.link);
      return;
    }
    fresh = { data, st, me: meM.id, other: o.name, mine: { passkey: meM.passkey, name: meM.name, group: r.from, groupName: st.name, tab: true, closed: true } };
  }

  const usable = fresh ? [fresh.mine] : (await myPasskeys()).filter((p) => !p.tab);
  if (!usable.length) {
    startMessage(
      root,
      "Start it on your own phone",
      "Starting one takes the passkey you already use in a group here. Open this link on that phone, or ask your friend to start it.",
    );
    return;
  }

  // a tab with this friend already: that one, never a second by accident (an assistant only knows the ones it is in)
  const once = !fresh && !r.anew;

  const problem = passkeyProblem();
  const theirIn = h("input", { class: "input", attrs: { id: "tab-with", type: "text", maxlength: "80", placeholder: "Dana", autocomplete: "off", autocapitalize: "words" } });
  theirIn.value = fresh ? fresh.other : r.with;
  if (fresh) theirIn.disabled = true;
  // several people on this phone (rare): pick who you are
  const names = [...new Map(usable.map((p) => [p.passkey.cred, p])).values()];
  // the Claude links each of them has; the link that asked says which of them this is about
  const links = new Map<B64, MyLink[]>();
  await Promise.all(names.map(async (p) => links.set(p.passkey.cred, await within(linksOfPasskey(p.passkey.cred), LINKS_MS, []))));
  const asking = r.link ? names.findIndex((p) => links.get(p.passkey.cred)!.some((l) => l.key === r.link)) : -1;
  const sure = names.length === 1 ? names[0]! : asking >= 0 ? names[asking]! : null;
  // only that person's own (on a shared phone, never the other's); not clear who: asked again once they picked
  if (once && r.with && sure && (await showExisting(root, r, sure.passkey.cred))) return;
  const who = names.length > 1 ? h("select", { class: "select", attrs: { id: "tab-me" } }, ...names.map((p, i) => h("option", { attrs: { value: String(i) } }, `${p.name} (as in ${p.groupName})`))) : null;
  if (who && asking >= 0) who.value = String(asking);
  const pick = () => names[who ? Number(who.value) || 0 : 0]!;
  const status = statusLine();
  const btn = button("Start with my passkey", "btn primary big", "key");
  if (problem) btn.disabled = true;

  // Claude in it from the start, with the same passkey check: the link that asked (chit_start_tab) and no other, or,
  // started by hand, the person's longest-running one. Ticked, and said in plain words before the tap
  const box = h("input", { attrs: { type: "checkbox", id: "tab-claude" } });
  box.checked = true;
  const claudeRow = h("label", { class: "check tab-claude-opt", attrs: { for: "tab-claude" } }, box, h("span", null, h("b", null, "Claude can log here too"), h("small", null, CLAUDE_START)));
  const linkFor = (p: MyPasskey): MyLink | null => {
    const mine = links.get(p.passkey.cred) ?? [];
    return (r.link ? mine.find((l) => l.key === r.link) : mine[0]) ?? null;
  };
  // the link that asked isn't in any record of theirs here: said, never replaced by another one quietly
  const noClaude = h("p", "muted small tab-claude-none", "The Claude link that sent you here couldn't be found on this device, so Claude won't see this yet. You can let it in later, in Settings.");
  const showClaude = () => {
    claudeRow.hidden = !linkFor(pick());
    noClaude.hidden = !r.link || !claudeRow.hidden;
  };
  who?.addEventListener("change", showClaude);
  showClaude();

  // what comes over, as the fresh tab will hold it (the closed one's person on this phone is its m1)
  const carried = fresh
    ? carryOver(
        fresh.st,
        { [fresh.me]: "m1", [otherOf(fresh.st, fresh.me)!.id]: "m2" },
        { group: fresh.data.group, seq: fresh.st.head.seq, hash: fresh.st.head.hash, code: ledgerFingerprint(fresh.st.head.seq, fresh.st.head.hash) },
        today(),
      )
    : [];

  // kept across retries: never a second tab for one tap, never a balance brought over twice
  const ids = { group: randomB64(16), viewKey: randomB64(24) };
  let invite: { seed: Uint8Array; pub: string } | null = null;
  type Sent = { event: SignedEvent; state: State; at: number; by: MyPasskey; link: MyLink | null };
  let signed: Sent | null = null;
  let made = false;
  /** every one sent: with the answers lost, any of them may be the tab */
  const sent: Sent[] = [];
  /** a try got no answer: the tab may be there */
  let maybe = false;
  let data: GroupData | null = null;

  btn.addEventListener("click", () => {
    void runBusy(
      btn,
      status,
      async (step) => {
        const p = fresh ? fresh.mine : (signed?.by ?? pick());
        const other = nameText(theirIn.value, "Their name");
        if (nameKey(other) === nameKey(p.name)) throw new Error("That's your own name. Type your friend's name.");
        theirIn.value = other;
        if (once && !signed && (await showExisting(root, { ...r, with: other }, p.passkey.cred))) return;
        if (!signed || (!made && Date.now() - signed.at > RESIGN_MS)) {
          invite ??= await newEd25519Key();
          const ts = new Date().toISOString();
          const offered = linkFor(p);
          const link = offered && box.checked && offered.expires > ts ? offered : null;
          const ev = {
            v: 1,
            group: ids.group,
            seq: 1,
            prev: "",
            ts,
            actor: "m1",
            type: "genesis",
            body: {
              name: tabName(p.name, other),
              origin: location.origin,
              rp_id: location.hostname,
              admin_name: p.name,
              passkey: p.passkey,
              view_hash: b64(await sha256(utf8(ids.viewKey))),
              // the Claude link the person already uses, when they left it ticked (the server checks this same passkey
              // granted it, and that it runs no longer here); never a new one
              ...(link ? { session: { key: link.key, label: link.label, expires: link.expires } } : {}),
              tab: { name: other, invite_key: invite.pub, ...(fresh ? { from: { group: fresh.data.group, head: fresh.st.head.hash } } : {}) },
            },
          } as UnsignedEvent;
          step("Confirm with your passkey…");
          let ev2: SignedEvent;
          try {
            ev2 = await signWithPasskey(ev, p.passkey.cred);
          } catch (err) {
            throw new Error(`${passkeyErrorMessage(err, "starting it")} If this phone doesn't have your passkey for ${p.groupName}, open the link on the phone that does.`);
          }
          let state: State;
          try {
            state = await applyEvent(null, ev2);
          } catch (err) {
            throw new Error(`This can't be started: ${describeError(err)}`);
          }
          signed = { event: ev2, state, at: Date.now(), by: p, link };
          theirIn.disabled = true;
          box.disabled = true;
          if (who) who.disabled = true;
          setLabel(btn, "Try again");
        }
        if (!made) {
          step("Starting it…");
          let device: LinkedDevice | null = null;
          // noted before it goes: the key to it is only here, and the answer may never come (a closed page)
          const mine = { view_key: ids.viewKey, name: signed.state.name, me: { member: "m1", cred: p.passkey.cred }, tab: tabMemo(signed.state, other) };
          saveGroup(ids.group, { ...mine, starting: Date.now() });
          if (!sent.includes(signed)) sent.push(signed);
          try {
            device = await createTab(signed.event, ids.viewKey, once, true);
            if (device) linkedNow.add(ids.group);
          } catch (err) {
            // a retry after a lost answer: the first try went through
            let lost = false;
            if (err instanceof ApiError && err.status === 409 && err.code === "duplicate") {
              for (const s of sent) {
                if (!(await alreadyThere(ids.group, ids.viewKey, s.state.head.hash))) continue;
                signed = s;
                lost = true;
                break;
              }
            }
            maybe ||= maybeSaved(err);
            if (!lost) {
              if (!maybe) forgetGroup(ids.group); // refused: there is no such tab
              // a fresh start someone got to first (the other person, or this person elsewhere): nothing was made here,
              // and no balance is brought over
              if (fresh && err instanceof ApiError && err.code === "already_continued") {
                const said = continuedText(fresh.st, fresh.me, "", fresh.data.group, err.message);
                startMessage(root, said.title, said.text, said.link);
                return;
              }
              // started already in another browser: that one, now kept here too; nothing was made
              if (err instanceof HaveTabError) {
                keepTabs(p.passkey.cred, err.tabs);
                if (await showExisting(root, { ...r, with: other }, p.passkey.cred)) return;
                throw new Error(`You already have one with ${other}, but it can't be opened just now. Try again in a moment.`);
              }
              // the Claude link was revoked or ran out since this page read it: nothing was made; start without it
              if (signed.link && err instanceof ApiError && err.status === 400 && ["not_authorised", "bad_time", "duplicate"].includes(err.code ?? "")) {
                links.set(p.passkey.cred, (links.get(p.passkey.cred) ?? []).filter((l) => l.key !== signed!.link!.key));
                signed = null;
                box.disabled = false;
                showClaude();
                throw new Error(`That Claude link no longer works, so nothing was started. Tap again to start ${linkFor(p) ? "with your other one" : "without Claude"}.`);
              }
              if (err instanceof ApiError && err.code === "not_eligible") {
                throw new Error(
                  fresh
                    ? err.message || "This passkey can't start that tab fresh."
                    : `Only someone who is in a group here can start one, with that group's passkey. Ask ${other} to start it instead.`,
                );
              }
              throw err;
            }
          }
          made = true;
          data = new GroupData(ids.group, ids.viewKey);
          data.adoptAll([signed.event], signed.state, [signed.state.head.hash]);
          saveGroup(ids.group, {
            ...mine,
            ...(device ? { tick_link: { token: device.token, member: "m1", cred: p.passkey.cred } } : {}),
            ...(!signed.link && linkFor(p) ? { claude_no: true } : {}),
          });
          if (signed.link) rememberLink(signed.link.key, signed.state, ids.group, "m1");
          pending.set(ids.group, invite!.seed);
        }
        // a fresh start: the balance comes over, one entry (one passkey check) per currency, worked out from the record
        // each time (what is already there is never brought twice; a start cut short is finished on the tab itself)
        if (fresh) {
          setLabel(btn, "Bring the balance over");
          await bringOver(data!, p.passkey.cred, "m1", fresh.st, step);
        }
        const url = dashboardUrl(location.origin, ids.group, ids.viewKey);
        history.replaceState(null, "", url.slice(location.origin.length));
        await mountDashboard(root, { data: data!, tabWelcome: (host) => tabSteps(host, { other, ...(signed!.link ? { claude: signed!.link.key === r.link ? "asked" : "in" } : {}) }), preloaded: true });
        window.scrollTo(0, 0);
      },
      (err) => describeError(err),
    );
  });

  const lede = fresh
    ? `A fresh one with ${fresh.other}, the balance brought over. The closed one stays as it is, readable.`
    : "What each of you paid, and who owes whom. Nobody else can join.";
  const titleOf = () => `You and ${theirIn.value.trim() || "a friend"}`;
  const title = h("h1", "invite-name", fresh ? `You and ${fresh.other}` : titleOf());
  if (!fresh) theirIn.addEventListener("input", () => (title.textContent = titleOf()));
  const band = brandBar(undefined, h("p", "invite-from", fresh ? "Start fresh" : "With a friend"), title);
  band.classList.add("invite-top");
  const me = names[0]!;
  replaceKids(
    root,
    band,
    h(
      "div",
      "slip-wrap",
      h(
        "section",
        { class: "card form slip tab-start", attrs: { "aria-label": fresh ? "Start fresh" : "Start with a friend" } },
        h("p", "slip-lede", lede),
        problem ? h("div", "banner bad", icon("warn"), h("p", null, problem)) : null,
        h("label", { class: "field", attrs: { for: "tab-with" } }, h("span", null, "Their name"), theirIn),
        who
          ? h("label", { class: "field", attrs: { for: "tab-me" } }, h("span", null, "You are"), h("span", "sel", who))
          : h("p", "join-as", "You are ", h("b", null, me.name), "."),
        carried.length
          ? h(
              "div",
              "carry",
              h("p", "carry-l", "Comes over"),
              h("ul", null, ...carried.map((b) => h("li", null, `${b.paid[0]!.m === "m1" ? `${fresh!.other} owes you` : `You owe ${fresh!.other}`} ${money(b.total, b.currency)}`))),
            )
          : fresh
            ? h("p", "muted", "Nothing to bring over: you were square.")
            : null,
        claudeRow,
        noClaude,
        btn,
        h(
          "p",
          "hint",
          carried.length
            ? `One Face ID to start, then one for the balance${carried.length > 1 ? ` in each of its ${carried.length} currencies` : ""}.`
            : `One Face ID, with the passkey you already have. Then you send ${fresh ? fresh.other : "your friend"} the link.`,
        ),
        status,
      ),
    ),
  );
  if (!theirIn.value) theirIn.focus();
}

/** The words under "Claude can log here too", before the tap that puts the link in. */
export const CLAUDE_START = "Your Claude link reads and logs in this tab. Anyone who uses that Claude account sees it too.";

/**
 * "You already have one with Dana": open it, or let the Claude link that asked into it with one passkey check. A
 * different friend of the same name is one tap away. `cred`: whose tabs (a shared phone holds other people's too).
 * false: none of theirs on this device that works (gone, closed).
 */
async function showExisting(root: HTMLElement, r: { with: string; link?: string }, cred: B64): Promise<boolean> {
  for (const g of listAll()) {
    if (!g.store.tab || g.store.tab.closed || g.store.me?.cred !== cred || nameKey(g.store.tab.with) !== nameKey(r.with)) continue;
    if (await showTab(root, g, r)) return true;
  }
  return false;
}

async function showTab(root: HTMLElement, g: ReturnType<typeof listAll>[number], r: { with: string; link?: string }): Promise<boolean> {
  const me = g.store.me!;
  const data = new GroupData(g.group, g.viewKey);
  data.known = true;
  const [links] = await Promise.all([within(linksOfPasskey(me.cred, g.group), LINKS_MS, []), data.loadAll().catch(() => undefined)]);
  if (dropIfGone(g, data)) return false;
  const st = data.state;
  const mine = st?.members.find((m) => m.id === me.member && m.passkey?.cred === me.cred && m.removed_seq === null);
  if (!st || !data.ok || data.offline || st.closed || !mine) return false;
  const other = otherOf(st, me.member)?.name ?? g.name;
  const now = new Date().toISOString();
  const inside = new Set(st.sessions.filter((s) => s.member === me.member && s.revoked_seq === null && s.expires > now).map((s) => s.key));
  // a link that was in this tab once can't come back in (a key is granted once per record)
  const was = new Set(st.sessions.map((s) => s.key));
  const out = links.filter((l) => !was.has(l.key));
  // the link that asked; opened by hand, any of theirs, while none is in it
  const link = r.link ? (out.find((l) => l.key === r.link) ?? null) : inside.size ? null : (out[0] ?? null);
  const open = h("a", { class: link ? "btn" : "btn primary", attrs: { href: dashboardUrl(location.origin, g.group, g.viewKey) } }, `Open you and ${other}`);
  const status = statusLine();
  const yes = button("Let Claude log here", "btn primary", "key");
  const lede = h(
    "p",
    "lede",
    link
      ? `Claude isn't in it yet. ${CLAUDE_TOO}`
      : r.link && was.has(r.link) && !inside.has(r.link)
        ? "The Claude link that sent you here was taken out of this tab, and can't go back in. Open it and make a new link in Settings, under My links."
      : r.link && !inside.has(r.link)
        ? "The Claude link that sent you here couldn't be found on this device, so Claude still can't see it."
        : inside.size
          ? "Claude can log here already."
          : "It's on this device.",
  );
  yes.addEventListener("click", () => {
    void runBusy(
      yes,
      status,
      async (step) => {
        step("Confirm with your passkey…");
        await appendOwn(data, me.cred, me.member, () => ({ type: "delegate", body: { key: link!.key, label: link!.label, expires: link!.expires } }));
        rememberLink(link!.key, data.state!, g.group, me.member);
        yes.remove();
        open.classList.add("primary");
        setStatus(status, "ok", r.link ? "Done: Claude can log here now. Go back to it and say “done”." : "Done: Claude can log here now.");
      },
      (err) => describeError(err),
    );
  });
  const anew = h("button", { class: "linkish small", attrs: { type: "button" } }, `A different ${other}? Start a new one`);
  anew.addEventListener("click", () => void renderStartTab(root, { ...r, anew: true }));
  replaceKids(root, brandBar(), h("div", "message tab-have", icon("info", "icon big"), h("h1", null, `You already have one with ${other}`), lede, link ? yes : null, open, status, anew));
  return true;
}

function startMessage(root: HTMLElement, title: string, text: string, link?: { href: string; label: string }): void {
  replaceKids(
    root,
    brandBar(),
    h(
      "div",
      "message",
      icon("info", "icon big"),
      h("h1", null, title),
      h("p", "lede", text),
      link ? h("a", { class: "btn primary", attrs: { href: link.href } }, link.label) : null,
      h("a", { class: "btn", attrs: { href: "/" } }, "Go to the start page"),
    ),
  );
}

/**
 * What a closed tab's page (and its start-fresh page) says once it was started fresh: the fresh one's link when this
 * phone knows it, else who started it. `by`: their member id in the closed tab ("" when only the server's words are
 * known, `said`). Never anything this phone doesn't already hold.
 */
export function continuedText(st: State, me: MemberId | null, by: string, group: string, said?: string): { title: string; text: string; link?: { href: string; label: string } } {
  const local = listAll().find((g) => g.store.tab?.from === group);
  if (local) return { title: "Started fresh already", text: "The fresh one is on this phone.", link: { href: dashboardUrl(location.origin, local.group, local.viewKey), label: "Open the fresh one" } };
  if (!by && said) return { title: "Started fresh already", text: said };
  if (by === me) return { title: "Started fresh already", text: "You already started a fresh one from it, on another phone or browser. Open it there." };
  const name = st.members.find((m) => m.id === by)?.name ?? "The other person";
  return { title: "Started fresh already", text: `${name} already started a fresh one. Ask ${name} for the link.` };
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Brings over what is still missing of `closed`'s balance into `data` (a tab started fresh from it), one passkey check
 * per currency; each entry is worked out again from the latest record right before it is signed. */
async function bringOver(data: GroupData, cred: B64, actor: MemberId, closed: State, step: (t: string) => void): Promise<void> {
  const day = today();
  for (;;) {
    const left = missingCarry(closed, data.state!, day);
    if (!left.length) return;
    step(left.length > 1 ? `Bringing the balance over: ${left[0]!.currency}, then ${left.length - 1} more. Confirm with your passkey…` : `Bringing the balance over (${left[0]!.currency}). Confirm with your passkey…`);
    await appendOwn(data, cred, actor, (st) => {
      const body = missingCarry(closed, st, day)[0];
      return body ? { type: "expense", body } : null;
    });
  }
}

async function alreadyThere(group: string, viewKey: string, genesisHash: string): Promise<boolean> {
  try {
    const { events } = await getEvents(group, viewKey, 0);
    return !!events[0] && (await eventHash(events[0])) === genesisHash;
  } catch {
    return false;
  }
}

/** records this page got a fresh device token for: a link kept from before may have ended, so it doesn't count */
const linkedNow = new Set<string>();

/** One event by this phone's passkey, on top of `data` (no dashboard yet): build from the latest state (null: nothing
 * to do any more), sign, check, post, keep. */
async function appendOwn(data: GroupData, cred: B64, actor: MemberId, make: (st: State) => EventBodyOf | null): Promise<boolean> {
  for (let tries = 0; tries < 2; tries++) {
    if (data.unsure.length) {
      // an earlier one whose answer was lost may be in the record: looked at before anything more is signed
      const same = data.unsure.filter((u) => asksFor(u, make));
      await data.pull();
      if (data.pullError) throw new Error(data.pullError);
      const was = data.landed();
      if (was && same.includes(was)) return true; // this very one is in already
    }
    const st = data.state!;
    const body = make(st);
    if (!body) return false;
    const ev = { v: 1, group: data.group, seq: st.head.seq + 1, prev: st.head.hash, ts: laterIso(new Date().toISOString(), st.head.ts), actor, ...body } as UnsignedEvent;
    let signed: SignedEvent;
    try {
      signed = await signWithPasskey(ev, cred);
    } catch (err) {
      throw new Error(passkeyErrorMessage(err, "signing"));
    }
    const next = await applyEvent(st, signed);
    try {
      // this passkey check proves the device too, unless one here just did (TICK_SYNC): the ticks go with the person
      const device = (await data.send(signed, st, next, () => postEvent(data.group, data.viewKey, signed, { link: !linkedNow.has(data.group) })))?.device;
      if (device) linkedNow.add(data.group);
      if (device) saveGroup(data.group, { view_key: data.viewKey, tick_link: { token: device.token, member: device.member, cred } });
    } catch (err) {
      if (err instanceof StaleError && tries === 0) continue;
      throw err;
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- the steps right after starting (or joining)

/** Tabs whose "Let Claude log here too" step is on this page: the line under the title needn't say it twice. */
const offered = new Set<string>();

/**
 * Right after starting: "Send Dana the link" (Share, or Later: the tab works before Dana joins), and that Claude can
 * log here already (`claude`: "asked" when the assistant's own link brought the person here). After joining: "Let
 * Claude log here too", once the records said which live link this passkey granted (Not now is as plain). Each step can
 * be done later from Settings.
 */
export function tabSteps(host: TabHost, o: { other: string; joined?: boolean; claude?: "asked" | "in" }): HTMLElement {
  const wrap = h("section", { class: "welcome tab-steps", attrs: { "aria-labelledby": "tab-steps-title" } });
  const seed = pending.get(host.data.group);
  const steps: HTMLElement[] = [];
  if (seed && !o.joined) steps.push(sendStep(host, o.other, seed));
  wrap.append(h("h2", { class: "welcome-title", attrs: { id: "tab-steps-title" } }, o.joined ? `You're in: you and ${o.other}` : `Started: you and ${o.other}`));
  if (o.claude) {
    wrap.append(h("p", "tab-claude-in", icon("check", "icon sm"), h("span", null, o.claude === "asked" ? "Claude can log here now. Go back to it and say “done”." : `Claude can log here now: “lunch with ${o.other}, I paid 24, split evenly”.`)));
  }
  const list = h("ol", "tab-step-list", ...steps);
  if (steps.length) wrap.append(list);
  const me = host.me();
  if (o.joined && me) {
    offered.add(host.data.group);
    void linksOfPasskey(me.cred, host.data.group).then((links) => {
      if (!links[0]) return;
      list.append(claudeStep(host, links[0], o.other));
      wrap.append(list);
    });
  }
  return wrap;
}

function stepItem(n: string, title: string, lede: string, ...rest: Array<HTMLElement | null>): HTMLElement {
  return h("li", { class: "card tab-step", attrs: { "data-step": n } }, h("h3", "tab-step-title", title), h("p", "tab-step-lede", lede), ...rest);
}

/** "Send Dana the link": the share sheet (or copy), or Later. The link is the invite: whoever has it joins as Dana. */
function sendStep(host: TabHost, other: string, seed: Uint8Array): HTMLElement {
  const url = joinLinkOf(host.data, seed);
  const done = h("p", { class: "tab-step-done", attrs: { role: "status", hidden: "" } });
  const share = shareButton("Chit", `For what we split, just you and me`, url);
  share.classList.add("primary");
  share.querySelector("span")!.textContent = "Share the link";
  const later = button("Later", "btn");
  const acts = h("div", "row gap tab-step-acts", share, later);
  const li = stepItem(
    "send",
    `Send ${other} the link`,
    `${other} opens it and joins with one Face ID. You can add things already.`,
    acts,
    h("details", "tab-step-copy", h("summary", null, "Or copy it"), h("p", { class: "linkbox mono", attrs: { tabindex: "0" } }, url), copyButton(() => url, "Copy link", "btn small")),
    h("p", "hint", `It works once, for ${other} only: send it to them yourself.`),
    done,
  );
  share.addEventListener("click", () => {
    done.hidden = false;
    done.textContent = `Shared. When ${other} joins, it says so here.`;
  });
  later.addEventListener("click", () => {
    li.classList.add("skipped");
    replaceKids(acts, h("p", "tab-step-later", `Later is fine: Settings › Send ${other} the link.`));
    li.querySelector(".tab-step-copy")?.remove();
    li.querySelector(".hint")?.remove();
    pending.delete(host.data.group);
  });
  return li;
}

/** "Let Claude log here too": one passkey check puts the Claude link this person already uses into this record. */
function claudeStep(host: TabHost, link: MyLink, other: string): HTMLElement {
  const yes = button("Let Claude log here", "btn primary", "key");
  const no = button("Not now", "btn");
  const status = statusLine();
  const acts = h("div", "row gap tab-step-acts", yes, no);
  const li = stepItem("claude", "Let Claude log here too", CLAUDE_TOO, acts, status);
  no.addEventListener("click", () => {
    li.classList.add("skipped");
    saveGroup(host.data.group, { view_key: host.data.viewKey, claude_no: true });
    replaceKids(acts, h("p", "tab-step-later", "Not now. You can do it later in Settings."));
  });
  yes.addEventListener("click", () => {
    void runBusy(
      yes,
      status,
      async (step) => {
        await coverLink(host, link, step);
        replaceKids(acts);
        setStatus(status, "ok", `Done. Tell Claude: “lunch with ${other}, I paid 24, split evenly”.`);
      },
      (err) => describeError(err),
    );
  });
  return li;
}

export const CLAUDE_TOO = "The same Claude link can then read and log in this tab. Anyone who uses that Claude account sees it too.";

/** The delegate that brings `link` in: the same key, its name, its end (the server lets it run no longer than there). */
async function coverLink(host: TabHost, link: MyLink, step: (t: string) => void): Promise<void> {
  let signed: SignedEvent;
  try {
    signed = await host.sign(() => ({ type: "delegate", body: { key: link.key, label: link.label, expires: link.expires } }), step);
  } catch (err) {
    if (err instanceof ApiError && err.code === "not_authorised") throw new Error("That Claude link no longer works (revoked or run out). Make a new one under Settings › My links.");
    throw err;
  }
  const me = host.me();
  const st = host.data.state;
  if (me && st) rememberLink(link.key, st, host.data.group, me.member);
  void signed;
}

// ---------------------------------------------------------------- the invite Dana opens

/** The invite page's words for a tab: who started it, and what is in it so far from Dana's side. */
export function tabInviteText(st: State, member: MemberId): { from: string; title: string; sofar: string | null } {
  const starter = st.members.find((m) => m.id === "m1")?.name ?? "Someone";
  const live = st.entries.filter((e) => !e.voided && e.kind === "expense");
  let sofar: string | null = null;
  // a fresh start: only the balance brought over from the closed one so far
  const brought = live.filter((e) => (e.body as ExpenseBody).imported?.startsWith("the closed tab"));
  if (live.length && brought.length === live.length) {
    sofar = `Brought over from before: ${standingText(st, member, starter)}.`;
  } else if (live.length) {
    const last = live[live.length - 1]!;
    const b = last.body as ExpenseBody;
    const share = b.owed.find((s) => s.m === member)?.amt ?? 0;
    sofar = `${b.desc} ${money(b.total, b.currency)}, your share ${money(share, b.currency)}${live.length > 1 ? ` (and ${live.length - 1} more)` : ""}. ${standingText(st, member, starter)}.`;
  }
  return { from: `${starter} started a tab with you`, title: `You and ${starter}`, sofar };
}

// ---------------------------------------------------------------- the tab's own cards on the dashboard

/** A tab's parts of the dashboard: the line under the title, the two people, Settings' own cards, the closed banner.
 * Built once per dashboard; each part keeps its status lines across re-renders. */
export class TabPanel {
  private readonly host: TabHost;
  private readonly sendEl = h("section", "sec sub tab-send-sec");
  private readonly claudeEl = h("section", "sec sub tab-claude-sec");
  private readonly closeEl = h("section", "sec sub tab-close-sec");
  private readonly sendStatus = statusLine();
  private readonly claudeStatus = statusLine();
  private readonly closeStatus = statusLine();
  private sendBtn: HTMLButtonElement | null = null;
  private shown: HTMLElement | null = null;
  private confirming = false;
  private claudeDone = false;
  /** the person's live Claude links, from their other records (asked once per page and passkey) */
  private links: { cred: string; list: MyLink[] } | null = null;
  /** a closed tab: whether it was started fresh, and by whom (asked once per page; undefined: not known yet) */
  private continued: string | null | undefined = undefined;
  private continuedAsked = false;
  /** a fresh tab: the closed one it continues, as this phone holds it (null: not loaded; "none": not on this phone) */
  private closedFrom: State | "none" | null = null;
  private readonly carryStatus = statusLine();
  private carryBtn: HTMLButtonElement | null = null;

  constructor(host: TabHost) {
    this.host = host;
  }

  /** The other person's name: the tab's title. */
  title(st: State): string {
    return otherOf(st, this.host.me()?.member ?? null)?.name ?? st.name;
  }

  /** One quiet line under the title while the other person has not joined, and one while the person's Claude can't see
   * this tab: never a nag, one tap to each. Claude's goes once it is in, or once they said no here. */
  underTitle(st: State): HTMLElement | null {
    const me = this.host.me();
    if (st.closed || !me) return null;
    const line = (cls: string, text: string, act: string, focus: string) =>
      h("p", cls, `${text} · `, h("button", { class: "linkish", attrs: { type: "button" }, onclick: () => this.host.openSettings(focus) }, act));
    const w = waitingFor(st, me.member);
    const group = this.host.data.group;
    const claude = this.host.data.ok && !offered.has(group) && !loadGroup(group)?.claude_no && this.linksOut(st, me).length > 0 && !this.linksIn(st, me).size;
    const lines = [
      ...(w ? [line("tab-wait", `${w.name} hasn't joined yet`, `Send ${w.name} the link`, "tab-send")] : []),
      ...(claude ? [line("tab-wait tab-noclaude", "Claude can't see this yet", "Let Claude log here", "tab-claude-yes")] : []),
    ];
    return lines.length > 1 ? h("div", null, ...lines) : (lines[0] ?? null);
  }

  /** The person's Claude links that work in this tab now. */
  private linksIn(st: State, me: { member: MemberId }): Set<B64> {
    const now = new Date().toISOString();
    return new Set(st.sessions.filter((s) => s.member === me.member && s.revoked_seq === null && s.expires > now).map((s) => s.key));
  }

  /** The person's live Claude links that are not in this tab, the longest-running first; [] until the records said
   * (asked once; the page is drawn again when there is one to offer). */
  private linksOut(st: State, me: { member: MemberId; cred: string }): MyLink[] {
    if (this.links?.cred !== me.cred) {
      const asked = (this.links = { cred: me.cred, list: [] as MyLink[] });
      void linksOfPasskey(me.cred, this.host.data.group).then((list) => {
        if (this.links !== asked) return;
        asked.list = list;
        // drawn again only when there is something to offer: nothing moves under a finger for no reason
        const now = this.host.data.state;
        if (now && !now.closed && list.some((l) => !now.sessions.some((s) => s.key === l.key))) this.host.redraw();
      });
    }
    // never one that was in this tab once (taken out, run out): a key is granted once per record
    const was = new Set(st.sessions.map((s) => s.key));
    return this.links!.list.filter((l) => !was.has(l.key));
  }

  /** The members card: "You and Dana". */
  members(st: State): HTMLElement {
    const me = this.host.me()?.member ?? null;
    const rows = [...st.members].sort((a, b) => Number(b.id === me) - Number(a.id === me));
    const status = (m: State["members"][number]) =>
      m.removed_seq !== null ? "invite cancelled" : m.joined_seq === null ? "hasn't joined yet" : m.id === "m1" ? "started it" : `joined #${m.joined_seq}`;
    const o = otherOf(st, me);
    return h(
      "section",
      "sec sub members-sec",
      h("h3", null, me && o ? `You and ${o.name}` : rows.map((m) => m.name).join(" and ")),
      h(
        "div",
        "card",
        h(
          "ul",
          "members",
          ...rows.map((m) =>
            h(
              "li",
              `member${m.removed_seq !== null ? " removed" : ""}`,
              tabAvatar(st, m),
              h("div", "m-main", h("p", "m-name", m.name, m.id === me ? h("span", "pill you", "you") : null), h("p", "m-status", status(m))),
            ),
          ),
        ),
        h("p", "muted small tab-two", "Just the two of you: nobody else can join, and neither of you can take the other out."),
      ),
    );
  }

  /** Settings' own cards for a tab: at the top, send the link (while waiting) and Claude (when this phone knows a
   * link); at the end, the start page and closing. */
  settings(st: State): { top: HTMLElement[]; end: HTMLElement[] } {
    const me = this.host.me();
    if (!me || !this.host.data.ok) return { top: [], end: [] };
    const top: HTMLElement[] = [];
    if (!st.closed) {
      const s = this.send(st);
      if (s) top.push(s);
      const c = this.claude(st, me);
      if (c) top.push(c);
    }
    return { top, end: [...(st.closed ? [] : [this.homeCard(st)]), this.close(st)] };
  }

  private readonly homeEl = h("section", "sec sub tab-home-sec");

  /** Hide from the start page by hand (into its quiet fold); a new entry brings it back. */
  private homeCard(st: State): HTMLElement {
    const g = this.host.data.group;
    const kept = loadGroup(g);
    const hidden = kept?.hidden !== undefined && kept.hidden >= st.head.seq;
    const btn = button(hidden ? "Show on the start page" : "Hide from the start page", "btn small");
    btn.addEventListener("click", () => {
      saveGroup(g, { view_key: this.host.data.viewKey, hidden: hidden ? undefined : st.head.seq });
      this.homeCard(st);
    });
    replaceKids(
      this.homeEl,
      h("h3", null, "Start page"),
      h("div", "card", h("p", "muted small", hidden ? "Hidden there, under “Closed and hidden”, until something new is added." : "Quiet for now? Hide it there; anything new brings it back."), btn),
    );
    return this.homeEl;
  }

  private send(st: State): HTMLElement | null {
    const w = waitingFor(st, this.host.me()?.member ?? null);
    if (!w) {
      this.shown = null;
      return null;
    }
    const btn = (this.sendBtn ??= button(`Send ${w.name} the link`, "btn primary", "share"));
    btn.id = "tab-send";
    if (!btn.dataset.wired) {
      btn.dataset.wired = "1";
      btn.addEventListener("click", () => {
        void runBusy(
          btn,
          this.sendStatus,
          async (step) => {
            let seed = pending.get(this.host.data.group);
            if (!seed) {
              // the link from the start is gone (never stored): a new one, the old one stops working
              step("Making a new link…");
              const k = await newEd25519Key();
              await this.host.sign(() => ({ type: "invite", body: { member: w.id, name: w.name, invite_key: k.pub } }), step);
              seed = k.seed;
              pending.set(this.host.data.group, seed);
            }
            this.shown = sendStep(this.host, w.name, seed);
            replaceKids(this.sendEl, ...this.sendKids(w.name, btn));
          },
          (err) => describeError(err),
        );
      });
    }
    replaceKids(this.sendEl, ...this.sendKids(w.name, btn));
    return this.sendEl;
  }

  private sendKids(name: string, btn: HTMLButtonElement): Array<HTMLElement | null> {
    const fresh = pending.has(this.host.data.group);
    return [
      h("h3", null, `${name} hasn't joined yet`),
      this.shown
        ? h("ol", "tab-step-list", this.shown)
        : h(
            "div",
            "card",
            h("p", null, `Send ${name} the link: they join with one Face ID. Everything you add before then is there for them.`),
            btn,
            h("p", "hint", fresh ? "The link you made when you started it." : "A new link, with your passkey: any link you sent before stops working."),
            this.sendStatus,
          ),
    ];
  }

  private claude(st: State, me: { member: MemberId; cred: string }): HTMLElement | null {
    const link = this.linksOut(st, me)[0];
    if (!link && !this.claudeDone) return null; // none, or already logging here: My links shows it
    const btn = button("Let Claude log here", "btn", "key");
    btn.id = "tab-claude-yes";
    btn.addEventListener("click", () => {
      void runBusy(
        btn,
        this.claudeStatus,
        async (step) => {
          await coverLink(this.host, link!, step);
          this.claudeDone = true;
          setStatus(this.claudeStatus, "ok", "Done: Claude can read and log here now.");
        },
        (err) => describeError(err),
      );
    });
    replaceKids(this.claudeEl, h("h3", null, "Claude"), h("div", "card", h("p", null, CLAUDE_TOO), this.claudeDone ? null : btn, this.claudeStatus));
    return this.claudeEl;
  }

  private close(st: State): HTMLElement {
    const me = this.host.me()!;
    const o = otherOf(st, me.member);
    const name = o?.name ?? "your friend";
    if (st.closed) {
      replaceKids(this.closeEl, h("h3", null, "Closed"), h("div", "card", h("p", null, closedLine(st, me.member)), this.freshPart(st)));
      return this.closeEl;
    }
    const waiting = !!waitingFor(st, me.member);
    const open = button(waiting ? "Cancel it" : "Close it", "btn danger");
    open.addEventListener("click", () => {
      this.confirming = true;
      replaceKids(this.closeEl, ...this.closeKids(st, name, waiting, open));
      this.closeEl.querySelector<HTMLElement>(".tab-close-yes")?.focus();
    });
    replaceKids(this.closeEl, ...this.closeKids(st, name, waiting, open));
    return this.closeEl;
  }

  private closeKids(st: State, name: string, waiting: boolean, open: HTMLButtonElement): HTMLElement[] {
    const head = h("h3", null, waiting ? "Cancel" : "Close for good");
    // a fresh tab whose balance from before isn't all here: first that (its closed tab can be continued only once, so
    // closing now would strand the rest)
    if (st.tab_from && this.closedFrom && this.closedFrom !== "none" && missingCarry(this.closedFrom, st, today()).length) {
      this.confirming = false;
      return [head, h("div", "card tab-close-wait", h("p", null, "First bring over the balance from before: the button is at the top of this page."))];
    }
    if (!this.confirming) {
      return [
        head,
        h(
          "div",
          "card",
          h("p", null, waiting ? `${name} hasn't joined. Cancel it, and their link stops working.` : `Lost your passkey, or done for good? Close it: nothing more can be added, by either of you or by Claude.`),
          open,
          this.closeStatus,
        ),
      ];
    }
    const yes = button(waiting ? "Cancel it with my passkey" : "Close it with my passkey", "btn danger tab-close-yes", "key");
    const keep = button("Keep it open", "btn");
    keep.addEventListener("click", () => {
      this.confirming = false;
      replaceKids(this.closeEl, ...this.closeKids(st, name, waiting, open));
    });
    yes.addEventListener("click", () => {
      void runBusy(
        yes,
        this.closeStatus,
        async (step) => {
          await this.host.sign(() => ({ type: "close", body: {} }), step);
          this.confirming = false;
        },
        (err) => describeError(err),
      );
    });
    return [
      head,
      h(
        "div",
        { class: "card tab-confirm", attrs: { role: "group", "aria-labelledby": "tab-close-q" } },
        h("p", { class: "tab-confirm-q", attrs: { id: "tab-close-q" } }, waiting ? "Cancel it for good?" : `Close it for good?`),
        h(
          "ul",
          "tab-confirm-list",
          h("li", null, "Nothing more can be added: not by you, not by ", h("b", null, name), ", not by Claude."),
          h("li", null, "What's here stays: you both can still read it and download it."),
          waiting ? h("li", null, `${name}'s link stops working.`) : h("li", null, "Then you can start fresh with the balance: it comes with you."),
        ),
        h("div", "row gap", yes, keep),
        this.closeStatus,
      ),
    ];
  }

  /** The red-free, calm banner of a closed tab, at the top. */
  closedBanner(st: State): HTMLElement | null {
    if (!st.closed) return null;
    const me = this.host.me()?.member ?? null;
    const o = otherOf(st, me);
    return h(
      "div",
      { class: "banner info tab-closed", attrs: { role: "status" } },
      icon("info"),
      h(
        "div",
        "info-main",
        h("p", null, h("b", null, closedLine(st, me))),
        h("p", "small", "Nothing more can be added. Everything here stays readable, for both of you."),
        this.freshPart(st),
      ),
    );
  }

  /**
   * Under a closed tab: "Start fresh with the balance", or, once someone did, a plain line in its place (with the fresh
   * one's link only when this phone already holds it). The server says whether, and by whom, never which tab.
   */
  private freshPart(st: State): HTMLElement {
    const me = this.host.me()?.member ?? null;
    const o = otherOf(st, me);
    const group = this.host.data.group;
    if (!this.continuedAsked) {
      this.continuedAsked = true;
      void getContinued(group, this.host.data.viewKey).then((c) => {
        this.continued = c?.by ?? null;
        if (this.continued) this.host.redraw();
      });
    }
    const local = listAll().some((g) => g.store.tab?.from === group);
    if (this.continued || local) {
      const said = continuedText(st, me, this.continued ?? "", group);
      return h(
        "div",
        "tab-continued",
        h("p", "small", said.text),
        said.link ? h("a", { class: "btn primary small tab-fresh-open", attrs: { href: said.link.href } }, said.link.label) : null,
      );
    }
    return me ? freshButton(group, o?.name ?? "") : h("p", "small", "Whoever still has their passkey can start fresh with the balance.");
  }

  /**
   * A tab started fresh whose balance from before is not all here (the start was cut short: a cancelled Face ID, a
   * lost connection, a closed page): what is still missing, from the closed tab this phone holds, and one tap to bring
   * it over. Never a currency that is there already; gone once everything is.
   */
  carryBanner(st: State): HTMLElement | null {
    const me = this.host.me();
    if (!st.tab_from || st.closed || !me || !this.host.data.ok) return null;
    if (this.closedFrom === null) {
      this.closedFrom = "none";
      void this.loadClosed(st.tab_from.group);
      return null;
    }
    if (this.closedFrom === "none") return null;
    const closed = this.closedFrom;
    const left = missingCarry(closed, st, today());
    if (!left.length) return null;
    const other = otherOf(st, me.member)?.name ?? "the other person";
    const lines = left.map((b) => (b.paid[0]!.m === me.member ? `${other} owes you ${money(b.total, b.currency)}` : `You owe ${other} ${money(b.total, b.currency)}`));
    const btn = (this.carryBtn ??= button("Bring it over with my passkey", "btn primary small", "key"));
    if (!btn.dataset.wired) {
      btn.dataset.wired = "1";
      btn.addEventListener("click", () => {
        void runBusy(
          btn,
          this.carryStatus,
          async (step) => {
            const day = today();
            for (let stale = 0; ; ) {
              if (!missingCarry(closed, this.host.data.state!, day).length) break;
              try {
                await this.host.sign((now) => {
                  const body = missingCarry(closed, now, day)[0];
                  if (!body) throw new AllHere();
                  return { type: "expense", body };
                }, step);
              } catch (err) {
                if (err instanceof AllHere) break;
                if (err instanceof StaleError && stale++ < 2) continue; // someone wrote meanwhile: look again
                throw err;
              }
            }
            setStatus(this.carryStatus, "ok", "The balance from before is all here now.");
          },
          (err) => describeError(err),
        );
      });
    }
    return h(
      "div",
      { class: "banner warn tab-carry", attrs: { role: "status" } },
      icon("info"),
      h(
        "div",
        "info-main",
        h("p", null, h("b", null, "The balance from before isn't all here yet.")),
        h("p", "small", `Still to bring over: ${lines.join(" · ")}.`),
        btn,
        h("p", "small", left.length > 1 ? `One Face ID for each of the ${left.length} currencies.` : "One Face ID."),
        this.carryStatus,
      ),
    );
  }

  private async loadClosed(group: string): Promise<void> {
    const kept = loadGroup(group);
    if (!kept) return;
    const data = new GroupData(group, kept.view_key);
    data.known = true;
    try {
      await data.loadAll();
    } catch {
      return;
    }
    if (!data.ok || !data.state?.closed) return;
    this.closedFrom = data.state;
    this.host.redraw();
  }
}

/** The balance from before is all there already: nothing to sign. */
class AllHere extends Error {}

function tabAvatar(st: State, m: State["members"][number]): HTMLElement {
  const av = avatar(st, m.id);
  if (m.joined_seq === null || m.removed_seq !== null) av.classList.add("invited");
  return av;
}

function closedLine(st: State, me: MemberId | null): string {
  const c = st.closed!;
  const by = c.actor === me ? "you" : (st.members.find((m) => m.id === c.actor)?.name ?? "someone");
  return `Closed on ${fmtDay(c.ts.slice(0, 10))} by ${by}.`;
}

function freshButton(group: string, other: string): HTMLElement {
  return h("a", { class: "btn primary small tab-fresh", attrs: { href: tabUrl(location.origin, other, group) } }, "Start fresh with the balance");
}
