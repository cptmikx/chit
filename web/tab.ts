// Tabs in the web app: just two people, no group. /tab#with=Dana starts one with the passkey this phone already uses
// in a group (one Face ID); the steps after it (send Dana the link; let Claude log here too, a separate consent); the
// tab's own cards in Settings (send the link again, Claude, close it for good, start fresh with the balance); the
// invite page Dana sees. Pure parts are in tab-view.ts.
import type { B64, EventBodyOf, ExpenseBody, MemberId, PasskeyRef, SignedEvent, State, UnsignedEvent } from "../src/core/types.ts";
import { applyEvent, ledgerFingerprint } from "../src/core/chain.ts";
import { b64, eventHash, nameKey, sha256, utf8 } from "../src/core/codec.ts";
import { ApiError, StaleError, createTab, getConfig, getContinued, getEvents, postEvent } from "./api.ts";
import { brandBar, button, copyButton, h, icon, nameText, replaceKids, runBusy, setLabel, setStatus, shareButton, statusLine } from "./dom.ts";
import { GroupData, describeError } from "./groupdata.ts";
import { dashboardUrl, fmtDay, joinUrl, laterIso, tabUrl } from "./links.ts";
import { loadCopy, within } from "./localcopy.ts";
import { ED25519_MISSING, ed25519Supported, newEd25519Key, passkeyErrorMessage, passkeyProblem, randomB64, rememberLink, signWithPasskey } from "./passkey.ts";
import { listAll, loadGroup, loadLinks, saveGroup, type LinkRecord } from "./store.ts";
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

/** The events of a record this phone knows: its own copy, else the server's first page (enough for the people). */
async function eventsOf(group: string, viewKey: string): Promise<SignedEvent[] | null> {
  const kept = await within(loadCopy(group), 1500, null);
  if (kept?.length) return kept;
  try {
    return (await getEvents(group, viewKey, 0)).events;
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
    const body = gen.body as { admin_name: string; passkey: PasskeyRef; name: string; tab?: { name: string } };
    let passkey: PasskeyRef | undefined;
    let name: string | undefined;
    if (me.member === "m1") {
      passkey = body.passkey;
      name = body.admin_name;
    } else {
      const join = events.find((e) => e.type === "join" && (e.body as { member?: string }).member === me.member);
      passkey = (join?.body as { passkey?: PasskeyRef } | undefined)?.passkey;
      const invites = events.filter((e) => e.type === "invite" && (e.body as { member?: string }).member === me.member);
      name = (invites[invites.length - 1]?.body as { name?: string } | undefined)?.name ?? (me.member === "m2" ? body.tab?.name : undefined);
    }
    if (!passkey || passkey.cred !== me.cred || !name) continue;
    out.push({ passkey, name, group: g.group, groupName: body.name, tab: !!body.tab, closed: events.some((e) => e.type === "close") });
  }
  // one per passkey, a group's first (only a group makes a person able to start a tab)
  out.sort((a, b) => Number(a.tab) - Number(b.tab));
  return out.filter((p, i) => out.findIndex((q) => q.passkey.cred === p.passkey.cred) === i);
}

/** A live connector link of this passkey this phone knows (made or added elsewhere): the one that runs longest. */
export function linkOfPasskey(cred: B64, notIn: string): LinkRecord | null {
  const now = new Date().toISOString();
  const mine = loadLinks().filter((r) => r.group !== notIn && r.expires > now && loadGroup(r.group)?.me?.cred === cred);
  return mine.sort((a, b) => (a.expires < b.expires ? 1 : -1))[0] ?? null;
}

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

