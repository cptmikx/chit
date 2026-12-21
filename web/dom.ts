// Small DOM helpers. All user text goes in through text nodes (never innerHTML), all styling through classes
// (the CSP allows no inline styles).
import { nameKey, textProblem } from "../src/core/codec.ts";
import { cleanInput } from "./links.ts";

export type Kid = Node | string | number | null | undefined | false;

export interface Opts {
  class?: string;
  attrs?: Record<string, string>;
  onclick?: (ev: Event) => void;
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, opts?: Opts | string | null, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (typeof opts === "string") el.className = opts;
  else if (opts) {
    if (opts.class) el.className = opts.class;
    if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) el.setAttribute(k, v);
    if (opts.onclick) el.addEventListener("click", opts.onclick);
  }
  append(el, ...kids);
  return el;
}

export function append(el: Node, ...kids: Kid[]): void {
  for (const k of kids) {
    if (k === null || k === undefined || k === false) continue;
    el.appendChild(typeof k === "string" || typeof k === "number" ? document.createTextNode(String(k)) : k);
  }
}

export function clear(el: Node): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function replaceKids(el: Node, ...kids: Kid[]): void {
  clear(el);
  append(el, ...kids);
}

// ------------------------------------------------------------------ icons (inline SVG, no emoji)

const SVG = "http://www.w3.org/2000/svg";
const PATHS: Record<string, string[]> = {
  check: ["M5 12.5l4.2 4.2L19 7"],
  archive: ["M3.5 4.5h17v4h-17z", "M5 8.5v11h14v-11", "M9.5 12.5h5"],
  plus: ["M12 5v14", "M5 12h14"],
  minus: ["M5 12h14"],
  seal: ["M12 2.8l2.3 1.7 2.8-.2 1 2.6 2.4 1.5-.6 2.8 1.2 2.6-2 2 .1 2.8-2.7.8-1.5 2.4-2.7-.9-2.5 1.3-2.1-1.9-2.8-.3-.6-2.8-2.2-1.7 1.1-2.6-.4-2.8 2.4-1.4.9-2.7 2.8.1z", "M8.3 12.2l2.6 2.6 4.8-5"],
  warn: ["M12 3.5l9.5 16.5h-19z", "M12 10v4.5", "M12 17.2v.3"],
  refresh: ["M19.5 12a7.5 7.5 0 1 1-2.2-5.3", "M19.8 4.5v4.2h-4.2"],
  copy: ["M9 9h10v11H9z", "M5 15V4h10"],
  share: ["M12 3v12", "M7.5 7.5L12 3l4.5 4.5", "M5 12v8h14v-8"],
  key: ["M7.5 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z", "M11 12h10", "M17 12v3", "M20 12v2.5"],
  arrow: ["M5 12h14", "M13 6l6 6-6 6"],
  down: ["M12 4v12", "M6.5 10.5L12 16l5.5-5.5", "M5 20h14"],
  chevron: ["M6.5 9.5l5.5 5.5 5.5-5.5"],
  // a calm notice (who joined, links running out): information, never an alarm
  info: ["M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17z", "M12 11v5.2", "M12 7.9v.1"],
  calendar: ["M4.5 6h15v13.5h-15z", "M4.5 10h15", "M8.5 3.8v4", "M15.5 3.8v4"],
  // what an entry was, picked from its free-text kind / description (history icon tiles)
  food: ["M6.5 3v5.2a2.5 2.5 0 0 0 5 0V3", "M9 3v18", "M17.5 21V3c-2.2 1.3-3.3 4-3.3 7.2V14h3.3"],
  groceries: ["M3.8 9.5h16.4l-1.7 8.7a2 2 0 0 1-2 1.6H7.5a2 2 0 0 1-2-1.6z", "M8.2 9.5L12 4l3.8 5.5", "M9.6 13.2v3.4", "M14.4 13.2v3.4"],
  stay: ["M3 19.5V6", "M3 15.5h18v4", "M21 15.5v-3.2a3 3 0 0 0-3-3h-7v6.2", "M5.2 11.4a1.9 1.9 0 1 0 3.8 0 1.9 1.9 0 1 0-3.8 0"],
  transport: ["M5 16.5v-4.3l1.9-4.8A2 2 0 0 1 8.8 6h6.4a2 2 0 0 1 1.9 1.4l1.9 4.8v4.3", "M3.5 16.5h17", "M5.2 12.2h13.6", "M7 16.5v2.5", "M17 16.5v2.5", "M8 14.4h.01", "M16 14.4h.01"],
  flight: ["M12 2.8c.9 0 1.5.8 1.5 1.8v5.2l7.5 4.4v2l-7.5-2.2v4.3l2.3 1.7v1.6L12 20.6l-3.8 1V20l2.3-1.7V14L3 16.2v-2l7.5-4.4V4.6c0-1 .6-1.8 1.5-1.8z"],
  ticket: ["M3.5 7h17v3.2a1.9 1.9 0 0 0 0 3.6V17h-17v-3.2a1.9 1.9 0 0 0 0-3.6z", "M14.5 7.5v1.5", "M14.5 11.2v1.6", "M14.5 15v1.5"],
  payment: ["M4 8h13", "M13.5 4.5L17 8l-3.5 3.5", "M20 16H7", "M10.5 12.5L7 16l3.5 3.5"],
  cash: ["M2.8 6.8h18.4v10.4H2.8z", "M12 14.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 1 0 0 5.2z", "M6 10v4", "M18 10v4"],
  note: ["M4 4.8h16v11H9.5L5 19.5v-3.7H4z", "M8 9h8", "M8 12.2h5"],
  imported: ["M12 3.5v10", "M8 9.8l4 4 4-4", "M4 14.5v5h16v-5"],
  sport: ["M6.5 7v10", "M3.5 9.5v5", "M17.5 7v10", "M20.5 9.5v5", "M6.5 12h11"],
  health: ["M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z", "M12 8v8", "M8 12h8"],
  shopping: ["M5 8h14l-1 12H6z", "M9 8V6.5a3 3 0 0 1 6 0V8"],
  fees: ["M6 18L18 6", "M7.5 9.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z", "M16.5 18.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"],
  receipt: ["M6 3h12v18l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4L6 21z", "M9 8h6", "M9 11.5h6", "M9 15h3"],
};

