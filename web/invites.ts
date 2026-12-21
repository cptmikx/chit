// "Ana (Patagonia) added you to Rio Carnival · Join": groups whose first entry named this person's passkey (MEMBER_GROUPS, someone
// they share a group with started it), on their start page with no link. Asked of the server through a record this
// device proved theirs (the same proof as their tabs: web/mytabs.ts), so only the phones of that very passkey see it.
// Join opens the join page (one Face ID with that passkey); Decline takes it off every device of theirs.
import { declineInvite, getConfig, myInvites, type AddedInvite } from "./api.ts";
import { button, h, icon } from "./dom.ts";
import { justNow, namedJoinUrl } from "./links.ts";
import { proven } from "./mytabs.ts";
import { loadGroup } from "./store.ts";

type Shown = AddedInvite & { via: { group: string; viewKey: string; token: string; cred: string } };

let now: Shown[] = [];
let askedAt = 0;
let asking: Promise<boolean> | null = null;

/** Asked again (at most once a minute): whether the list changed. */
export function refreshInvites(force = false): Promise<boolean> {
  if (!force && justNow(askedAt, 60_000)) return Promise.resolve(false);
  return (asking ??= ask().finally(() => (asking = null)));
}

async function ask(): Promise<boolean> {
  askedAt = Date.now();
  // a server without the switches has no such route: nothing is asked (no 404 on every start page); one not reached
  // just now leaves the cards as they were
  const c = await getConfig();
  if (!c.member_groups || !c.tick_sync) {
    if (!c.reached || !now.length) return false;
    now = [];
    return true;
  }
  const got: Shown[] = [];
  for (const [cred, where] of proven()) {
    let list: Awaited<ReturnType<typeof myInvites>> = null;
    let via = where[0]!;
    for (const w of where) {
      list = await myInvites(w.group, w.viewKey, w.token);
      via = w;
      if (list) break;
    }
    // no answer for this person just now: their cards stay as they were, never gone for a lost connection
    if (!list) {
      for (const x of now) if (x.via.cred === cred && !loadGroup(x.group)?.me && !got.some((y) => y.group === x.group)) got.push(x);
      continue;
    }
    for (const inv of list) {
      // a group this phone is in already (joined here meanwhile): nothing to offer
      if (loadGroup(inv.group)?.me || got.some((x) => x.group === inv.group)) continue;
      got.push({ ...inv, via: { ...via, cred } });
    }
  }
  const changed = JSON.stringify(got.map((x) => x.group)) !== JSON.stringify(now.map((x) => x.group));
  now = got;
  return changed;
}

/** The cards, from what was last asked; null when there are none. `changed`: drawn again after a Decline. */
export function invitesSection(changed: () => void): HTMLElement | null {
  if (!now.length) return null;
  const card = (inv: Shown) => {
    const join = h("a", { class: "btn primary small", attrs: { href: namedJoinUrl(location.origin, inv.group, inv.member) } }, "Join");
    const later = button("Decline", "linkish small");
    later.setAttribute("aria-label", `Decline ${inv.name}: off your start page on all your devices`);
    const said = h("p", { class: "muted small", attrs: { role: "status" } });
    later.addEventListener("click", async () => {
      later.disabled = true;
      if (!(await declineInvite(inv.via.group, inv.via.viewKey, inv.via.token, inv.group))) {
        said.textContent = "Couldn't reach Chit. Try again in a moment.";
        later.disabled = false;
        return;
      }
      now = now.filter((x) => x.group !== inv.group);
      changed();
    });
    return h(
      "li",
      "card home-invite",
      icon("plus", "icon"),
      h("div", "hi-main", h("p", "hi-title", `${inv.by} (${inv.by_group}) added you to ${inv.name}`), h("p", "muted small", `As ${inv.as}. Until you join, you're invited, not in.`), said),
      h("div", "hi-acts", join, later),
    );
  };
  return h("section", { class: "sec home-invites", attrs: { "aria-label": "Added you" } }, h("ul", "invite-list", ...now.map(card)));
}