export async function renderStartTab(root: HTMLElement, r: { with: string; from?: string }): Promise<void> {
  replaceKids(root, h("p", "loading", h("span", "spinner", ""), "Getting ready…"));
  const [cfg, ed] = await Promise.all([getConfig(), ed25519Supported()]);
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

  const problem = passkeyProblem();
  const theirIn = h("input", { class: "input", attrs: { id: "tab-with", type: "text", maxlength: "80", placeholder: "Dana", autocomplete: "off", autocapitalize: "words" } });
  theirIn.value = fresh ? fresh.other : r.with;
  if (fresh) theirIn.disabled = true;
  // several people on this phone (rare): pick who you are
  const names = [...new Map(usable.map((p) => [p.passkey.cred, p])).values()];
  const who = names.length > 1 ? h("select", { class: "select", attrs: { id: "tab-me" } }, ...names.map((p, i) => h("option", { attrs: { value: String(i) } }, `${p.name} (as in ${p.groupName})`))) : null;
  const pick = () => names[who ? Number(who.value) || 0 : 0]!;
  const status = statusLine();
  const btn = button("Start with my passkey", "btn primary big", "key");
  if (problem) btn.disabled = true;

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
  let signed: { event: SignedEvent; state: State; at: number; by: MyPasskey } | null = null;
  let made = false;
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
        if (!signed || (!made && Date.now() - signed.at > RESIGN_MS)) {
          invite ??= await newEd25519Key();
          const ts = new Date().toISOString();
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
              // no connector link here: letting Claude log in it is its own step, after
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
          signed = { event: ev2, state, at: Date.now(), by: p };
          theirIn.disabled = true;
          if (who) who.disabled = true;
          setLabel(btn, "Try again");
        }
        if (!made) {
          step("Starting it…");
          try {
            await createTab(signed.event, ids.viewKey);
          } catch (err) {
            // a retry after a lost answer: the first try went through
            const lost = err instanceof ApiError && err.status === 409 && err.code === "duplicate" && (await alreadyThere(ids.group, ids.viewKey, signed.state.head.hash));
            if (!lost) {
              // a fresh start someone got to first (the other person, or this person elsewhere): nothing was made here,
              // and no balance is brought over
              if (fresh && err instanceof ApiError && err.code === "already_continued") {
                const said = continuedText(fresh.st, fresh.me, "", fresh.data.group, err.message);
                startMessage(root, said.title, said.text, said.link);
                return;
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
          saveGroup(ids.group, { view_key: ids.viewKey, name: signed.state.name, me: { member: "m1", cred: p.passkey.cred }, tab: tabMemo(signed.state, other) });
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
        await mountDashboard(root, { data: data!, tabWelcome: (host) => tabSteps(host, { other, by: p }), preloaded: true });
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

/** One event by this phone's passkey, on top of `data` (no dashboard yet): build from the latest state (null: nothing
 * to do any more), sign, check, post, keep. */
async function appendOwn(data: GroupData, cred: B64, actor: MemberId, make: (st: State) => EventBodyOf | null): Promise<boolean> {
  for (let tries = 0; tries < 2; tries++) {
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
      await postEvent(data.group, data.viewKey, signed);
    } catch (err) {
      if (err instanceof StaleError && tries === 0) {
        await data.pull();
        continue;
      }
      throw err;
    }
    data.adoptOwn(signed, next);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- the steps right after starting (or joining)

/**
 * Right after starting: "Send Dana the link" (Share, or Later: the tab works before Dana joins), then, when this
 * phone knows a live Claude link of the same passkey, "Let Claude log here too" (Not now is as plain). After joining:
 * only the second. Each step can be done later from Settings.
 */
export function tabSteps(host: TabHost, o: { other: string; by?: MyPasskey; joined?: boolean }): HTMLElement {
  const wrap = h("section", { class: "welcome tab-steps", attrs: { "aria-labelledby": "tab-steps-title" } });
  const seed = pending.get(host.data.group);
  const steps: HTMLElement[] = [];
  if (seed && !o.joined) steps.push(sendStep(host, o.other, seed));
  const me = host.me();
  const link = me ? linkOfPasskey(me.cred, host.data.group) : null;
  if (link) steps.push(claudeStep(host, link, o.other));
  if (!steps.length) {
    wrap.append(h("h2", { class: "welcome-title", attrs: { id: "tab-steps-title" } }, o.joined ? `You're in: you and ${o.other}` : `Started: you and ${o.other}`));
    return wrap;
  }
  wrap.append(h("h2", { class: "welcome-title", attrs: { id: "tab-steps-title" } }, o.joined ? `You're in: you and ${o.other}` : `Started: you and ${o.other}`), h("ol", "tab-step-list", ...steps));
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
function claudeStep(host: TabHost, link: LinkRecord, other: string): HTMLElement {
  const yes = button("Let Claude log here", "btn primary", "key");
  const no = button("Not now", "btn");
  const status = statusLine();
  const acts = h("div", "row gap tab-step-acts", yes, no);
  const li = stepItem("claude", "Let Claude log here too", CLAUDE_TOO, acts, status);
  no.addEventListener("click", () => {
    li.classList.add("skipped");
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
async function coverLink(host: TabHost, link: LinkRecord, step: (t: string) => void): Promise<void> {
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

  /** One quiet line under the title while the other person has not joined: never a nag, one tap to send the link. */
  underTitle(st: State): HTMLElement | null {
    if (st.closed) return null;
    const w = waitingFor(st, this.host.me()?.member ?? null);
    if (!w || !this.host.me()) return null;
    return h(
      "p",
      "tab-wait",
      `${w.name} hasn't joined yet · `,
      h("button", { class: "linkish", attrs: { type: "button" }, onclick: () => this.host.openSettings("tab-send") }, `Send ${w.name} the link`),
    );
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
    const link = linkOfPasskey(me.cred, this.host.data.group);
    if (!link && !this.claudeDone) return null;
    const now = new Date().toISOString();
    const here = link ? st.sessions.find((s) => s.key === link.key && s.member === me.member && s.revoked_seq === null && s.expires > now) : undefined;
    if (here && !this.claudeDone) return null; // already logging here: My links shows it
    const btn = button("Let Claude log here", "btn", "key");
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
