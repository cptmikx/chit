// The Notify me card: phone notifications for one group (Web Push; the server side is src/server/push.ts). Shown as
// the welcome's last step and in the Group tab, and nowhere else. One tap turns it on: the phone's own prompt comes
// only after that tap. States in notify-logic.ts. Nothing here is shown when the server has no VAPID key.
//
// Who a notification is for: the passkey linked on this phone (store.ts `me`); else who this phone said it was
// before (`chit:notify:<group>`); else, in an app opened from the Home Screen, the `as` its address carries
// (homeScreenPath); else one passkey check here ("This is me").
//
// The server takes a new device only from the person themselves: this device's token (linked for their ticks or tabs)
// says so quietly; a device with none asks for the passkey once, in the tap that turns notifications on.
import type { State } from "../src/core/types.ts";
import { button, copyButton, h, icon, replaceKids, runBusy, setStatus, stamp, statusLine } from "./dom.ts";
import { DEFAULT_MODE, MODE_TEXT, autoOn, cardState, claudePrompt, homeScreenPath, isIOS, readStart, type CardState, type NotifyMode, type StartAsk } from "./notify-logic.ts";
import { proofToken } from "./mytabs.ts";
import { passkeyErrorMessage, passkeyProblem, provePasskey } from "./passkey.ts";
import { loadGroup, saveGroup } from "./store.ts";
import { otherOf } from "./tab-view.ts";

/** this device, per group: who it reads as, and (while on) its push address and choice. Nothing secret. */
interface Kept {
  member?: string;
  /** the member came from a Home Screen address, not from a passkey: the card offers "Not <name>?" */
  guessed?: boolean;
  endpoint?: string;
  mode?: NotifyMode;
  /** ?notify=1 was acted on once: later starts from the same Home Screen address don't jump to the card */
  shown?: boolean;
  /** "Not now" on the offer over History: not offered again for this group on this phone */
  asked?: boolean;
  /** they were on, the phone's push address ended, and only the person's passkey can turn them on again: said once */
  lost?: boolean;
}

const KEPT = "chit:notify:";
const CHANGED = "chit:notify-changed";

function kept(group: string): Kept {
  try {
    const v = JSON.parse(localStorage.getItem(KEPT + group) ?? "{}") as Kept;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function keep(group: string, patch: Partial<Kept>, drop: Array<keyof Kept> = []): void {
  try {
    const next: Kept = { ...kept(group), ...patch };
    for (const k of drop) delete next[k];
    localStorage.setItem(KEPT + group, JSON.stringify(next));
  } catch {
    // private mode: nothing remembered, the card asks again next time
  }
}

/** Other groups on this device that use the same push address (it is one per browser). */
function othersOn(endpoint: string, group: string): boolean {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) ?? "";
      if (!k.startsWith(KEPT) || k === KEPT + group) continue;
      if ((JSON.parse(localStorage.getItem(k) ?? "{}") as Kept).endpoint === endpoint) return true;
    }
  } catch {
    return true; // can't tell: keep the browser's subscription
  }
  return false;
}

// ---------------------------------------------------------------- what the address asked for (read before app.ts
// rewrites it: this module loads before the page boots)

const GROUP_PATH = /^\/g\/([A-Za-z0-9_-]{16,32})\/?$/;
const START: StartAsk & { group: string | null } = (() => {
  const none = { entry: null, notify: false, as: null, strip: false, group: null };
  if (typeof location === "undefined") return none;
  const g = GROUP_PATH.exec(location.pathname);
  if (!g) return none;
  const ask = { ...readStart(location.search), group: g[1]! };
  if (ask.strip) history.replaceState(history.state, "", location.pathname + location.hash);
  return ask;
})();

function standalone(): boolean {
  return (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches) || (navigator as { standalone?: boolean }).standalone === true;
}

