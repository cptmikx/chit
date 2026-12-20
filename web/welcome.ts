// Shown once at the top of the dashboard right after creating or joining. Agent first: the person's Claude link with
// one Copy button, where to paste it, what to say first; adding by hand is one quiet line under it. The admin: "Invite
// someone" first (only their passkey can invite), then the same. A phone that knows the person is in another group
// (LINK_REUSE on, store.ts knownElsewhere) leads instead with the link Claude already has: the dashboard's paste form
// goes in (reuseSlot), and the new link folds away under it. Then the home screen tip; last, phone notifications
// (web/notify.ts, only when the server has them). No round + over it (dashboard.ts wireFab).
import { b64 } from "../src/core/codec.ts";
import { append, button, copyButton, h, icon, replaceKids, type Kid } from "./dom.ts";
import { connectorUrl } from "./links.ts";
import { notifyStep } from "./notify.ts";
import { knownElsewhere } from "./store.ts";

/** The dashboard listens for this on its root and opens its add form (the same as the phone's round + button). */
export const OPEN_ADD = "chit:add";
/** Sent from the welcome as it goes ("Done: hide these steps"): the round + may come back. */
export const WELCOME_GONE = "chit:welcome-gone";

/** The first thing to tell Claude, on the welcome. */
export const FIRST_SAY = "I paid 60 for dinner, split evenly";

/** A welcome that leads with the link Claude already has: the dashboard puts its paste form in (`fill`, at once, before
 * the page paints) and says when that link works here (`done`, with the form it was pasted into: this one, or the
 * Group tab's). */
export interface ReuseSlot {
  fill(form: HTMLElement, status: HTMLElement): void;
  done(from: HTMLElement): void;
}
const slots = new WeakMap<HTMLElement, ReuseSlot>();

/** The welcome's slot for the paste form, when it leads with reuse (null: it doesn't). */
export function reuseSlot(welcome: HTMLElement): ReuseSlot | null {
  return slots.get(welcome) ?? null;
}

/** Whether the welcome after create or join leads with the link Claude already has: the server takes it (LINK_REUSE)
 * and this phone knows the person is in another group (the Group tab's test, dashboard.ts offerReuse). The server's
 * answer is waited for a moment at most: none by then, the new link as usual. */
export async function leadWithReuse(config: Promise<{ link_reuse: boolean }>, group: string): Promise<boolean> {
  if (!knownElsewhere(group)) return false;
  const late = new Promise<boolean>((r) => window.setTimeout(() => r(false), 1500));
  return Promise.race([config.then((c) => c.link_reuse), late]);
}

function step(mark: Kid, title: string, ...body: Kid[]): HTMLElement {
  return h("li", null, mark, h("div", "w-step", h("p", "w-step-t", title), ...body));
}

