// /join/<group>#<view key>.<member>.<invite seed>: the invite (group, who invited, what happens) -> Join -> passkey ->
// sign join (with a session grant) -> the dashboard, its welcome on top (add a first expense; the connector link).
import type { PasskeyRef, SignedEvent, State, UnsignedEvent } from "../src/core/types.ts";
import { applyEvent } from "../src/core/chain.ts";
import { b64, unb64 } from "../src/core/codec.ts";
import { ed25519PublicKey, ed25519Sign, joinMessage, pkhOf } from "../src/core/crypto.ts";
import { StaleError, getConfig, postEvent } from "./api.ts";
import { brandBar, button, h, icon, replaceKids, runBusy, setLabel, stamp, statusLine } from "./dom.ts";
import { GroupData, describeError } from "./groupdata.ts";
import { addDays, dashboardUrl, justNow, laterIso } from "./links.ts";
import { createPasskey, ED25519_MISSING, ed25519Supported, newEd25519Key, passkeyErrorMessage, passkeyProblem, rememberLink, signWithPasskey } from "./passkey.ts";
import { mountDashboard } from "./dashboard.ts";
import { linksOfPasskey, myPasskeys, tabInviteText, tabSteps, type MyLink, type MyPasskey } from "./tab.ts";
import { within } from "./localcopy.ts";
import { CLAUDE_GROUP } from "./group-start.ts";
import { welcomePanel } from "./welcome.ts";
import { tabMemo } from "./tab-view.ts";
import { dropOthersTicks, loadGroup, saveGroup, settleJoin } from "./store.ts";
import { messageView } from "./home.ts";

const SESSION_DAYS = 90;