// a Home Screen app on its first start: who it reads as (only there; a shared address in a browser tab says nothing)
if (START.group && START.as && typeof localStorage !== "undefined" && standalone() && !kept(START.group).member) {
  keep(START.group, { member: START.as, guessed: true });
}

// ---------------------------------------------------------------- shared by every card on the page

const pushable = typeof navigator !== "undefined" && "serviceWorker" in navigator && typeof window !== "undefined" && "PushManager" in window && "Notification" in window;
const ios = typeof navigator !== "undefined" && isIOS(navigator.userAgent, navigator.platform ?? "", navigator.maxTouchPoints ?? 0);

let configPromise: Promise<string | null> | null = null;
/** the server's VAPID public key (base64url), or null: notifications are off on this server */
function pushKey(): Promise<string | null> {
  configPromise ??= fetch("/api/config", { headers: { accept: "application/json" }, cache: "no-store" })
    .then((r) => (r.ok ? (r.json() as Promise<{ push_key?: unknown }>) : {}))
    .then((b) => (typeof (b as { push_key?: unknown }).push_key === "string" ? ((b as { push_key: string }).push_key) : null))
    .catch(() => null);
  return configPromise;
}

/** the active service worker's registration, or null after a few seconds without one */
let reg: ServiceWorkerRegistration | null = null;
let regPromise: Promise<ServiceWorkerRegistration | null> | null = null;
function registration(): Promise<ServiceWorkerRegistration | null> {
  regPromise ??= Promise.race([
    navigator.serviceWorker.ready.then((r) => (reg = r)),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000)),
  ]);
  return regPromise;
}

/** per group: what the server says about this device */
const status = new Map<string, { on: boolean; mode: NotifyMode; member: string | null }>();

const ON_LINE = "On. You'll hear when someone else changes something for you.";

function changed(): void {
  window.dispatchEvent(new Event(CHANGED));
}

/** The server wants the person's own proof: this device has no token, or the one it has ended. */
class ProveError extends Error {}

async function pushCall(group: string, viewKey: string, method: "POST" | "DELETE", path: "" | "/check" | "/challenge", body: unknown, token: string | null = null): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(`/api/g/${encodeURIComponent(group)}/push${path}`, {
      method,
      headers: { "content-type": "application/json", "x-view-key": viewKey, ...(token ? { "x-tick-token": token } : {}) },
      body: JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection and try again.");
  }
  const out = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 401 && out.code === "prove") throw new ProveError(String(out.error));
  if (!res.ok) throw new Error(typeof out.error === "string" ? out.error : `The server said no (${res.status}). Try again in a moment.`);
  return out;
}

function subBody(sub: PushSubscription): { endpoint: string; keys: { p256dh: string; auth: string } } {
  const j = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  return { endpoint: sub.endpoint, keys: { p256dh: j.keys?.p256dh ?? "", auth: j.keys?.auth ?? "" } };
}

function keyBytes(b64u: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64u.length % 4)) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** The person's passkey answers the server's nonce: proof that this phone is theirs. One Face ID. */
async function provePhone(group: string, viewKey: string, cred?: string): Promise<Proof> {
  const problem = passkeyProblem();
  if (problem) throw new Error(problem);
  const { challenge } = await pushCall(group, viewKey, "POST", "/challenge", {});
  if (typeof challenge !== "string") throw new Error("The server sent something unexpected. Reload this page and try again.");
  try {
    return { challenge, sig: await provePasskey("notify", group, challenge, cred) };
  } catch (err) {
    throw new Error(passkeyErrorMessage(err, "turning on notifications"));
  }
}

interface Proof {
  challenge: string;
  sig: Awaited<ReturnType<typeof provePasskey>>;
}

/** What the passkey check is for, said before it opens. */
const PROVE_LINE = "Use your passkey once: it shows this phone is yours…";

/** Subscribe in the tap itself (Safari asks only in response to it), then tell the server. `step` (a tap by the person):
 * says what comes next, and lets a phone with no token ask for the passkey; without it nothing is ever asked. */
