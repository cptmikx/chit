// The person's own tabs, the same on each of their devices. A browser keeps only the records opened in it, so a tab
// started in one (the page an assistant's link opens, a Home Screen app's own storage) was missing in the others. A
// device the person proved theirs with their passkey (a token, src/server/ticks.ts) asks the server for every tab that
// passkey is in (GET /my-tabs) and keeps their links, like any link opened here. No token: one Face ID gets one.
import { ApiError, UnlinkedError, myTabs, tickChallenge, tickLink, type MyTab } from "./api.ts";
import { passkeyErrorMessage, passkeyProblem, provePasskey } from "./passkey.ts";
import type { GroupData } from "./groupdata.ts";
import { justNow } from "./links.ts";
import { forgetGroup, listAll, loadGroup, saveGroup, type GroupStore } from "./store.ts";
import { emptyHere } from "./tab-view.ts";

type Known = ReturnType<typeof listAll>[number];

/** This device's token for the person known in a record: got for their tabs, or for their ticks (the same proof). Not
 * one the server said no to. */
function tokenOf(s: GroupStore): string | null {
  const l = [s.tabs_link, s.tick_link].find((x) => x && s.me && x.member === s.me.member && x.cred === s.me.cred && x.token !== s.tabs_dead);
  return l?.token ?? null;
}

/** Every record this device holds a proof in, by person (passkey): where to ask the server about them, one after
 * another until one answers (a proof the server ended, say they left that group, gives no answer). */
export function proven(): Map<string, Array<{ group: string; viewKey: string; token: string }>> {
  const out = new Map<string, Array<{ group: string; viewKey: string; token: string }>>();
  for (const g of listAll()) {
    const token = tokenOf(g.store);
    const cred = g.store.me?.cred;
    if (token && cred) out.set(cred, [...(out.get(cred) ?? []), { group: g.group, viewKey: g.viewKey, token }]);
  }
  return out;
}

/** A token that proves this device is `member`'s in `group` with no passkey check: that record's own, or one the same
 * person's passkey got here in another record (the server goes by the passkey). null: none. */
export function proofToken(group: string, member: string): string | null {
  const here = loadGroup(group);
  if (!here?.me || here.me.member !== member) return null;
  const cred = here.me.cred;
  return tokenOf(here) ?? listAll().map((g) => (g.store.me?.cred === cred ? tokenOf(g.store) : null)).find((t) => t !== null) ?? null;
}

/** A record whose person (by passkey) this device has no token for yet: where "Find my tabs" proves it. Not one that
 * already said this passkey isn't in it any more (the person left that group). */
function unproven(): Known | null {
  const all = listAll();
  const proven = new Set(all.filter((g) => tokenOf(g.store)).map((g) => g.store.me!.cred));
  return all.find((g) => g.store.me && !proven.has(g.store.me.cred) && g.store.tabs_not !== g.store.me.cred) ?? null;
}

/** "Find my tabs" has something to do: someone is known here, and this device hasn't proved it is theirs. */
export const canFindTabs = (): boolean => unproven() !== null;

let running: Promise<boolean> | null = null;

/** The person's tabs from their other devices, taken over quietly (no passkey check). Whether the list here changed. */
export function syncMyTabs(): Promise<boolean> {
  return (running ??= sync().finally(() => (running = null)));
}

async function sync(): Promise<boolean> {
  const done = new Set<string>();
  let changed = false;
  for (const g of listAll()) {
    const me = g.store.me;
    const token = tokenOf(g.store);
    if (!me || !token || done.has(me.cred)) continue;
    // still this person here, with this very token: "Not you? Unlink this phone" meanwhile ends it
    const still = () => {
      const now = loadGroup(g.group);
      return !!now && now.me?.cred === me.cred && now.me.member === me.member && tokenOf(now) === token;
    };
    let got: Awaited<ReturnType<typeof myTabs>>;
    try {
      got = await myTabs(g.group, g.viewKey, token);
    } catch (err) {
      // the server ended this proof (too many devices since, the person left): "Find my tabs" is offered again
      if (err instanceof UnlinkedError && still()) {
        // a token of our own goes; the ticks' one is the dashboard's, so it is only not used for this again
        saveGroup(g.group, { view_key: g.viewKey, ...(g.store.tabs_link?.token === token ? { tabs_link: undefined } : { tabs_dead: token }) });
        changed = true;
      }
      continue;
    }
    if (!got || got.member !== me.member || !still()) continue;
    done.add(me.cred);
    if (keepTabs(me.cred, got.tabs)) changed = true;
  }
  return changed;
}