export async function renderJoin(root: HTMLElement, r: { group: string; viewKey: string; member: string; inviteSeed?: string; link?: string }): Promise<void> {
  replaceKids(root, h("p", "loading", h("span", "spinner", ""), "Loading the invite…"));

  if (!(await ed25519Supported())) {
    messageView(root, "This browser can't check the group", ED25519_MISSING);
    return;
  }

  // no seed: an invite that names this person's passkey (MEMBER_GROUPS: added by someone they share a group with),
  // opened from their start page; only that passkey can sign the join
  let seed: Uint8Array | null = null;
  try {
    if (r.inviteSeed !== undefined) {
      seed = unb64(r.inviteSeed);
      if (seed.length !== 32) throw new Error("bad length");
    }
  } catch {
    messageView(root, "This join link is damaged", "Ask for the link again and open all of it.");
    return;
  }

  const data = new GroupData(r.group, r.viewKey);
  try {
    await data.loadAll();
  } catch (err) {
    messageView(root, "Couldn't open the invite", describeError(err), true);
    return;
  }
  const st0 = data.state;
  if (!st0 || data.failure) {
    messageView(root, "This group's record doesn't check out", data.failure ?? "The record is empty.");
    return;
  }

  const member = st0.members.find((m) => m.id === r.member);
  const dash = dashboardUrl(location.origin, r.group, r.viewKey);
  const stored = loadGroup(r.group)?.me;
  if (!member) {
    messageView(root, "This invite isn't in the group's record", "Ask the person who invited you for a new link.");
    return;
  }
  if (member.joined_seq !== null) {
    const here = settleJoin(r.group, member);
    if (here) {
      dropOthersTicks(r.group, member.id);
      const starter = st0.members.find((m) => m.id !== member.id)?.name ?? "";
      if (st0.tab) saveGroup(r.group, { view_key: r.viewKey, tab: tabMemo(st0, starter) });
    }
    if (here || stored?.member === member.id) {
      history.replaceState(null, "", dash.slice(location.origin.length));
      await mountDashboard(root, { data, preloaded: true });
      return;
    }
    const starter = st0.members.find((m) => m.id === "m1")?.name ?? "them";
    messageView(root, `${member.name} has already joined`, `This invite was used. If that wasn't you, tell ${st0.tab ? starter : `the admin of ${st0.name}`}.`, false, dash);
    return;
  }
  if (member.removed_seq !== null) {
    messageView(root, "This invite was cancelled", "Ask the person who invited you for a new link.");
    return;
  }
  const invite = st0.invites.find((i) => i.member === member.id && i.used_seq === null);
  const admin = st0.members.find((m) => m.id === "m1")?.name ?? "them";
  // added by passkey: that passkey, from this phone's records (one Face ID); none here: the plain way to go on
  let named: MyPasskey | null = null;
  if (!seed) {
    if (!invite?.pkh) {
      messageView(root, "This invite needs its join link", `Ask ${admin} for your join link to ${st0.name}.`);
      return;
    }
    for (const p of await myPasskeys()) {
      if ((await pkhOf(p.passkey.spki)) === invite.pkh) {
        named = p;
        break;
      }
    }
    if (!named) {
      messageView(root, "Open this on your own phone", `${admin} added you by the passkey you use in Chit, and Chit can't find it on this phone. Open Chit on the phone you use it on, or ask ${admin} for a join link.`);
      return;
    }
  }
  const pub = seed ? b64(await ed25519PublicKey(seed)) : "";
  if (!invite || (seed && invite.invite_key !== pub)) {
    // the admin made a new join link for this person (the lost-link case): this one stopped working then
    const replaced = st0.invites.some((i) => i.member === member.id && i.invite_key === pub && i.used_seq !== null);
    messageView(
      root,
      replaced ? "This join link was replaced by a newer one" : "This join link doesn't match the invite",
      replaced ? `Ask ${st0.tab ? (st0.members.find((m) => m.id === "m1")?.name ?? "them") : `the admin of ${st0.name}`} for the latest link for ${member.name}.` : "It may be an older link. Ask for the latest one.",
    );
    return;
  }

  const problem = passkeyProblem();
  const status = statusLine();
  // a tab (two people, no group): the passkey this phone already uses elsewhere, when it has one (one Face ID; a new
  // one, named "Dana · Chit", otherwise); no new Claude link (letting Claude log here is its own step, after)
  const isTab = st0.tab === true;
  // "join through Claude" (chit_join, MEMBER_GROUPS): the Claude link that asked comes in with this join, by the same
  // passkey, only if this phone holds that link as this person's own; never another one. A tab lets Claude in after
  // joining, in its own step, as before; and with the switch off the link is a plain invite
  const asked = r.link && !isTab && (await getConfig()).member_groups ? r.link : undefined;
  const mine = named ? [named] : isTab || asked ? await myPasskeys() : [];
  let claude: { by: MyPasskey; link: MyLink } | null = null;
  if (named && !asked) {
    // added by passkey: the person's own longest-running Claude link comes in with the join (ticked, said first)
    const l = (await within(linksOfPasskey(named.passkey.cred), 6_000, []))[0];
    if (l && l.expires > new Date().toISOString()) claude = { by: named, link: l };
  } else if (asked) {
    const now = new Date().toISOString();
    for (const p of mine) {
      const l = (await within(linksOfPasskey(p.passkey.cred), 6_000, [])).find((x) => x.key === asked && x.expires > now);
      if (l) {
        claude = { by: p, link: l };
        break;
      }
    }
  }
  const reuse: MyPasskey | undefined = named ?? claude?.by ?? (isTab ? mine[0] : undefined);
  const label = reuse ? "Join with my passkey" : "Join";
  const btn = button(label, "btn primary big", "key");
  if (problem) btn.disabled = true;
  // added by passkey: only that passkey can join this way (a new one needs the join link)
  const fresh = reuse && !named ? button("Use a new passkey instead", "linkish small") : null;
  const box = h("input", { attrs: { type: "checkbox", id: "join-claude" } });
  box.checked = true;
  const claudeRow = claude ? h("label", { class: "check tab-claude-opt", attrs: { for: "join-claude" } }, box, h("span", null, h("b", null, "Claude can log here too"), h("small", null, isTab ? CLAUDE_GROUP.replace("group", "tab") : CLAUDE_GROUP))) : null;
  // asked from Claude, and this phone can't bring that link: the usual join, and why, in plain words
  const whyNot = asked && !claude
    ? h("p", "muted small tab-claude-none", mine.length ? "This phone can't confirm that the Claude link that sent you here is yours, so you join the usual way. At the end you get a new Claude link to paste into Claude." : "There's no Chit passkey of yours on this phone, so you join the usual way. At the end you get a new Claude link to paste into Claude.")
    : null;
  const quiet = h("p", "hint join-quiet", reuse ? "One Face ID, with the passkey you already use in Chit." : "No account, no email. Your phone asks twice (Face ID or screen lock): once to make the passkey, once to sign.");

  // kept across retries: never a second passkey for one join
  let pk: PasskeyRef | null = reuse?.passkey ?? null;
  fresh?.addEventListener("click", () => {
    pk = null;
    inviteSig = null;
    fresh.remove();
    // a new passkey can't bring the Claude link (only the passkey that made it can): the usual join
    if (claudeRow) claudeRow.hidden = true;
    claude = null;
    quiet.textContent = "Your phone asks twice: once to make the passkey, once to sign. At the end you get a new Claude link to paste.";
    setLabel(btn, "Join with a new passkey");
  });
  let inviteSig: string | null = null;
  let session: { seed: Uint8Array; pub: string } | null = null;

  btn.addEventListener("click", () => {
    // what is chosen stays as it is while the join is signed and sent
    box.disabled = true;
    if (fresh) fresh.disabled = true;
    void runBusy(
      btn,
      status,
      async (step) => {
        if (!pk) {
          step("Making your passkey…");
          try {
            pk = await createPasskey(member.name, isTab ? "Chit" : st0.name);
          } catch (err) {
            throw new Error(passkeyErrorMessage(err, "making your passkey"));
          }
          setLabel(btn, "Sign your join with your passkey");
        }
        if (!inviteSig && seed) {
          const pkh = await pkhOf(pk.spki);
          inviteSig = b64(await ed25519Sign(seed, joinMessage(r.group, member.id, pkh)));
        }
        // the person's own Claude link, ticked: it comes in with this join (its expiry as it is: never longer here)
        const bring = claude && box.checked && pk.cred === claude.by.passkey.cred ? claude.link : null;
        if (!bring) session ??= await newEd25519Key();

        if (data.unsure.length || !justNow(data.lastPull, 10_000)) {
          step("Getting the latest entries…");
          await data.pull();
          if (data.pullError) throw new Error(data.pullError);
        }
        if (!data.ok) throw new Error(data.failure ?? data.fork ?? "The group's record doesn't check out.");
        const st: State = data.state!;
        // a try whose answer was lost went through: this person is in, with that passkey, and nothing is signed again
        const was = data.landed()?.event;
        const cred = was?.type === "join" ? was.body.passkey.cred : pk.cred;
        let tickLink: { tick_link?: { token: string; member: string; cred: string } } = {};
        if (!was) {
          const ts = laterIso(new Date().toISOString(), st.head.ts);
          const ev = {
            v: 1,
            group: r.group,
            seq: st.head.seq + 1,
            prev: st.head.hash,
            ts,
            actor: member.id,
            type: "join",
            body: {
              member: member.id,
              passkey: pk,
              // none when the invite names this very passkey: its own signature is the proof
              ...(inviteSig ? { invite_sig: inviteSig } : {}),
              ...(bring
                ? { session: { key: bring.key, label: bring.label, expires: bring.expires } }
                : isTab
                  ? {}
                  : { session: { key: session!.pub, label: "Claude connector", expires: addDays(ts, SESSION_DAYS) } }),
            },
          } as UnsignedEvent;

          step("Confirm with your passkey…");
          let signed: SignedEvent;
          try {
            signed = await signWithPasskey(ev, pk.cred);
          } catch (err) {
            // the passkey of another record may not be on this phone: offer a new one
            if (reuse && pk.cred === reuse.passkey.cred && fresh?.isConnected) fresh.hidden = false;
            throw new Error(passkeyErrorMessage(err, "signing your join"));
          }
          step("Checking it on this phone…");
          let next: State;
          try {
            next = await applyEvent(st, signed);
          } catch (err) {
            throw new Error(`This join can't be recorded: ${describeError(err)}`);
          }
          step("Joining…");
          // noted before it goes: if the answer never comes and this page is closed, the link opens as joined all the same
          saveGroup(r.group, { view_key: r.viewKey, name: st.name, joining: { member: member.id, cred } });
          try {
            const device = (await data.send(signed, st, next, () => postEvent(r.group, r.viewKey, signed, { link: true })))?.device;
            // the passkey that just joined proves this device: its ticks go with the person's other devices from the start
            if (device && device.member === member.id) tickLink = { tick_link: { token: device.token, member: member.id, cred } };
          } catch (err) {
            if (err instanceof StaleError) setLabel(btn, "Sign again");
            throw err;
          }
        }
        // someone else was signed in here before: their ticks are theirs
        dropOthersTicks(r.group, member.id);
        if (isTab) {
          const starter = st.members.find((m) => m.id !== member.id)?.name ?? "";
          saveGroup(r.group, { view_key: r.viewKey, name: st.name, me: { member: member.id, cred }, joining: undefined, ...tickLink, tab: tabMemo(st, starter) });
          history.replaceState(null, "", dash.slice(location.origin.length));
          session = null;
          await mountDashboard(root, { data, tabWelcome: (host) => tabSteps(host, { other: starter, joined: true }), preloaded: true });
          window.scrollTo(0, 0);
          return;
        }
        saveGroup(r.group, { view_key: r.viewKey, name: st.name, me: { member: member.id, cred }, joining: undefined, ...tickLink });
        history.replaceState(null, "", dash.slice(location.origin.length));
        // the Claude link that asked came in with the join (or with a try whose answer was lost): nothing to paste
        const came = (was?.type === "join" ? (was.body.session?.key ?? null) : bring?.key ?? null);
        if (came && (came === r.link || (named && came === bring?.key))) {
          rememberLink(came, data.state!, r.group, member.id);
          session = null;
          await mountDashboard(root, { data, welcome: joinedWithClaude(st.name, came === r.link), preloaded: true });
          window.scrollTo(0, 0);
          return;
        }
        session ??= await newEd25519Key();
        // which link this phone made here (nothing secret), for the revoke question in other groups
        rememberLink(session.pub, data.state!, r.group, member.id);
        const welcome = welcomePanel({ name: member.name, group: st.name, seed: session.seed, dashboard: dash, admin: false });
        session = null;
        await mountDashboard(root, { data, welcome, preloaded: true });
        window.scrollTo(0, 0);
      },
      (err) => describeError(err),
    ).finally(() => {
      box.disabled = false;
      if (fresh) fresh.disabled = false;
    });
  });

  if (isTab) {
    // what Dana sees: who started it, what is in it so far from her side, one button
    const t = tabInviteText(st0, member.id);
    if (fresh) fresh.hidden = true;
    const band = brandBar(undefined, h("p", "invite-from", t.from), h("h1", "invite-name", t.title));
    band.classList.add("invite-top");
    replaceKids(
      root,
      band,
      h(
        "div",
        "slip-wrap",
        h(
          "section",
          { class: "card form slip", attrs: { "aria-label": t.title } },
          h("p", "join-as", "You join as ", h("b", null, member.name), "."),
          t.sofar ? h("p", "tab-sofar", t.sofar) : h("p", "muted", "Nothing in it yet."),
          h("p", "muted", "Just the two of you: nobody else can join."),
          problem ? h("div", "banner bad", icon("warn"), h("p", null, problem)) : null,
          claudeRow,
          whyNot,
          btn,
          quiet,
          fresh,
          status,
        ),
      ),
      h(
        "div",
        "badge ok join-badge",
        stamp("signed", "calm"),
        h("div", null, h("p", "badge-main", "Invite checked on this phone"), h("p", "badge-sub", `Signed by ${st0.members.find((m) => m.id === "m1")?.name ?? "them"}`)),
      ),
    );
    return;
  }
  // "Already in" lists only people who joined; invited-not-joined people are not in yet
  const others = st0.members.filter((m) => m.id !== member.id && m.removed_seq === null && m.joined_seq !== null);
  // who invited: the invite's signer, from the record (always there; "the admin" only if the record is odd)
  const inviterId = data.events[invite.seq - 1]?.actor;
  const inviter = st0.members.find((m) => m.id === inviterId)?.name;
  // the invite on the cobalt band, then the chit itself: who you join as, what happens, one button
  const band = brandBar(
    undefined,
    h("p", "invite-from", inviter ? `${inviter} invited you to` : "You're invited to"),
    h("h1", "invite-name", st0.name),
  );
  band.classList.add("invite-top");
  const steps: string[] = [
    reuse ? "Tap once: one Face ID, with the passkey you already use in Chit." : "Tap once to make a passkey on this phone.",
    "You see what everyone paid and owes.",
    claude ? "Add expenses here, or tell Claude: it can log here at once." : "Add expenses here, or by talking to your assistant.",
  ];
  replaceKids(
    root,
    band,
    h(
      "div",
      "slip-wrap",
      h(
        "section",
        { class: "card form slip", attrs: { "aria-label": `Join ${st0.name}` } },
        h("p", "join-as", "You join as ", h("b", null, member.name), "."),
        others.length ? h("p", "muted", `Already in: ${others.map((m) => m.name).join(", ")}`) : null,
        h("ol", "join-steps", ...steps.map((s, i) => h("li", null, h("span", "num", String(i + 1)), h("span", null, s)))),
        problem ? h("div", "banner bad", icon("warn"), h("p", null, problem)) : null,
        claudeRow,
        whyNot,
        btn,
        quiet,
        fresh,
        status,
      ),
    ),
    h(
      "div",
      "badge ok join-badge",
      stamp("signed", "calm"),
      h("div", null, h("p", "badge-main", "Invite checked on this phone"), h("p", "badge-sub", `Signed by ${inviter ?? "the admin"}`)),
    ),
  );
}

/** After a join that brought the person's own Claude link (chit_join, or added by passkey): nothing to paste. `asked`:
 * Claude sent them here, so back to it. */
function joinedWithClaude(group: string, asked: boolean): HTMLElement {
  return h(
    "section",
    { class: "welcome gs-links", attrs: { "aria-labelledby": "joined-title" } },
    h("h2", { class: "welcome-title", attrs: { id: "joined-title" } }, `You're in ${group}`),
    h("p", "tab-claude-in", icon("check", "icon sm"), h("span", null, asked ? "Claude can log here now. Go back to it and say “done”." : "Claude can log here now, with the link you already use.")),
  );
}
