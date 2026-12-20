// Phone notifications, the decisions only: which state the Notify me card shows, what a URL asks for, the link the
// Home Screen keeps, the prompt for a scheduled Claude task. No DOM and no imports, so `node --test` loads it directly
// (test/notify.test.ts). The card itself is web/notify.ts.

/** What the card shows. */
export type CardState =
  /** the server has no VAPID key: nothing at all */
  | "hidden"
  /** this browser can't do Web Push */
  | "unsupported"
  /** an iPhone or iPad in Safari (or another browser there): only a Home Screen web app gets notifications */
  | "ios-home"
  /** an installed iPhone app on iOS older than 16.4 */
  | "ios-old"
  /** we don't know who on this phone is reading (installed app, no passkey linked here yet) */
  | "need-me"
  /** notifications are blocked for this site in the phone's settings */
  | "blocked"
  /** not on yet (or turned off) */
  | "off"
  /** on for this phone and group */
  | "on";

export type NotifyMode = "all" | "balance";

/** what a phone gets unless its owner picks the other */
export const DEFAULT_MODE: NotifyMode = "balance";

/** On without a tap: only where this phone already allows Chit's notifications and a passkey here says who reads, and
 * never after a choice was made for this group (`chose`: picked, or turned on and off again). */
export function autoOn(a: { permission: string; on: boolean; sure: boolean; chose: boolean }): boolean {
  return a.permission === "granted" && !a.on && a.sure && !a.chose;
}

export interface Env {
  /** GET /api/config gave a push_key */
  configured: boolean;
  serviceWorker: boolean;
  pushManager: boolean;
  notification: boolean;
  ios: boolean;
  /** running as a Home Screen web app (display-mode: standalone, or navigator.standalone on iOS) */
  standalone: boolean;
  permission: "default" | "granted" | "denied";
  /** the member this phone reads as, if known */
  member: string | null;
  /** the server has this device's subscription for this group */
  subscribed: boolean;
}

export function cardState(e: Env): CardState {
  if (!e.configured) return "hidden";
  const capable = e.serviceWorker && e.pushManager && e.notification;
  // what the browser has wins over what it says it is: an iPhone's Safari tab has no PushManager (Web Push is only in
  // Home Screen apps), while a Mac with a touch screen says "Macintosh" with touch points, as an iPad does
  if (!capable && e.ios && !e.standalone) return "ios-home";
  if (!capable) return e.ios ? "ios-old" : "unsupported";
  if (e.permission === "denied") return "blocked";
  if (e.subscribed) return "on";
  if (!e.member) return "need-me";
  return "off";
}

/**
 * An iPhone or iPad. iPadOS says "Macintosh" by default; a Mac has no touch points. Chrome, Firefox and Edge on iOS
 * say CriOS, FxiOS, EdgiOS (they are WebKit too, and can add to the Home Screen since iOS 16.4).
 */
export function isIOS(ua: string, platform: string, touchPoints: number): boolean {
  if (/iPhone|iPad|iPod/.test(ua) || /iPhone|iPad|iPod/.test(platform)) return true;
  return /Macintosh/.test(ua) && touchPoints > 1;
}

const MEMBER = /^m[1-9][0-9]{0,5}$/;
const SEQ = /^[1-9][0-9]{0,8}$/;

/** What a group page's query asks for: ?entry=<seq> (a tapped notification), ?notify=1 (open at the card), as=<member>
 * (the Home Screen link: who this phone reads as). Anything else in it is ignored. */
export interface StartAsk {
  entry: number | null;
  notify: boolean;
  as: string | null;
  /** the query held one of ours: take it off the address bar */
  strip: boolean;
}

export function readStart(search: string): StartAsk {
  const q = new URLSearchParams(search);
  const entry = q.get("entry");
  const as = q.get("as");
  return {
    entry: entry !== null && SEQ.test(entry) ? Number(entry) : null,
    notify: q.get("notify") === "1",
    as: as !== null && MEMBER.test(as) ? as : null,
    strip: q.has("entry") || q.has("notify") || q.has("as"),
  };
}

/**
 * The address an iPhone's Home Screen keeps for this group. The manifest names no start_url on purpose: WebKit then
 * takes the page's own URL, fragment included (ApplicationManifestParser.cpp, parseStartURL), so the new app opens
 * this group with its key; the fragment never reaches the server. `as` lets the new app know who it reads for, so
 * turning notifications on there needs no passkey. Unverified on a real iPhone: see docs/DESIGN.md "Notifications".
 */
export function homeScreenPath(group: string, viewKey: string, member: string | null): string {
  return `/g/${group}?notify=1${member ? `&as=${member}` : ""}#${viewKey}`;
}

/** The one line under the title, per choice. */
export const MODE_TEXT: Record<NotifyMode, { label: string; sub: string; on: string }> = {
  balance: { label: "Only what changes my balance", sub: "Entries I'm in, payments to or from me, fixes to those", on: "only what changes your balance" },
  all: { label: "Everything new", sub: "Entries, payments, fixes, notes, who joins", on: "everything new" },
};

/** The prompt for a daily scheduled task in Claude (paid plans), to copy. Nothing in it is secret. */
export function claudePrompt(groupName: string): string {
  return [
    `Once a day: check my Chit group "${groupName}" with the Chit connector.`,
    `Call chit_history with logged_since "24h" for that group.`,
    `If nothing was logged, reply with nothing at all.`,
    `Otherwise tell me in at most two lines what is new and what it does to my balance.`,
  ].join(" ");
}
