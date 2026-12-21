// /join/<group>#<member>&added: the join for someone a friend added by their passkey (MEMBER_GROUPS: the friend started
// a group and named them, as someone they share a group with), opened from the person's start page. No view key and no
// seed: the server gives the invite through a record this device proved theirs (web/invites.ts), the join is signed by
// that very passkey (one Face ID) and sent the same way, and the group's view key comes back only once the join is in.
import type { PasskeyRef, SignedEvent, UnsignedEvent } from "../src/core/types.ts";
import { ApiError, StaleError, getConfig, joinInvite, maybeSaved, myInvites, type AddedInvite, type LinkedDevice } from "./api.ts";
import { brandBar, button, h, icon, replaceKids, runBusy, setLabel, stamp, statusLine } from "./dom.ts";
import { GroupData, describeError } from "./groupdata.ts";
import { addDays, dashboardUrl, laterIso } from "./links.ts";
import { within } from "./localcopy.ts";
import { newEd25519Key, passkeyErrorMessage, passkeyProblem, rememberLink, signWithPasskey } from "./passkey.ts";
import { mountDashboard } from "./dashboard.ts";
import { linksOfPasskey, myPasskeys, type MyLink } from "./tab.ts";
import { CLAUDE_GROUP } from "./group-start.ts";
import { joinedWithClaude } from "./join.ts";
import { leadWithReuse, welcomePanel } from "./welcome.ts";
import { proven } from "./mytabs.ts";
import { saveGroup } from "./store.ts";
import { messageView } from "./home.ts";

const SESSION_DAYS = 90;

type Via = { group: string; viewKey: string; token: string };

/** The invite for `group` as the server gives it to this device's person now, and the record it was asked through;
 * else whether any answer came at all (none: the connection, not the invite). */
async function findInvite(group: string, member: string): Promise<{ inv: AddedInvite; via: Via; cred: string } | { answered: boolean }> {
  let answered = false;
  for (const [cred, where] of proven()) {
    for (const w of where) {
      const list = await myInvites(w.group, w.viewKey, w.token);
      if (!list) continue;
      answered = true;
      const inv = list.find((x) => x.group === group && x.member === member);
      if (inv) return { inv, via: w, cred };
      break; // this person's answer came: not theirs
    }
  }
  return { answered };
}

/** A join of this person's that landed already (an answer lost, a page reloaded): the group's key, through any record
 * this device proved theirs. null: none landed. */
async function landed(group: string): Promise<{ cred: string; view_key: string } | null> {
  for (const [cred, where] of proven()) {
    for (const w of where) {
      try {
        const got = await joinInvite(w, group, null);
        return { cred, view_key: got.view_key };
      } catch {
        // not this person's, or no answer: the next
      }
    }
  }
  return null;
}

/** Joined: the key kept and the address the group's at once (a reload opens the group), then its page. */
async function opened(root: HTMLElement, r: { group: string; member: string }, o: { viewKey: string; name: string; cred: string; device?: LinkedDevice; welcome: (data: GroupData, dash: string) => HTMLElement | null | Promise<HTMLElement | null> }): Promise<void> {
  saveGroup(r.group, { view_key: o.viewKey, ...(o.name ? { name: o.name } : {}), me: { member: r.member, cred: o.cred }, ...(o.device && o.device.member === r.member ? { tick_link: { token: o.device.token, member: r.member, cred: o.cred } } : {}) });
  const dash = dashboardUrl(location.origin, r.group, o.viewKey);
  history.replaceState(null, "", dash.slice(location.origin.length));
  const data = new GroupData(r.group, o.viewKey);
  data.known = true;
  const ok = await data.loadAll().then(
    () => true,
    () => false,
  );
  const welcome = ok ? await o.welcome(data, dash) : null;
  await mountDashboard(root, { data, ...(welcome ? { welcome } : {}), preloaded: ok });
  window.scrollTo(0, 0);
}

