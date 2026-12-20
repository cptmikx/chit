// /new#name=Rio%20Carnival&with=Ben&with=Cy&link=…: start a group with people, from the assistant's chit_start_group
// (MEMBER_GROUPS). One passkey signature, with the passkey this phone already uses in a group here: the genesis makes
// the group (the person is its admin), invites everyone named (`invites`) and brings in the Claude link that asked. Then
// each person's join link, to send. Pure parts are in group-start-view.ts.
import type { B64, SignedEvent, State, UnsignedEvent } from "../src/core/types.ts";
import { applyEvent } from "../src/core/chain.ts";
import { b64, eventHash, nameKey, sha256, utf8 } from "../src/core/codec.ts";
import { ApiError, createOwnGroup, getConfig, getEvents, maybeSaved, type LinkedDevice } from "./api.ts";
import { brandBar, button, copyText, h, icon, nameText, replaceKids, runBusy, setLabel, statusLine } from "./dom.ts";
import { GroupData, describeError } from "./groupdata.ts";
import { dashboardUrl, joinUrl } from "./links.ts";
import { within } from "./localcopy.ts";
import { ED25519_MISSING, ed25519Supported, newEd25519Key, passkeyErrorMessage, passkeyProblem, randomB64, rememberLink, signWithPasskey } from "./passkey.ts";
import { forgetGroup, listAll, loadGroup, saveGroup } from "./store.ts";
import { avatar } from "./render.ts";
import { mountDashboard } from "./dashboard.ts";
import { messageView } from "./home.ts";
import { linksOfPasskey, myPasskeys, type MyLink, type MyPasskey } from "./tab.ts";
import { allText, andText, checkPeople, oneText, sharedPkh, startTag } from "./group-start-view.ts";

/** a signed genesis older than this is signed again (the server wants ts within 10 minutes) */
const RESIGN_MS = 8 * 60_000;
/** How long the page waits for the person's Claude links before it is drawn without the Claude line. */
const LINKS_MS = 6_000;
/** which group this phone made from which start link (startTag -> group id): opening it again offers that one */
const STARTED = "chit:started-groups";

/** The words under "Claude can log here too", before the tap that puts the link in. */
export const CLAUDE_GROUP = "Your Claude link reads and logs in this group. Anyone who uses that Claude account sees it too.";