export function icon(name: keyof typeof PATHS | string, cls = "icon"): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", cls);
  for (const d of PATHS[name] ?? []) {
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

// ------------------------------------------------------------------ the pencil: ticking off History (web/ticks.ts)

/** A tick as a pencil makes it: a short dip, a long stroke up and away. */
const PENCIL_TICK = "M4.6 12.9c1.4.8 2.7 2.2 3.8 4.2C10.8 11.6 14.6 7.4 19.8 4.6";

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/** The person's own mark: a pencil tick (pathLength 1, so CSS can draw it in). */
export function pencilTick(cls: string): SVGSVGElement {
  const svg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false", class: cls });
  svg.appendChild(svgEl("path", { d: PENCIL_TICK, pathLength: "1" }));
  return svg;
}

/** The quiet round target on a row not ticked off yet; the tick waits inside it, shown on hover and focus. */
export function tickTarget(): SVGSVGElement {
  const svg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false", class: "tick-svg" });
  // a halo of the card's paper keeps the ring apart from the kind tile it sits on
  svg.append(
    svgEl("circle", { cx: "12", cy: "12", r: "11.5", class: "tick-halo" }),
    svgEl("circle", { cx: "12", cy: "12", r: "8.25", class: "tick-ring" }),
    svgEl("path", { d: PENCIL_TICK, pathLength: "1", class: "tick-ghost", transform: "translate(3.6 3.6) scale(0.7)" }),
  );
  return svg;
}

/** "You've seen up to here": a pencil line drawn by hand across the list (stretched to any width, stroke unscaled). */
export function pencilLine(): SVGSVGElement {
  const svg = svgEl("svg", { viewBox: "0 0 240 8", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false", class: "seen-stroke" });
  // the stroke, and a fainter second pass of the same hand (graphite never draws one clean line)
  svg.append(
    svgEl("path", { d: "M1 4.6C28 3.2 52 5.4 86 4.1S150 3 184 4.4 226 5.1 239 3.6", "vector-effect": "non-scaling-stroke" }),
    svgEl("path", { d: "M4 5.4C40 4.5 72 3.7 112 4.8S192 5.3 236 4.1", "vector-effect": "non-scaling-stroke", class: "grain" }),
  );
  return svg;
}

// ------------------------------------------------------------------ brand

/** The cobalt header band: icon + "Chit" wordmark, an optional control on the right, optional content below. */
export function brandBar(right?: Kid, ...below: Kid[]): HTMLElement {
  return h(
    "header",
    "top",
    h(
      "div",
      "top-row",
      h(
        "a",
        { class: "brand", attrs: { href: "/", "aria-label": "Chit, start page" } },
        h("img", { class: "brand-icon", attrs: { src: "/icon.svg", alt: "", width: "30", height: "30" } }),
        h("span", "wordmark", "Chit"),
      ),
      right,
    ),
    ...below,
  );
}

/** A small state stamp (SIGNED, VOID, CASH): always a word, never colour alone. `calm` = the ink/cobalt tone, for
 * a good state (SIGNED on the verified badge) so it does not read like a warning. */
export function stamp(word: string, tone?: "calm"): HTMLElement {
  return h("span", tone ? `stamp ${tone}` : "stamp", word);
}

/**
 * A typed field as it goes into a signed event: trimmed (and for a note, line breaks made spaces), then checked by
 * the core's own text rule so the person reads the problem before any passkey prompt. Throws a plain Error.
 */
export function fieldText(raw: string, what: string, max: number, oneLine = false): string {
  const s = cleanInput(raw, oneLine);
  if (!s) throw new Error(`${what}: please type something.`);
  if (s.length > max) throw new Error(`${what} is too long: ${s.length} characters, at most ${max}.`);
  const problem = textProblem(s);
  if (problem) throw new Error(`${what} ${problem}. Retype it, or paste it as plain text.`);
  return s;
}

/** A person's or group's name: fieldText, and not shaped like a member id ("m2"), which the core refuses. */
export function nameText(raw: string, what: string): string {
  const s = fieldText(raw, what, 80);
  if (/^m[1-9][0-9]*$/.test(nameKey(s))) throw new Error(`${what} can't look like a member number (“${s}”). Add a letter or use the real name.`);
  return s;
}

// ------------------------------------------------------------------ copy / share

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // fall back to a hidden textarea
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.className = "offscreen";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function copyButton(text: () => string, label = "Copy link", cls = "btn primary big"): HTMLButtonElement {
  const b = h("button", { class: cls, attrs: { type: "button" } }, icon("copy"), h("span", null, label));
  const span = b.querySelector("span")!;
  b.addEventListener("click", async () => {
    const ok = await copyText(text());
    span.textContent = ok ? "Copied" : "Copy failed: select the text and copy it";
    b.classList.toggle("done", ok);
    window.setTimeout(() => {
      span.textContent = label;
      b.classList.remove("done");
    }, 2500);
  });
  return b;
}

/**
 * "Share": the phone's share sheet with one message, "<text>: <url>" (the link inside the text, so no app shows it
 * twice). Where there is no share sheet, or it fails, the same message is copied instead.
 */
export function shareButton(title: string, text: string, url: string): HTMLButtonElement {
  const message = `${text}: ${url}`;
  const label = h("span", null, "Share");
  const b = h("button", { class: "btn", attrs: { type: "button" } }, icon("share"), label);
  let timer = 0;
  b.addEventListener("click", async () => {
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title, text: message });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return; // the person closed the sheet
      }
    }
    const ok = await copyText(message);
    label.textContent = ok ? "Copied" : "Copy failed: select the link and copy it";
    b.classList.toggle("done", ok);
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      label.textContent = "Share";
      b.classList.remove("done");
    }, 2500);
  });
  return b;
}