export async function renderNamedJoin(root: HTMLElement, r: { group: string; member: string }): Promise<void> {
  replaceKids(root, h("p", "loading", h("span", "spinner", ""), "Loading the invite…"));
  const found = await findInvite(r.group, r.member);
  if (!("inv" in found)) {
    // joined already from this phone (the answer was lost): the group, not the invite
    const back = found.answered ? await landed(r.group) : null;
    if (back) {
      await opened(root, r, { viewKey: back.view_key, name: "", cred: back.cred, welcome: () => null });
      return;
    }
    if (!found.answered) messageView(root, "Can't reach Chit right now", "Check the connection and try again.", true);
    else messageView(root, "This invite isn't open on this phone", "Open Chit on the phone you use with your passkey. Or ask whoever added you for a join link.");
    return;
  }
  const pk: PasskeyRef | undefined = (await myPasskeys()).find((p) => p.passkey.cred === found.cred)?.passkey;
  if (!pk) {
    messageView(root, "This invite isn't open on this phone", "Open Chit on the phone you use with your passkey. Or ask whoever added you for a join link.");
    return;
  }
  const { inv } = found;
  const cred = pk.cred;
  // the person's own longest-running Claude link comes in with the join: ticked, and said before the tap
  const now = new Date().toISOString();
  const link: MyLink | undefined = (await within(linksOfPasskey(cred), 6_000, [])).find((l) => l.expires > now);
  const box = h("input", { attrs: { type: "checkbox", id: "join-claude" } });
  box.checked = true;
  const claudeRow = link ? h("label", { class: "check tab-claude-opt", attrs: { for: "join-claude" } }, box, h("span", null, h("b", null, "Claude can log here too"), h("small", null, CLAUDE_GROUP))) : null;
  const problem = passkeyProblem();
  const status = statusLine();
  const btn = button("Join with my passkey", "btn primary big", "key");
  if (problem) btn.disabled = true;
  let session: { seed: Uint8Array; pub: string } | null = null;
  // the join signed and sent, until its answer: a retry sends this very one
  let sent: { event: SignedEvent; via: Via; bring: MyLink | null } | null = null;

  btn.addEventListener("click", () => {
    box.disabled = true;
    void runBusy(
      btn,
      status,
      async (step) => {
        // a try whose answer was lost: the same signed join again (the server then gives the key if it landed)
        if (!sent) {
          // signed on top of the record as it is now: an entry may have landed since the page opened
          step("Getting the latest…");
          const fresh = await findInvite(r.group, r.member);
          if (!("inv" in fresh)) {
            const back = fresh.answered ? await landed(r.group) : null;
            if (back) return opened(root, r, { viewKey: back.view_key, name: inv.name, cred, welcome: () => null });
            throw new Error(fresh.answered ? "This invite isn't open any more. Ask whoever added you for a join link." : "Can't reach Chit right now. Check the connection and try again.");
          }
          const bring = link && box.checked ? link : null;
          if (!bring) session ??= await newEd25519Key();
          const ts = laterIso(new Date().toISOString(), fresh.inv.head.ts);
          const ev = {
            v: 1,
            group: r.group,
            seq: fresh.inv.head.seq + 1,
            prev: fresh.inv.head.hash,
            ts,
            actor: r.member,
            type: "join",
            // no invite_sig: the invite names this passkey, and its own signature is the proof
            body: { member: r.member, passkey: pk, session: bring ? { key: bring.key, label: bring.label, expires: bring.expires } : { key: session!.pub, label: "Claude connector", expires: addDays(ts, SESSION_DAYS) } },
          } as UnsignedEvent;
          step("Confirm with your passkey…");
          let signed: SignedEvent;
          try {
            signed = await signWithPasskey(ev, cred);
          } catch (err) {
            throw new Error(passkeyErrorMessage(err, "signing your join"));
          }
          sent = { event: signed, via: fresh.via, bring };
        }
        step("Joining…");
        let got: Awaited<ReturnType<typeof joinInvite>>;
        try {
          got = await joinInvite(sent.via, r.group, sent.event);
        } catch (err) {
          if (err instanceof StaleError) {
            // an entry landed first: signed again on top of it at the next tap
            sent = null;
            setLabel(btn, "Sign again");
          } else if (!maybeSaved(err)) sent = null;
          if (err instanceof ApiError && err.status === 404) throw new Error("This invite isn't open any more. Ask whoever added you for a join link.");
          throw err;
        }
        const bring = sent.bring;
        sent = null;
        await opened(root, r, {
          viewKey: got.view_key,
          name: inv.name,
          cred,
          ...(got.device ? { device: got.device } : {}),
          welcome: async (data, dash) => {
            if (bring) {
              if (data.state) rememberLink(bring.key, data.state, r.group, r.member);
              return joinedWithClaude(inv.name, false);
            }
            if (data.state) rememberLink(session!.pub, data.state, r.group, r.member);
            // as after any join: a phone that knows another of this person's groups leads with the link Claude has
            const seed = session!.seed;
            const w = welcomePanel({ name: inv.as, group: inv.name, seed, dashboard: dash, admin: false, reuse: await leadWithReuse(getConfig(), r.group) });
            session = null;
            return w;
          },
        });
      },
      (err) => describeError(err),
    ).finally(() => {
      box.disabled = false;
    });
  });

  const band = brandBar(undefined, h("p", "invite-from", `${inv.by} (${inv.by_group}) invited you to`), h("h1", "invite-name", inv.name));
  band.classList.add("invite-top");
  const steps = ["Tap once: one Face ID, with the passkey you already use in Chit.", "You see what everyone paid and owes.", link ? "Add expenses here, or tell Claude, if you leave it ticked below." : "Add expenses here, or by talking to your assistant."];
  replaceKids(
    root,
    band,
    h(
      "div",
      "slip-wrap",
      h(
        "section",
        { class: "card form slip", attrs: { "aria-label": `Join ${inv.name}` } },
        h("p", "join-as", "You join as ", h("b", null, inv.as), "."),
        h("ol", "join-steps", ...steps.map((s, i) => h("li", null, h("span", "num", String(i + 1)), h("span", null, s)))),
        problem ? h("div", "banner bad", icon("warn"), h("p", null, problem)) : null,
        claudeRow,
        btn,
        h("p", "hint join-quiet", "One Face ID, with the passkey you already use in Chit. Until you join, you're invited, not in."),
        status,
      ),
    ),
    h("div", "badge ok join-badge", stamp("signed", "calm"), h("div", null, h("p", "badge-main", "Only your passkey can accept this invite"), h("p", "badge-sub", `You join as ${inv.as}`))),
  );
}