/** The person's tabs from elsewhere, kept here like a link opened here; only while that person is known here. Nothing is
 * ever taken off the list for missing from `tabs` (a record the server can't read now is missing too). How many were new. */
export function keepTabs(cred: string, tabs: MyTab[]): number {
  if (!listAll().some((g) => g.store.me?.cred === cred)) return 0;
  let n = 0;
  for (const t of tabs) {
    const here = loadGroup(t.group);
    if (here) {
      // opened here before anyone said who they are: it is theirs. Another person's stays another person's
      // (and someone who said "Not you?" in this very tab isn't linked to it again behind their back)
      if (here.me || here.unlinked === cred || here.view_key !== t.view_key) continue;
      saveGroup(t.group, { view_key: t.view_key, me: { member: t.member, cred }, ...(here.tab ? {} : { tab: { with: t.with, ...(t.closed ? { closed: true } : {}) } }) });
      n++;
      continue;
    }
    saveGroup(t.group, {
      view_key: t.view_key,
      name: t.name,
      me: { member: t.member, cred },
      tab: { with: t.with, ...(t.closed ? { closed: true } : {}), ...(t.from ? { from: t.from } : {}) },
      synced: true,
    });
    n++;
  }
  return n;
}

/** How long after it was sent a new group or tab can still reach the server (which refuses a first entry older than 10
 * minutes), and some. */
const ARRIVES_MS = 15 * 60_000;

/** A tab the server no longer has, with nothing ever added to it as far as anything here knows, or a group or tab made
 * here that never got there: this browser stops listing it. With entries it stays, since the copy here may be the only
 * one left. `data`: just loaded. Whether it went. */
export function dropIfGone(g: Known, data: GroupData): boolean {
  const now = loadGroup(g.group);
  if ((!now?.tab && !now?.starting) || (now.starting && justNow(now.starting, ARRIVES_MS)) || !data.refused || !emptyHere([data.state?.head.seq, data.copyCount, g.store.head?.seq, g.store.summary?.seq, now.head?.seq, now.summary?.seq])) return false;
  forgetGroup(g.group);
  return true;
}

/** One Face ID: this device is proved the person's, and their tabs come over. How many came. */
export async function findMyTabs(step: (text: string) => void): Promise<number> {
  const g = unproven();
  const me = g?.store.me;
  if (!g || !me) return 0;
  const problem = passkeyProblem();
  if (problem) throw new Error(problem);
  step("Getting ready…");
  // this person, in this record, still: "Not you? Unlink this phone" in another window meanwhile ends it
  const still = (token?: string) => {
    const now = loadGroup(g.group);
    return !!now && now.me?.cred === me.cred && now.me.member === me.member && (token === undefined || now.tabs_link?.token === token);
  };
  /** The group no longer takes this passkey (they left it), or isn't there: another of theirs is tried at the next tap. */
  const gone = (err: unknown): never => {
    if (!(err instanceof ApiError) || (err.status !== 401 && err.code !== "not_member")) throw err;
    if (still()) saveGroup(g.group, { view_key: g.viewKey, tabs_not: me.cred });
    throw new Error(`${g.name} doesn't take this passkey any more. ${unproven() ? "Tap again: the next try goes through another of your groups." : "Open a group you are in on this device first."}`);
  };
  const challenge = await tickChallenge(g.group, g.viewKey).catch(gone);
  step("Use your passkey…");
  let sig: Awaited<ReturnType<typeof provePasskey>>;
  try {
    sig = await provePasskey("device", g.group, challenge, me.cred);
  } catch (err) {
    throw new Error(passkeyErrorMessage(err, "looking for your tabs"));
  }
  step("Looking for your tabs…");
  const got = await tickLink(g.group, g.viewKey, challenge, sig).catch(gone);
  if (got.member !== me.member) throw new Error("That passkey is someone else's here. Use the one this device knows.");
  if (!still()) return 0;
  saveGroup(g.group, { view_key: g.viewKey, tabs_link: { token: got.token, member: me.member, cred: me.cred }, tabs_dead: undefined });
  // asked for here, not by the quiet sync: "every tab of yours is here" is only said once the server listed them
  const list = await myTabs(g.group, g.viewKey, got.token);
  if (!list) throw new Error("The server couldn't list your tabs just now. This device is set up for it: open this page again in a while.");
  if (!still(got.token)) return 0;
  return keepTabs(me.cred, list.tabs);
}