// ------------------------------------------------------------------ status lines and busy buttons

/** A line under a button for progress and errors (announced to screen readers). */
export function statusLine(): HTMLParagraphElement {
  return h("p", { class: "status", attrs: { role: "status", "aria-live": "polite" } });
}

export function setStatus(el: HTMLElement, kind: "busy" | "error" | "ok" | "", text: string): void {
  el.className = `status${kind ? ` ${kind}` : ""}`;
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  replaceKids(el, kind === "busy" ? h("span", "spinner", "") : kind === "error" ? icon("warn", "icon sm") : null, text);
}

/** Run `fn` with the button disabled and progress shown in `status`. Errors land in `status` as plain text. */
export async function runBusy(
  btn: HTMLButtonElement,
  status: HTMLElement,
  fn: (step: (text: string) => void) => Promise<void>,
  errorText: (err: unknown) => string,
): Promise<boolean> {
  if (btn.disabled) return false;
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  try {
    setStatus(status, "", "");
    await fn((text) => setStatus(status, "busy", text));
    if (status.classList.contains("busy")) setStatus(status, "", "");
    return true;
  } catch (err) {
    setStatus(status, "error", errorText(err));
    return false;
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
  }
}

export function setLabel(btn: HTMLButtonElement, text: string): void {
  const span = btn.querySelector("span.label");
  if (span) span.textContent = text;
  else btn.textContent = text;
}

