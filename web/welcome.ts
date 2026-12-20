// Shown once at the top of the dashboard right after creating or joining. First thing offered: add an expense (the
// admin: invite the others). Second, optional: log by talking, with the connector link (shown only here; a new one
// can be made any time under Group › My links, with the same steps). Then the home screen tip; last, phone
// notifications (web/notify.ts, only when the server has them).
import { b64 } from "../src/core/codec.ts";
import { CONNECTOR_WARNING, button, connectorSteps, copyButton, h, icon } from "./dom.ts";
import { connectorUrl } from "./links.ts";
import { notifyStep } from "./notify.ts";

/** The dashboard listens for this on its root and opens its add form (the same as the phone's round + button). */
export const OPEN_ADD = "chit:add";

export function welcomePanel(o: { name: string; group: string; seed: Uint8Array; dashboard: string; admin: boolean }): HTMLElement {
  const wrap = h("section", { class: "welcome", attrs: { "aria-labelledby": "welcome-title" } });
  const link = connectorUrl(location.origin, b64(o.seed));
  let copied = false;

  const addBtn = button("Add your first expense", o.admin ? "btn big" : "btn primary big", "plus");
  addBtn.classList.add("first-add");
  addBtn.addEventListener("click", () => wrap.dispatchEvent(new CustomEvent(OPEN_ADD, { bubbles: true })));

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
    invite = b;
  }

  // ---- log by talking (optional): the connector link, how to add it, what to say first
  const copy = copyButton(() => link, "Copy link", "btn");
  copy.addEventListener("click", () => {
    copied = true;
  });
  const talk = h(
    "section",
    { class: "card talk", attrs: { "aria-labelledby": "talk-title" } },
    h("h3", { class: "talk-title", attrs: { id: "talk-title" } }, icon("note"), h("span", null, "Log by talking"), h("span", "opt", "optional")),
    h("p", "talk-lede", h("b", null, "Connect your assistant (Claude, ChatGPT, …)"), " once, then just tell it what you paid. It adds the entry here."),
    h("p", "talk-l", "Your connector link"),
    h("p", { class: "linkbox mono", attrs: { tabindex: "0", "aria-label": "Your connector link" } }, link),
    h("div", "row gap talk-actions", copy),
    h("p", "talk-eg", "In Claude, for example:"),
    h("ol", "steps", ...connectorSteps().map((s) => h("li", null, s))),
    h("p", "hint", "No “Add custom connector” in the phone app? Add it on claude.ai in a browser."),
    h("div", "warnbox", ...CONNECTOR_WARNING.map((w) => h("p", null, w))),
  );

  const hide = h("button", { class: "linkish small welcome-hide", attrs: { type: "button" } }, "Done: hide these steps");
  hide.addEventListener("click", () => {
    if (!copied && !window.confirm("Hide these steps? Your connector link isn't shown again. You can make a new one any time under Group › My links.")) return;
    wrap.remove();
  });

  wrap.append(
    h("h2", { class: "welcome-title", attrs: { id: "welcome-title" } }, `Welcome, ${o.name}`),
    h(
      "p",
      "lede",
      o.admin
        ? `${o.group} is set up. Next, invite the others: “Invite someone” under Members on this page. Only your passkey can invite: Claude can't.`
        : `You're in ${o.group}.`,
    ),
    h("div", "first-acts", invite, addBtn),
    talk,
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