export function welcomePanel(o: { name: string; group: string; seed: Uint8Array; dashboard: string; admin: boolean; reuse?: boolean }): HTMLElement {
  const wrap = h("section", { class: "welcome", attrs: { "aria-labelledby": "welcome-title" } });
  const link = connectorUrl(location.origin, b64(o.seed));
  // the link was copied, or the one Claude already has works here: hiding the welcome asks nothing
  let settled = false;

  let invite: HTMLElement | null = null;
  if (o.admin) {
    const b = button("Invite someone", "btn primary big", "arrow");
    b.addEventListener("click", () => {
      // the Group tab, then the cursor in "Their name" (the phone scrolls it into view)
      document.querySelector<HTMLElement>('.tabs [data-tab="group"]')?.click();
      const row = document.querySelector<HTMLDetailsElement>(".invite-row");
      if (row) row.open = true;
      document.getElementById("invite-name")?.focus();
    });
    invite = h("div", "first-acts", b);
  }

  // ---- the Claude link: copy it, paste it into Claude, say what you paid (the landing page's steps 2 and 3)
  const copy = copyButton(() => link, "Copy link", o.admin ? "btn big" : "btn primary big");
  copy.addEventListener("click", () => {
    settled = true;
  });
  const myLinks = h("button", { class: "linkish", attrs: { type: "button" } }, "Group › My links");
  myLinks.addEventListener("click", () => {
    document.querySelector<HTMLElement>('.tabs [data-tab="group"]')?.click();
    // the focus goes there too, so a keyboard or screen reader lands on My links
    const to = document.querySelector<HTMLElement>(".mine-sec h3");
    if (!to) return;
    to.tabIndex = -1;
    to.scrollIntoView({ block: "start" });
    to.focus({ preventScroll: true });
  });
  const talkTitle = h("h3", { class: "talk-title", attrs: { id: "talk-title" } }, "Log by talking to Claude");
  const talk = h(
    "section",
    { class: "card talk", attrs: { "aria-labelledby": "talk-title" } },
    talkTitle,
    h(
      "ol",
      // a list without markers is still a list to VoiceOver; the numbers are drawn, its items counted
      { class: "w-steps", attrs: { role: "list" } },
      step(
        h("span", { class: "num", attrs: { "aria-hidden": "true" } }, "1"),
        "Copy your Claude link",
        h("p", { class: "linkbox mono w-link", attrs: { tabindex: "0", "aria-label": "Your Claude link" } }, link),
        copy,
        h("p", "w-key", "Keep it to yourself: it works like a key."),
        h("p", "hint w-revoke", "Leaked? Revoke it in ", myLinks, "."),
      ),
      step(
        h("span", { class: "num", attrs: { "aria-hidden": "true" } }, "2"),
        "Paste it into Claude",
        h("p", "w-path", h("b", null, "claude.ai"), " › ", h("b", null, "Customize"), " › ", h("b", null, "Connectors"), " › ", h("b", null, "Add custom connector"), ". Name it ", h("b", null, "Chit"), "."),
        h("p", "hint", "No such button in the Claude app? Use claude.ai in a browser, once."),
      ),
      step(h("span", { class: "num ok", attrs: { "aria-hidden": "true" } }, icon("check")), "Done. Tell Claude what you paid:", h("span", "bubble", FIRST_SAY)),
    ),
  );
  const claude = h("div", "w-claude", talk);

  if (o.reuse) {
    let card: HTMLElement | null = null;
    slots.set(wrap, {
      fill(form, status) {
        if (card) return;
        card = h(
          "section",
          { class: "card talk w-reuse", attrs: { "aria-labelledby": "reuse-title" } },
          h("h3", { class: "talk-title", attrs: { id: "reuse-title" } }, "Already use Chit in Claude?"),
          h("p", "talk-lede", `Paste the link Claude already has. One Face ID, and Claude sees ${o.group} too.`),
          form,
          status,
        );
        // the new link stays one tap away, for another assistant: the same steps, folded
        talkTitle.remove();
        talk.removeAttribute("aria-labelledby");
        talk.querySelector(".w-link")?.setAttribute("aria-label", "Your new Claude link");
        copy.classList.remove("primary");
        replaceKids(claude, card, h("details", "w-more", h("summary", null, "Or make a new link for another assistant"), talk));
      },
      done(from) {
        if (!card) return;
        settled = true;
        // pasted here: the focus goes to what it says (its button is gone); on the Group tab it stays there
        const here = card.contains(from);
        const said = h("h3", { class: "talk-title w-done", attrs: { id: "reuse-title", tabindex: "-1" } }, icon("check"), h("span", null, `Done: Claude sees ${o.group} too.`));
        replaceKids(card, said, h("p", "w-say", "Tell it what you paid:"), h("span", "bubble", `${o.group}: ${FIRST_SAY}`));
        if (here) said.focus();
      },
    });
  }

  // ---- no assistant: the add form, as before (dashboard.ts opens it on OPEN_ADD)
  const byHand = h("button", { class: "linkish", attrs: { type: "button" } }, "Add an expense by hand");
  byHand.addEventListener("click", () => wrap.dispatchEvent(new CustomEvent(OPEN_ADD, { bubbles: true })));

  const hide = h("button", { class: "linkish small welcome-hide", attrs: { type: "button" } }, "Done: hide these steps");
  hide.addEventListener("click", () => {
    // leading with reuse, the link not shown again is the new one: the one Claude already has is not touched
    const ask = wrap.querySelector(".w-reuse")
      ?"Hide these steps? The new link isn't shown again. The link Claude already has keeps working, and you can make a new one any time under Group › My links."
      : "Hide these steps? Your Claude link isn't shown again. You can make a new one any time under Group › My links.";
    if (!settled && !window.confirm(ask)) return;
    wrap.dispatchEvent(new CustomEvent(WELCOME_GONE, { bubbles: true }));
    slots.delete(wrap);
    wrap.remove();
  });

  append(
    wrap,
    h("h2", { class: "welcome-title", attrs: { id: "welcome-title" } }, `Welcome, ${o.name}`),
    h("p", "lede", o.admin ? `${o.group} is set up. Next, invite the others. Only your passkey can invite: Claude can't.` : `You're in ${o.group}.`),
    invite,
    claude,
    h("p", "w-hand", "No assistant? ", byHand),
    h(
      "div",
      "card tip",
      h("p", "tip-title", "Keep this page: add it to your home screen."),
      h("p", "home-how", "iPhone: ", h("b", null, "Share → Add to Home Screen"), h("br"), "Android: ", h("b", null, "⋮ → Add to Home screen")),
      h("p", "muted", "This page's link lets anyone read the group. Keep it within the group."),
      copyButton(() => o.dashboard, "Copy this page's link", "btn"),
    ),
    notifyStep(o.dashboard, o.group, o.name),
    hide,
  );
  return wrap;
}