export function button(label: string, cls = "btn", iconName?: string): HTMLButtonElement {
  return h("button", { class: cls, attrs: { type: "button" } }, iconName ? icon(iconName) : null, h("span", "label", label));
}

// ------------------------------------------------------------------ shown-once link panels

export interface SecretPanelOpts {
  title: string;
  link: string;
  /** short lines, shown as a warning block */
  warning: string[];
  steps?: Kid[];
  share?: { title: string; text: string };
  onDone?: () => void;
  doneLabel?: string;
}

/** A secret link shown once: the link, a big Copy button, the warning, optional numbered steps. */
export function secretPanel(o: SecretPanelOpts): HTMLElement {
  const box = h("p", { class: "linkbox mono", attrs: { tabindex: "0" } }, o.link);
  const actions = h("div", "row gap", copyButton(() => o.link), o.share ? shareButton(o.share.title, o.share.text, o.link) : null);
  const panel = h(
    "section",
    { class: "panel secret", attrs: { "aria-label": o.title } },
    h("h3", "panel-title", icon("key"), h("span", null, o.title)),
    box,
    actions,
    h("div", "warnbox", ...o.warning.map((w) => h("p", null, w))),
    o.steps && o.steps.length ? h("ol", "steps", ...o.steps.map((s) => h("li", null, s))) : null,
  );
  const done = button(o.doneLabel ?? "Done, I saved it", "btn quiet");
  done.addEventListener("click", () => {
    if (!window.confirm("The link disappears from this page and can't be shown again. Did you copy it?")) return;
    panel.remove();
    o.onDone?.();
  });
  panel.appendChild(done);
  return panel;
}

/**
 * Adding a connector link, with Claude as the worked example (other assistants take the same link wherever they add a
 * custom connector); the last step is a first thing to say, as a chat bubble. The Group tab's "New connector link"
 * panel (the welcome has its own, shorter steps: web/welcome.ts).
 */
export function connectorSteps(): Kid[] {
  return [
    // the welcome's words (web/welcome.ts): the same path and name, no sign-in line
    h("span", null, h("b", null, "claude.ai"), " › ", h("b", null, "Customize"), " › ", h("b", null, "Connectors"), " › ", h("b", null, "Add custom connector"), ". No such button in the Claude app? Use claude.ai in a browser, once."),
    h("span", null, "Paste the link."),
    h("span", null, "Name it ", h("b", null, "Chit"), "."),
    h("span", null, "In a chat, try:", h("span", "bubble", "what do I owe?")),
  ];
}

/** Under the first button that uses a passkey. */
export const PASSKEY_LINE = "Your phone will ask for Face ID, fingerprint or screen lock: that is your key (a passkey).";

export const CONNECTOR_WARNING = [
  "Personal and secret: anyone with this link can add entries as you.",
  "Leaked? Revoke it under Group › My links, then make a new one.",
  "It is shown only once: this page doesn't keep it.",
];