async function turnOn(
  group: string,
  viewKey: string,
  member: string,
  mode: NotifyMode,
  key: string,
  r: ServiceWorkerRegistration,
  o: { step?: (text: string) => void; proof?: Proof } = {},
): Promise<void> {
  const opts = { userVisibleOnly: true, applicationServerKey: keyBytes(key) };
  let sub: PushSubscription;
  try {
    sub = await r.pushManager.subscribe(opts);
  } catch (err) {
    if (Notification.permission === "denied") throw new Error("blocked");
    // a subscription made with an older server key: drop it and make a new one (the permission is already given)
    const old = await r.pushManager.getSubscription();
    if (!old) throw err;
    await old.unsubscribe();
    sub = await r.pushManager.subscribe(opts);
  }
  const body = { member, mode, ...subBody(sub), ...o.proof };
  try {
    await pushCall(group, viewKey, "POST", "", body, proofToken(group, member));
  } catch (err) {
    if (!(err instanceof ProveError) || !o.step) throw err;
    o.step(PROVE_LINE);
    const me = loadGroup(group)?.me;
    const proof = await provePhone(group, viewKey, me?.member === member ? me.cred : undefined);
    o.step("Turning on…");
    await pushCall(group, viewKey, "POST", "", { ...body, ...proof });
  }
  const before = kept(group).endpoint;
  keep(group, { member, endpoint: sub.endpoint, mode }, ["lost"]);
  // the browser gave a new address: the old one goes from the server too
  if (before && before !== sub.endpoint) await pushCall(group, viewKey, "DELETE", "", { endpoint: before }).catch(() => {});
  status.set(group, { on: true, mode, member });
}

async function turnOff(group: string, viewKey: string, r: ServiceWorkerRegistration | null): Promise<void> {
  const sub = r ? await r.pushManager.getSubscription() : null;
  const endpoint = sub?.endpoint ?? kept(group).endpoint;
  if (endpoint) await pushCall(group, viewKey, "DELETE", "", { endpoint });
  // a choice with no address = turned off by hand: never on again by itself (autoOn)
  keep(group, { mode: kept(group).mode ?? DEFAULT_MODE, asked: true }, ["endpoint", "lost"]);
  // the browser's subscription is shared by every group on this device: drop it only when none uses it
  if (sub && !othersOn(sub.endpoint, group)) await sub.unsubscribe().catch(() => false);
  status.set(group, { on: false, mode: status.get(group)?.mode ?? DEFAULT_MODE, member: null });
}

/** What the server has for this device; re-registers a subscription the server lost (410 cleanup, a rotated address). */
async function check(group: string, viewKey: string, key: string): Promise<void> {
  const r = await registration();
  // undefined: the browser couldn't say
  const sub = r ? await r.pushManager.getSubscription().catch(() => undefined) : undefined;
  const k = kept(group);
  if (!sub) {
    // they were on here and the browser dropped them: said once, over History
    if (sub === null && k.endpoint && !k.lost && Notification.permission === "granted") keep(group, { lost: true }, ["asked"]);
    status.set(group, { on: false, mode: k.mode ?? DEFAULT_MODE, member: null });
    return;
  }
  const s = await pushCall(group, viewKey, "POST", "/check", { endpoint: sub.endpoint }).catch(() => null);
  if (s && s.on === true) {
    status.set(group, { on: true, mode: s.mode === "all" ? "all" : "balance", member: typeof s.member === "string" ? s.member : null });
    if (k.endpoint !== sub.endpoint) keep(group, { endpoint: sub.endpoint });
    return;
  }
  // on here, but not on the server (the address changed, or the server dropped it): quietly on again
  if (s && k.endpoint && k.member && Notification.permission === "granted" && r) {
    try {
      await turnOn(group, viewKey, k.member, k.mode ?? DEFAULT_MODE, key, r);
      return;
    } catch (err) {
      // stays off and the card says so; where only the passkey can bring them back, the offer over History does too, once
      if (err instanceof ProveError && !k.lost) keep(group, { lost: true }, ["asked"]);
    }
  }
  status.set(group, { on: false, mode: k.mode ?? DEFAULT_MODE, member: null });
}