function started(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(STARTED) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function rememberStarted(tag: string, group: string): void {
  try {
    localStorage.setItem(STARTED, JSON.stringify({ ...started(), [tag]: group }));
  } catch {
    // private mode: a second open of the link offers a second group, as a fresh page would
  }
}

function forgetStarted(tag: string): void {
  try {
    const all = started();
    delete all[tag];
    localStorage.setItem(STARTED, JSON.stringify(all));
  } catch {
    // nothing kept, nothing to forget
  }
}

/**
 * The people this passkey can add with no join link, by name (nameKey) with their passkeys (pkh): joined, not removed
 * members of the groups on this phone (not tabs) that `cred` is a joined, not removed member of. Two passkeys under one
 * name: a link, never a guess. The server decides the same over its records and checks it again (src/server/store.ts
 * sharedPeople, sharedNow).
 */
export async function sharedOnPhone(cred: B64): Promise<Shared> {
  const found = new Map<string, Set<B64>>();
  const where = new Map<B64, string>();
  await Promise.all(
    listAll()
      .filter((g) => g.store.me?.cred === cred && !g.store.tab)
      .map(async (g) => {
        const data = new GroupData(g.group, g.viewKey);
        data.known = true;
        try {
          await data.loadAll();
        } catch {
          return; // can't be read now: its people get a link
        }
        const st = data.state;
        if (!st || !data.ok || st.tab) return;
        const me = st.members.find((m) => m.id === g.store.me!.member && m.passkey?.cred === cred && m.joined_seq !== null && m.removed_seq === null);
        if (!me?.pkh) return;
        for (const m of st.members) {
          if (m.pkh === null || m.pkh === me.pkh || m.joined_seq === null || m.removed_seq !== null) continue;
          const key = nameKey(m.name);
          found.set(key, (found.get(key) ?? new Set<B64>()).add(m.pkh));
          if (!where.has(m.pkh)) where.set(m.pkh, st.name);
        }
      }),
  );
  return { names: found, where };
}

/** Who this passkey can add with no link (by name), and a group each shares with it (said beside the name). */
interface Shared {
  names: Map<string, Set<B64>>;
  where: Map<B64, string>;
}
const NONE: Shared = { names: new Map(), where: new Map() };

/** Whether the server has this group: true, false (it answered: no such group), null (no answer). */
async function exists(group: string, viewKey: string): Promise<boolean | null> {
  try {
    await getEvents(group, viewKey, 0);
    return true;
  } catch (err) {
    return err instanceof ApiError && (err.status === 404 || err.status === 403) ? false : null;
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

export async function renderStartGroup(root: HTMLElement, r: { name: string; with: string[]; link?: string; anew?: boolean }): Promise<void> {
  replaceKids(root, h("p", "loading", h("span", "spinner", ""), "Getting ready…"));
  const [cfg, ed] = await Promise.all([getConfig(), ed25519Supported()]);
  if (!cfg.reached) {
    messageView(root, "Can't reach Chit right now", "Nothing was made. Check the connection and try again.", true);
    return;
  }
  if (!cfg.member_groups) {
    messageView(root, "Not on this server yet", "Starting a group this way isn't switched on here yet.");
    return;
  }
  if (!ed) {
    messageView(root, "This browser can't check signatures", ED25519_MISSING);
    return;
  }

  // the same link opened again on this phone: the group it made, never a second one by accident
  const tag = startTag(r.name, r.with, r.link);
  const before = started()[tag];
  let kept = before ? loadGroup(before) : null;
  if (before && kept?.starting && !r.anew) {
    // sent from this phone, and the answer never came (a closed page, a lost connection): made or not, the server says
    const made = await exists(before, kept.view_key);
    if (made === null) {
      messageView(root, "Can't reach Chit right now", "Nothing new was made. Check the connection and try again.", true);
      return;
    }
    if (made) saveGroup(before, { view_key: kept.view_key, starting: undefined });
    else {
      forgetGroup(before);
      forgetStarted(tag);
      kept = null;
    }
  }
  if (before && kept && !r.anew) {
    const open = h("a", { class: "btn primary", attrs: { href: dashboardUrl(location.origin, before, kept.view_key) } }, `Open ${kept.name ?? r.name}`);
    const anew = h("button", { class: "linkish small", attrs: { type: "button" } }, "Start another one");
    anew.addEventListener("click", () => void renderStartGroup(root, { ...r, anew: true }));
    replaceKids(
      root,
      brandBar(),
      h(
        "div",
        "message gs-have",
        icon("info", "icon big"),
        h("h1", null, `You started ${kept.name ?? r.name} already`),
        h("p", "lede", "From this same link, on this phone. Lost a join link? Open the group: Members, the name, New join link."),
        open,
        anew,
      ),
    );
    return;
  }

  const usable = (await myPasskeys()).filter((p) => !p.tab);
  if (!usable.length) {
    messageView(root, "Start it on your own phone", "Starting a group takes the passkey you already use in a group here. Open this link on that phone.");
    return;
  }
  const problem = passkeyProblem();
  // the Claude links each person on this phone has; the link that asked says which of them this is about
  const names = [...new Map(usable.map((p) => [p.passkey.cred, p])).values()];
  const links = new Map<B64, MyLink[]>();
  // and, with TICK_SYNC (where an invite can wait on their start page), who each can add with no link
  const shared = new Map<B64, Shared>();
  const byPasskey = cfg.tick_sync;
  await Promise.all(
    names.map(async (p) => {
      const [l, sh] = await Promise.all([within(linksOfPasskey(p.passkey.cred), LINKS_MS, []), byPasskey ? within(sharedOnPhone(p.passkey.cred), LINKS_MS, NONE) : NONE]);
      links.set(p.passkey.cred, l);
      shared.set(p.passkey.cred, sh);
    }),
  );
  const asking = r.link ? names.findIndex((p) => links.get(p.passkey.cred)!.some((l) => l.key === r.link)) : -1;
  const who = names.length > 1 ? h("select", { class: "select", attrs: { id: "gs-me" } }, ...names.map((p, i) => h("option", { attrs: { value: String(i) } }, `${p.name} (as in ${p.groupName})`))) : null;
  if (who && asking >= 0) who.value = String(asking);
  const pick = () => names[who ? Number(who.value) || 0 : 0]!;

  const nameIn = h("input", { class: "input", attrs: { id: "gs-name", type: "text", maxlength: "80", placeholder: "Rio Carnival", autocomplete: "off", autocapitalize: "words" } });
  nameIn.value = r.name;
  const title = h("h1", "invite-name", r.name || "New group");
  nameIn.addEventListener("input", () => (title.textContent = nameIn.value.trim() || "New group"));

  // the people: one row each, as the assistant named them; any can be fixed, taken out or added
  const list = h("ul", { class: "gs-people", attrs: { "aria-label": "People to invite" } });
  const rows: HTMLInputElement[] = [];
  let made = 0;
  const addRow = (value: string, focus = false) => {
    const n = ++made;
    const input = h("input", { class: "input", attrs: { type: "text", maxlength: "80", placeholder: "Their name", autocomplete: "off", autocapitalize: "words", "aria-label": `Person ${n}` } });
    input.value = value;
    const out = h("button", { class: "btn small gs-out", attrs: { type: "button", "aria-label": `Take ${value || "this person"} out` } }, h("span", { attrs: { "aria-hidden": "true" } }, "×"));
    input.addEventListener("input", () => out.setAttribute("aria-label", `Take ${input.value.trim() || "this person"} out`));
    const li = h("li", "gs-row", input, out);
    out.addEventListener("click", () => {
      rows.splice(rows.indexOf(input), 1);
      li.remove();
      count();
      (rows[rows.length - 1] ?? addBtn).focus();
    });
    rows.push(input);
    list.append(li);
    count();
    if (focus) input.focus();
  };
  const countEl = h("span", "gs-count");
  const count = () => {
    const n = rows.filter((x) => x.value.trim()).length;
    countEl.textContent = n ? ` (${n})` : "";
  };
  list.addEventListener("input", count);
  // who is added with no link (someone this person is in a group with here), said before the tap
  const addedLine = h("p", { class: "muted small gs-added", attrs: { "aria-live": "polite" } });
  const showAdded = () => {
    const mine = shared.get(pick().passkey.cred) ?? NONE;
    // with a group they share, so "Ben" meant as a new friend is seen before the tap; renamed, they get a link
    const names = rows
      .map((x) => x.value.trim())
      .flatMap((n) => {
        const pkh = n ? sharedPkh(mine.names, n) : null;
        return pkh ? [`${n} (${mine.where.get(pkh) ?? "a group of yours"})`] : [];
      });
    addedLine.hidden = !names.length;
    addedLine.textContent = names.length
      ? `${andText(names)} ${names.length > 1 ? "are" : "is"} in a group with you here: added in Chit, no link needed. They join from their Chit start page. Someone else of that name? Change the name a little and they get a link.`
      : "";
  };
  list.addEventListener("input", showAdded);
  const addBtn = h("button", { class: "linkish gs-add", attrs: { type: "button" } }, icon("plus", "icon sm"), h("span", null, "Add someone"));
  addBtn.addEventListener("click", () => addRow("", true));
  for (const n of r.with) addRow(n);
  if (!r.with.length) addRow("");

  // Claude in it from the start, with the same passkey check: the link that asked (chit_start_group) and no other, or,
  // opened by hand, the person's longest-running one. Ticked, and said in plain words before the tap
  const box = h("input", { attrs: { type: "checkbox", id: "gs-claude" } });
  box.checked = true;
  const claudeRow = h("label", { class: "check tab-claude-opt", attrs: { for: "gs-claude" } }, box, h("span", null, h("b", null, "Claude can log here too"), h("small", null, CLAUDE_GROUP)));
  const linkFor = (p: MyPasskey): MyLink | null => {
    const mine = links.get(p.passkey.cred) ?? [];
    return (r.link ? mine.find((l) => l.key === r.link) : mine[0]) ?? null;
  };
  const noClaude = h("p", "muted small tab-claude-none", "The Claude link that sent you here couldn't be found on this device, so Claude won't see this group yet. You can add it later, under Group › My links.");
  const meLine = h("p", "join-as");
  const showMe = () => {
    claudeRow.hidden = !linkFor(pick());
    noClaude.hidden = !r.link || !claudeRow.hidden;
    replaceKids(meLine, "You are ", h("b", null, pick().name), ", its admin.");
  };
  who?.addEventListener("change", showMe);
  who?.addEventListener("change", showAdded);
  showMe();
  showAdded();

  const status = statusLine();
  const btn = button("Create with my passkey", "btn primary big", "key");
  if (problem) btn.disabled = true;

  // kept across retries: never a second group for one tap, never a second invite key for one person
  const ids = { group: randomB64(16), viewKey: randomB64(24) };
  const seeds = new Map<string, { seed: Uint8Array; pub: string }>();
  type Sent = { event: SignedEvent; state: State; at: number; by: MyPasskey; link: MyLink | null; people: string[] };
  let signed: Sent | null = null;
  const sent: Sent[] = [];
  let maybe = false;

  const lock = (on: boolean) => {
    for (const el of [nameIn, ...rows, box, addBtn, ...list.querySelectorAll("button")]) (el as HTMLInputElement).disabled = on;
    if (who) who.disabled = on;
  };

  btn.addEventListener("click", () => {
    void runBusy(
      btn,
      status,
      async (step) => {
        // another tab of this phone started it from the same link meanwhile: that one, not a second
        const other = started()[tag];
        if (other && other !== ids.group && !r.anew) {
          await renderStartGroup(root, r);
          return;
        }
        const p = signed?.by ?? pick();
        if (!signed || Date.now() - signed.at > RESIGN_MS) {
          const groupName = nameText(nameIn.value, "The group's name");
          nameIn.value = groupName;
          const checked = checkPeople(rows.map((x) => x.value), p.name);
          if ("error" in checked) {
            rows[checked.row]?.focus();
            throw new Error(checked.error);
          }
          const people = checked.names;
          const ts = new Date().toISOString();
          const offered = linkFor(p);
          const link = offered && box.checked && offered.expires > ts ? offered : null;
          const invites: Array<{ name: string; invite_key: string; pkh?: string }> = [];
          const mine = (shared.get(p.passkey.cred) ?? NONE).names;
          for (const n of people) {
            const k = seeds.get(nameKey(n)) ?? (await newEd25519Key());
            seeds.set(nameKey(n), k);
            // someone this person is in a group with: their passkey is named, so they join from their start page
            const pkh = sharedPkh(mine, n);
            invites.push({ name: n, invite_key: k.pub, ...(pkh ? { pkh } : {}) });
          }
          const ev = {
            v: 1,
            group: ids.group,
            seq: 1,
            prev: "",
            ts,
            actor: "m1",
            type: "genesis",
            body: {
              name: groupName,
              origin: location.origin,
              rp_id: location.hostname,
              admin_name: p.name,
              passkey: p.passkey,
              view_hash: b64(await sha256(utf8(ids.viewKey))),
              // the Claude link the person already uses, when they left it ticked (the server checks this same passkey
              // granted it, and that it runs no longer here); never a new one
              ...(link ? { session: { key: link.key, label: link.label, expires: link.expires } } : {}),
              // everyone named, invited by this same signature: m2, m3, ... in this order
              ...(invites.length ? { invites } : {}),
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
            throw new Error(`This group can't be made: ${describeError(err)}`);
          }
          signed = { event: ev2, state, at: Date.now(), by: p, link, people };
          lock(true);
          setLabel(btn, "Try again");
        }

        step("Creating the group…");
        let device: LinkedDevice | null = null;
        // noted before it goes: the key to it is only here, and the answer may never come (a closed page)
        const mine = { view_key: ids.viewKey, name: signed.state.name, me: { member: "m1", cred: p.passkey.cred } };
        saveGroup(ids.group, { ...mine, starting: Date.now() });
        rememberStarted(tag, ids.group); // opened again after a lost answer: this one is asked about, not made twice
        if (!sent.includes(signed)) sent.push(signed);
        try {
          device = await createOwnGroup(signed.event, ids.viewKey);
        } catch (err) {
          // a retry after a lost answer: the first try went through with this exact first entry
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
            if (maybe) throw err; // it may be there: "Try again" sends the same first entry, and finds it if so
            // refused, and no try before may have gone through: there is no such group; the form is the person's again
            forgetGroup(ids.group);
            forgetStarted(tag);
            const was = signed;
            signed = null;
            sent.length = 0;
            lock(false);
            setLabel(btn, "Create with my passkey");
            // someone named by their passkey isn't in a group with this person any more (they left it meanwhile): said
            // first, so it is never taken for a dead Claude link
            if (err instanceof ApiError && err.code === "not_authorised" && /without a link/.test(err.message)) {
              shared.set(p.passkey.cred, NONE);
              showAdded();
              throw new Error(`${err.message.replace(/ Send them a join link instead\.$/, "")} Nothing was made. Tap again: everyone gets a join link.`);
            }
            // the Claude link was revoked or ran out since this page read it (not the phone's clock): start without it
            const clock = err instanceof ApiError && /device clock/.test(err.message);
            if (was.link && err instanceof ApiError && err.status === 400 && !clock && ["not_authorised", "bad_time", "duplicate"].includes(err.code ?? "")) {
              links.set(p.passkey.cred, (links.get(p.passkey.cred) ?? []).filter((l) => l.key !== was.link!.key));
              showMe();
              throw new Error(`That Claude link no longer works, so nothing was made. Tap again to start ${linkFor(p) ? "with your other one" : "without Claude"}.`);
            }
            if (err instanceof ApiError && err.code === "not_eligible") {
              throw new Error(`Only someone who is in a group here can start one this way, with that group's passkey.${who ? " Pick another name above, or open" : " Open"} this link on the phone you use for it.`);
            }
            if (err instanceof ApiError && err.status === 401) throw new Error("This server doesn't let people start groups this way.");
            throw err;
          }
        }

        const data = new GroupData(ids.group, ids.viewKey);
        saveGroup(ids.group, { ...mine, starting: undefined, ...(device ? { tick_link: { token: device.token, member: "m1", cred: p.passkey.cred } } : {}) });
        if (signed.link) rememberLink(signed.link.key, signed.state, ids.group, "m1");
        data.adoptAll([signed.event], signed.state, [signed.state.head.hash]);
        const url = dashboardUrl(location.origin, ids.group, ids.viewKey);
        history.replaceState(null, "", url.slice(location.origin.length));
        const people = signed.people.map((n, i) => ({ name: n, member: `m${i + 2}`, seed: seeds.get(nameKey(n))!.seed, added: signed!.state.invites[i]?.pkh !== undefined }));
        const panel = joinLinks({ state: signed.state, group: ids.group, viewKey: ids.viewKey, people, claude: signed.link ? (signed.link.key === r.link ? "asked" : "in") : null });
        await mountDashboard(root, { data, welcome: panel, preloaded: true });
        window.scrollTo(0, 0);
      },
      (err) => describeError(err),
    );
  });

  const band = brandBar(undefined, h("p", "invite-from", "New group"), title);
  band.classList.add("invite-top");
  replaceKids(
    root,
    band,
    h(
      "div",
      "slip-wrap",
      h(
        "section",
        { class: "card form slip gs-start", attrs: { "aria-label": "Start a group" } },
        h("p", "slip-lede", "One Face ID makes the group and invites everyone below. Then you send each person their own link."),
        problem ? h("div", "banner bad", icon("warn"), h("p", null, problem)) : null,
        h("label", { class: "field", attrs: { for: "gs-name" } }, h("span", null, "Group name"), nameIn),
        who ? h("label", { class: "field", attrs: { for: "gs-me" } }, h("span", null, "You are"), h("span", "sel", who)) : meLine,
        h("fieldset", "fs gs-who", h("legend", null, "People", countEl), list, addBtn, addedLine),
        claudeRow,
        noClaude,
        btn,
        h("p", "hint", "One Face ID, with the passkey you already have."),
        status,
      ),
    ),
  );
  if (!r.name) nameIn.focus();
}

// ---------------------------------------------------------------- the join links, right after

/**
 * The share sheet (when `sheet` and the phone has one), else the clipboard: "shared", "copied", or null when the person
 * closed the sheet or nothing could be copied.
 */
async function send(title: string, text: string, sheet: boolean): Promise<"shared" | "copied" | null> {
  if (sheet && typeof navigator.share === "function") {
    try {
      await navigator.share({ title, text });
      return "shared";
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return null; // the person closed the sheet
    }
  }
  return (await copyText(text)) ? "copied" : null;
}

/**
 * Each person's join link, once, at the top of the new group's page: Share or Copy per person, and Send all (one
 * message with every name and link) when the phone can share; Copy all otherwise. The seeds are never stored: gone
 * on reload, when Members gives a new link (one Face ID) instead.
 */
export function joinLinks(o: { state: State; group: string; viewKey: string; people: Array<{ name: string; member: string; seed: Uint8Array; added?: boolean }>; claude: "asked" | "in" | null }): HTMLElement {
  const wrap = h("section", { class: "welcome gs-links", attrs: { "aria-labelledby": "gs-links-title" } });
  // added by their passkey: nothing to send (their start page has it); the link is still there, under Members
  const added = o.people.filter((p) => p.added).map((p) => ({ ...p, url: joinUrl(location.origin, o.group, o.viewKey, p.member, b64(p.seed)) }));
  const people = o.people.filter((p) => !p.added).map((p) => ({ ...p, url: joinUrl(location.origin, o.group, o.viewKey, p.member, b64(p.seed)) }));
  const groupName = o.state.name;
  let sentAny = false;
  wrap.append(h("h2", { class: "welcome-title", attrs: { id: "gs-links-title" } }, `${groupName} is ready`));
  if (o.claude) {
    wrap.append(h("p", "tab-claude-in", icon("check", "icon sm"), h("span", null, o.claude === "asked" ? "Claude can log here now. Go back to it and say “done”." : "Claude can log here now.")));
  }
  if (added.length) {
    const list = h("ul", { class: "gs-links-list gs-added-list", attrs: { "aria-label": "Added, no link needed" } });
    for (const p of added) {
      const av = avatar(o.state, p.member);
      av.classList.add("invited");
      const state = h("p", "gs-state", "Added: joins from their Chit start page");
      // their start page shows it only on a phone that proved their passkey: a link still works for them, any phone
      const anyway = h("button", { class: "linkish small gs-anyway", attrs: { type: "button", "aria-label": `Send ${p.name} a link instead` } }, "Send a link instead");
      anyway.addEventListener("click", async () => {
        const how = await send("Chit", `${oneText(groupName, p.name)}: ${p.url}`, true);
        if (!how) return;
        sentAny = true;
        state.textContent = how === "shared" ? "Added, and a link shared" : "Added, and a link copied";
      });
      list.append(h("li", "card gs-person", av, h("div", "gs-main", h("p", "gs-name", p.name), state, anyway)));
    }
    wrap.append(h("p", "lede", `${andText(added.map((p) => p.name))} ${added.length > 1 ? "are" : "is"} in a group with you already: no link needed. Until they join, they are invited, not in.`), list);
  }
  if (!people.length) {
    if (!added.length) wrap.append(h("p", "lede", "Invite people under Group › Members. Only your passkey can invite."));
    return wrap;
  }
  wrap.append(h("p", "lede", added.length ? "Send everyone else their own link. Each works once." : "Send each person their own link. Each works once."));

  // everyone at once: the share sheet when the phone has one, else the clipboard
  const canShare = typeof navigator.share === "function";
  const all = allText(groupName, people);
  const allDone = h("p", { class: "gs-all-done", attrs: { role: "status" } });
  const allBtn = button(canShare ? "Send all" : "Copy all", "btn primary big gs-all", canShare ? "share" : "copy");
  allBtn.addEventListener("click", async () => {
    const how = await send(groupName, all, canShare);
    if (!how) return;
    sentAny = true;
    allDone.textContent = how === "shared" ? "Shared. Each joins with their own link." : "Copied: paste it into your chat.";
  });
  wrap.append(
    h(
      "div",
      "gs-all-box",
      allBtn,
      h("p", "hint", "Only to a chat with just these people: whoever opens a link joins as that person."),
      allDone,
    ),
  );

  const list = h("ul", { class: "gs-links-list", attrs: { "aria-label": "Join links" } });
  for (const p of people) {
    const state = h("p", "gs-state", "Not joined yet");
    const share = button("Share", "btn small", "share");
    share.setAttribute("aria-label", `Share ${p.name}'s link`);
    const copy = button("Copy", "btn small", "copy");
    copy.setAttribute("aria-label", `Copy ${p.name}'s link`);
    // marked only once it was shared or copied: a closed share sheet or a failed copy leaves the row as it was
    const mark = (how: "shared" | "copied" | null, b: HTMLButtonElement, label: string) => {
      if (!how) {
        setLabel(b, label === "Copy" ? "Copy failed" : label);
        return;
      }
      sentAny = true;
      state.textContent = how === "shared" ? "Shared" : "Link copied";
      li.classList.add("sent");
      if (how === "copied") setLabel(b, "Copied");
      window.setTimeout(() => setLabel(b, label), 2500);
    };
    share.addEventListener("click", async () => mark(await send("Chit", `${oneText(groupName, p.name)}: ${p.url}`, true), share, "Share"));
    copy.addEventListener("click", async () => mark(await send("Chit", p.url, false), copy, "Copy"));
    const av = avatar(o.state, p.member);
    av.classList.add("invited");
    const li = h("li", "card gs-person", av, h("div", "gs-main", h("p", "gs-name", p.name), state), h("div", "gs-acts", share, copy));
    list.append(li);
  }
  wrap.append(list);

  const hide = h("button", { class: "linkish small welcome-hide", attrs: { type: "button" } }, "Done: hide the links");
  hide.addEventListener("click", () => {
    if (!sentAny && !window.confirm("Hide the links? They aren't shown again. You can make a new one for anyone under Group › Members.")) return;
    wrap.remove();
  });
  wrap.append(h("p", "hint gs-lost", "Lost one? Group › Members › the name › New join link."), hide);
  return wrap;
}