// a tapped notification while the page is open: the service worker posts where to go
let opener: ((seq: number) => void) | null = null;
if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { type?: unknown; url?: unknown } | null;
    if (!d || d.type !== "chit:open" || typeof d.url !== "string" || !d.url.startsWith("/g/")) return;
    const u = new URL(d.url, location.origin);
    if (u.pathname !== location.pathname) {
      location.assign(u.pathname + u.search);
      return;
    }
    const ask = readStart(u.search);
    if (ask.entry !== null) opener?.(ask.entry);
  });
}

// ---------------------------------------------------------------- drawing

const SVG = "http://www.w3.org/2000/svg";

function glyph(paths: string[], extra?: (svg: SVGSVGElement) => void): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "icon");
  extra?.(svg);
  for (const d of paths) {
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

const bell = () => glyph(["M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 2h-14z", "M10 20.5a2.2 2.2 0 0 0 4 0"]);
/** Safari's Share: a box with an arrow up out of it */
const shareGlyph = () => glyph(["M8.5 9.5H6.5v10.5h11V9.5h-2", "M12 3.5v11", "M8.5 7L12 3.5 15.5 7"]);
/** "Add to Home Screen": a plus in a rounded square */
const addGlyph = () =>
  glyph(["M12 8.5v7", "M8.5 12h7"], (svg) => {
    const r = document.createElementNS(SVG, "rect");
    for (const [k, v] of Object.entries({ x: "4.5", y: "4.5", width: "15", height: "15", rx: "4" })) r.setAttribute(k, v);
    svg.appendChild(r);
  });

/** The Home Screen steps for iPhone: three tiles, drawn, with arrows between. */
function homeSteps(): HTMLElement {
  const tile = (n: number, art: Node, label: string, sub: string) =>
    h("li", "ns-step", h("span", "ns-tile", art, h("span", "ns-n", String(n))), h("span", "ns-label", label), h("span", "ns-sub", sub));
  const appTile = h("img", { class: "ns-app", attrs: { src: "/apple-touch-icon.png", alt: "", width: "34", height: "34" } });
  const arrow = () => h("li", { class: "ns-arrow", attrs: { "aria-hidden": "true" } }, icon("arrow", "icon sm"));
  return h(
    "ol",
    { class: "ns-steps", attrs: { "aria-label": "Add Chit to your Home Screen" } },
    tile(1, shareGlyph(), "Share", "at the bottom, or under •••"),
    arrow(),
    tile(2, addGlyph(), "Add to Home Screen", "scroll down the list"),
    arrow(),
    tile(3, appTile, "Open Chit", "from the Home Screen, then tap Notify me"),
  );
}

/** How to allow notifications again, for this kind of phone. */
function unblockLine(): string {
  if (ios) return "To allow them: Settings › Notifications › Chit › Allow Notifications.";
  if (/Android/.test(navigator.userAgent)) {
    return standalone()
      ? "To allow them: long-press the Chit icon › App info › Notifications."
      : "To allow them: tap the icon left of the address › Permissions › Notifications.";
  }
  return "To allow them: click the icon left of the address › Notifications › Allow.";
}

// ---------------------------------------------------------------- the card

export interface NotifyCardOpts {
  group: string;
  viewKey: string;
  /** the group's checked state, when the page has it */
  state: () => State | null;
  /** the group's name before a state is loaded (the welcome) */
  groupName?: string;
  /** the person's own name, for the welcome (it has no folded state yet; the member is the one this phone just made) */
  myName?: string;
  /** "group": a section of the Group tab (heading h3); "welcome": the welcome's last card; "ask": one quiet offer over
   * History on a phone, until it is on or "Not now" */
  place: "group" | "welcome" | "ask";
  /** after "This is me" here linked a passkey */
  onMe?: () => void;
  /** open an entry (a tapped notification) */
  jump?: (seq: number) => void;
  /** show the Group tab (?notify=1) */
  toGroup?: () => void;
}

function live(st: State | null, member: string): boolean {
  if (!st) return true;
  const m = st.members.find((x) => x.id === member);
  return !!m && m.joined_seq !== null && m.removed_seq === null;
}

function nameIn(st: State | null, member: string, mine?: string): string {
  return st?.members.find((x) => x.id === member)?.name ?? mine ?? member;
}

export function notifyCard(o: NotifyCardOpts): HTMLElement {
  const el = h("section", { class: o.place === "group" ? "sec sub notify-sec" : o.place === "ask" ? "card nt-ask" : "card notify-card", attrs: { "aria-labelledby": `notify-t-${o.place}`, hidden: "" } });
  const body = h("div", "nt-body");
  const st = statusLine();
  let key: string | null = null;
  let ready = false;
  let mode: NotifyMode = kept(o.group).mode ?? DEFAULT_MODE;

  /** who this phone reads as, and whether a passkey said so */
  const who = (): { member: string; sure: boolean } | null => {
    const s = o.state();
    const me = loadGroup(o.group)?.me?.member;
    if (me && live(s, me)) return { member: me, sure: true };
    const k = kept(o.group);
    if (k.member && live(s, k.member)) return { member: k.member, sure: !k.guessed };
    return null;
  };

  /** the other person of a tab, as this phone's reader sees it */
  const other = () => {
    const s = o.state();
    return s?.tab ? otherOf(s, who()?.member ?? null)?.name : undefined;
  };
  const groupName = () => other() ?? o.state()?.name ?? o.groupName ?? "this group";
  /** "in Patagonia", "between you and Dana" */
  const where = () => (other() ? `between you and ${other()}` : `in ${groupName()}`);

  const choices = (onPick: (m: NotifyMode) => void) =>
    h(
      "fieldset",
      "fs nt-modes",
      h("legend", "sr", "What to be told about"),
      ...(["balance", "all"] as const).map((m) => {
        const input = h("input", { attrs: { type: "radio", name: `nt-mode-${o.place}`, value: m } });
        input.checked = mode === m;
        input.addEventListener("change", () => {
          if (input.checked) onPick(m);
        });
        return h("label", "check nt-mode", input, h("span", "nt-mode-t", h("b", null, MODE_TEXT[m].label), h("span", "nt-mode-s", MODE_TEXT[m].sub)));
      }),
    );

  const lede = () => h("p", "nt-lede", `A short note on this phone when someone else adds, changes or deletes something ${where()}. Nothing when nothing happens.`);

  /** asks the phone, subscribes and tells the server: for a phone that knows who it reads for */
  const notifyButton = (member: string, cls = "btn primary"): HTMLButtonElement => {
    const go = button("Notify me", cls, undefined);
    go.prepend(bell());
    go.addEventListener("click", () => {
      // the phone's prompt must come from this tap: subscribe first, no other waiting before it
      const r = reg;
      const k = key;
      void runBusy(go, st, async (step) => {
        if (!k) throw new Error("Notifications are off on this server.");
        const sw = r ?? (await registration());
        if (!sw) throw new Error("This page isn't ready for notifications yet. Reload it and try again.");
        step("Waiting for your phone's answer…");
        await turnOn(o.group, o.viewKey, member, mode, k, sw, { step });
        setStatus(st, "ok", ON_LINE);
        changed();
      }, (err) => {
        if (Notification.permission === "denied") {
          queueMicrotask(render);
          return "Notifications are blocked for Chit on this phone.";
        }
        if (Notification.permission === "default") return "Nothing changed: the phone's question was closed. Tap Notify me to try again.";
        return describe(err);
      });
    });
    return go;
  };

  /** the same one tap where this phone doesn't know the reader yet: one passkey check in the middle */
  const meButton = (): HTMLButtonElement => {
    const me = button("Notify me", "btn primary", undefined);
    me.prepend(bell());
    me.addEventListener("click", () => {
      void runBusy(me, st, async (step) => {
        const problem = passkeyProblem();
        if (problem) throw new Error(problem);
        // the phone's own question first (it must come from this tap), then who this is, then on: one tap for all three
        step("Waiting for your phone's answer…");
        const answer = await Notification.requestPermission();
        if (answer === "denied") {
          queueMicrotask(render);
          throw new Error("Notifications are blocked for Chit on this phone.");
        }
        if (answer !== "granted") throw new Error("Nothing changed: the phone's question was closed. Tap Notify me to try again.");
        step("Pick your Chit passkey…");
        const proof = await provePhone(o.group, o.viewKey);
        const cred = proof.sig.cred;
        const m = o.state()?.members.find((x) => x.passkey?.cred === cred && x.removed_seq === null);
        if (!m) throw new Error("That passkey isn't a member of this group. Pick the one named after you and this group.");
        saveGroup(o.group, { view_key: o.viewKey, me: { member: m.id, cred } });
        keep(o.group, { member: m.id }, ["guessed"]);
        const sw = reg ?? (await registration());
        if (key && sw) {
          step("Turning on…");
          await turnOn(o.group, o.viewKey, m.id, mode, key, sw, { proof });
          setStatus(st, "ok", ON_LINE);
        }
        o.onMe?.();
        changed();
      }, describe);
    });
    return me;
  };

  const render = () => {
    if (!ready) return;
    const w = who();
    const on = status.get(o.group);
    const state: CardState = cardState({
      configured: key !== null,
      serviceWorker: typeof navigator !== "undefined" && "serviceWorker" in navigator,
      pushManager: typeof window !== "undefined" && "PushManager" in window,
      notification: typeof window !== "undefined" && "Notification" in window,
      ios,
      standalone: standalone(),
      permission: pushable ? Notification.permission : "default",
      member: w?.member ?? null,
      subscribed: on?.on === true,
    });
    el.hidden = state === "hidden";
    el.dataset.state = state;
    if (state === "hidden") return;
    if (state === "on" && on) mode = on.mode;
    if (o.place === "ask") {
      const phone = matchMedia("(pointer: coarse)").matches;
      const lost = kept(o.group).lost === true;
      const offer = (phone || lost) && !kept(o.group).asked && (state === "off" || state === "need-me" || (state === "ios-home" && w !== null));
      // just turned on from here: the line that says so stays until the page is next opened
      const said = state === "on" && st.classList.contains("ok");
      el.hidden = !offer && !said;
      if (el.hidden) return;
      const t = h("p", { class: "nt-ask-t", attrs: { id: "notify-t-ask" } }, bell(), h("span", null, said ? "Notifications are on" : lost ? "Notifications stopped on this device" : "Know when your balance changes"));
      if (said) return replaceKids(el, t, st);
      const later = h("button", { class: "linkish small", attrs: { type: "button" }, onclick: () => (keep(o.group, { asked: true }), changed()) }, "Not now");
      const yes = state === "ios-home" ? button("Show me how", "btn primary") : state === "off" ? notifyButton(w!.member) : meButton();
      if (state === "ios-home") yes.addEventListener("click", () => (o.toGroup?.(), document.querySelector(".notify-sec")?.scrollIntoView({ block: "start" })));
      replaceKids(el, t, h("div", "nt-ask-row", yes, later), st);
      return;
    }
    const head = h(
      "h3",
      { class: "nt-title", attrs: { id: `notify-t-${o.place}` } },
      bell(),
      h("span", null, "Notifications"),
      state === "on" ? stamp("on", "calm") : o.place === "welcome" ? h("span", "opt", "optional") : null,
    );
    const parts: Array<Node | null> = [];

    if (state === "on") {
      const off = button("Turn off", "btn");
      off.addEventListener("click", () => {
        void runBusy(off, st, async (step) => {
          step("Turning off…");
          await turnOff(o.group, o.viewKey, reg ?? (await registration()));
          changed();
          setStatus(st, "ok", "Off. This phone gets nothing from this group now.");
        }, describe);
      });
      parts.push(
        // a phone two members share gets the notifications of whoever turned them on last: say whose
        h("p", "nt-lede", `This phone gets ${MODE_TEXT[mode].on} ${where()}${on?.member && w && on.member !== w.member ? `, for ${nameIn(o.state(), on.member)}` : ""}.`),
        choices((m) => {
          const before = mode;
          mode = m;
          void (async () => {
            setStatus(st, "busy", "Saving…");
            try {
              const r = reg ?? (await registration());
              const member = on?.member ?? w?.member;
              if (!r || !key || !member) throw new Error("This phone can't change it right now. Try again in a moment.");
              await turnOn(o.group, o.viewKey, member, m, key, r, { step: (text) => setStatus(st, "busy", text) });
              setStatus(st, "ok", `Saved: ${MODE_TEXT[m].label.toLowerCase()}.`);
              changed();
            } catch (err) {
              mode = before;
              setStatus(st, "error", describe(err));
              render();
            }
          })();
        }),
        h("div", "row gap nt-actions", off),
      );
    } else if (state === "off" && w) {
      const go = notifyButton(w.member, "btn primary big");
      const notYou = w.sure
        ? null
        : h("button", { class: "linkish small", attrs: { type: "button" }, onclick: () => (keep(o.group, {}, ["member", "guessed"]), changed()) }, `Not ${nameIn(o.state(), w.member, o.myName)}?`);
      parts.push(lede(), choices((m) => ((mode = m), keep(o.group, { mode: m }))), go, h("p", "hint nt-who", `For ${nameIn(o.state(), w.member, o.myName)}, on this phone only.${proofToken(o.group, w.member) ? "" : " Asks for your passkey once."} `, notYou));
    } else if (state === "need-me") {
      parts.push(lede(), choices((m) => ((mode = m), keep(o.group, { mode: m }))), meButton(), h("p", "hint", "Asks for your passkey once, to know which member you are."));
    } else if (state === "blocked") {
      const again = button("Check again", "btn");
      again.addEventListener("click", () => {
        render();
        if (Notification.permission === "denied") setStatus(st, "error", "Still blocked in the phone's settings.");
      });
      parts.push(h("p", "nt-lede", "Notifications for Chit are blocked on this phone."), h("p", "nt-step", unblockLine()), h("p", "hint", "Then come back here and tap Check again."), again);
    } else if (state === "ios-home") {
      const w2 = who();
      // what the Home Screen keeps is this page's address: make it open this group, at this card, as this member
      try {
        history.replaceState(history.state, "", homeScreenPath(o.group, o.viewKey, w2?.member ?? null));
      } catch {
        /* the address stays as it is: the app still opens this group */
      }
      const link = () => `${location.origin}${homeScreenPath(o.group, o.viewKey, w2?.member ?? null)}`;
      parts.push(
        h("p", "nt-lede", "On iPhone, notifications come to Chit on your Home Screen. Add it once:"),
        homeSteps(),
        h("p", "hint", "It opens this group. If it opens empty, paste this group's link there:"),
        copyButton(link, "Copy the group link", "btn"),
      );
    } else if (state === "ios-old") {
      parts.push(h("p", "nt-lede", "Notifications on iPhone need iOS 16.4 or later."), h("p", "hint", "Update in Settings › General › Software Update."));
    } else {
      parts.push(
        h("p", "nt-lede", "This browser can't show notifications from a web page."),
        h("p", "hint", "They work in Chrome on Android, in Chit added to an iPhone's Home Screen, and in Chrome, Edge, Firefox or Safari on a computer."),
      );
    }
    const fold = claudeFold(groupName(), o.place === "group");
    if (o.place === "group") replaceKids(el, head, h("div", "card nt-card", ...parts, st), fold);
    else replaceKids(el, head, ...parts, st, fold);
  };

  const start = async () => {
    key = await pushKey();
    if (key && pushable && Notification.permission !== "denied") {
      await registration();
      await check(o.group, o.viewKey, key).catch(() => undefined);
    }
    // already allowed on this phone (another group's card asked): on from the start, unless it was turned off here
    const w = who();
    if (o.place === "group" && key && w && reg && pushable && autoOn({ permission: Notification.permission, on: status.get(o.group)?.on === true, sure: w.sure, chose: kept(o.group).mode !== undefined })) {
      await turnOn(o.group, o.viewKey, w.member, DEFAULT_MODE, key, reg).catch(() => undefined);
    }
    ready = true;
    render();
    if (o.place === "group") changed();
    // allowed or blocked in the settings while the page is open: show it without a reload
    if (key && pushable) {
      void navigator.permissions
        ?.query({ name: "notifications" })
        .then((p) => p.addEventListener("change", () => render()))
        .catch(() => undefined);
    }
    // the address asked to open at the card (a Home Screen start, an assistant's link): once per phone
    if (o.place === "group" && START.group === o.group && START.notify && key) {
      START.notify = false;
      const k = kept(o.group);
      if (!k.shown && status.get(o.group)?.on !== true) {
        keep(o.group, { shown: true });
        o.toGroup?.();
        el.scrollIntoView({ block: "start" });
      }
    }
  };

  if (o.jump) {
    const jump = o.jump;
    opener = jump;
    // a tapped notification opened this page: go to its entry, once
    if (START.group === o.group && START.entry !== null) {
      const seq = START.entry;
      START.entry = null;
      queueMicrotask(() => jump(seq));
    }
  }
  window.addEventListener(CHANGED, render);
  void start();
  return el;
}

/** "Prefer Claude to tell you?": a daily scheduled task in Claude instead, with its prompt to copy. */
function claudeFold(groupName: string, card: boolean): HTMLElement {
  const prompt = claudePrompt(groupName);
  return h(
    "details",
    card ? "fold card nt-claude" : "fold nt-claude",
    h("summary", null, "Prefer Claude to tell you?"),
    h("p", null, "On a paid Claude plan, a scheduled task can check Chit for you once a day. It needs Chit connected in Claude (Log by talking)."),
    h(
      "ol",
      "steps",
      h("li", null, "In Claude, make a scheduled task: ", h("b", null, "daily"), ", model ", h("b", null, "Haiku"), " (the smallest)."),
      h("li", null, "Paste this as its prompt:"),
    ),
    h("p", { class: "linkbox nt-prompt", attrs: { tabindex: "0", "aria-label": "Prompt for the scheduled task" } }, prompt),
    copyButton(() => prompt, "Copy the prompt", "btn"),
    h("p", "hint", "Each run opens its own chat in Claude, and Claude may notify you even when nothing is new."),
  );
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The welcome's last step, from its dashboard address (/g/<group>#<view key>). */
export function notifyStep(dashboard: string, groupName: string, myName?: string): HTMLElement {
  const u = new URL(dashboard, location.origin);
  const g = GROUP_PATH.exec(u.pathname);
  const viewKey = u.hash.slice(1);
  if (!g || !viewKey) return h("div", { attrs: { hidden: "" } });
  return notifyCard({ group: g[1]!, viewKey, state: () => null, groupName, ...(myName ? { myName } : {}), place: "welcome" });
}
