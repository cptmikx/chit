// "/": a one-screen explainer (nothing secret is served), plus the groups this phone already knows.
// Also the plain message screen used for broken links.
import { brandBar, button, h, icon, replaceKids, stamp, type Kid } from "./dom.ts";
import { dashboardUrl } from "./links.ts";
import { listGroups } from "./store.ts";

export function renderHome(root: HTMLElement): void {
  const mine = listGroups();
  const steps: Array<[string, Kid]> = [
    ["One person makes a group", "and sends each friend a join link."],
    ["Everyone connects their own Claude", h("span", null, "and logs receipts by chat:", h("span", "bubble", "with tip 140k ARS, I had the empanadas, the rest is Ben and Cy"))],
    ["This page shows who owes whom", "per currency or in one, with every entry checked on your phone."],
  ];
  // someone who already has groups came for them: they go first, the explainer after. No groups yet: one quiet line
  // in that place says where a group comes from (a link someone sends).
  const groups = mine.length
      ? h(
          "section",
          "sec",
          h("h2", null, "Your groups"), h("p", "muted", "The ones this phone has opened."),
          h(
            "ul",
            "card grouplist",
            ...mine.map((g) =>
              h("li", null, h("a", { class: "grouplink", attrs: { href: dashboardUrl(location.origin, g.group, g.viewKey) } }, h("span", null, g.name), icon("arrow"))),
            ),
          ),
        )
      : h(
          "p",
          "home-first",
          "Got an invite link? Open it on this phone. A link to start your own group works the same way, or ",
          h("a", { attrs: { href: "/new" } }, "paste its code here"),
          ".",
        );
  replaceKids(
    root,
    brandBar(),
    groups,
    h("h1", "hero", "Tell your Claude what happened. It keeps the books."),
    h("p", "lede", "An agent-first expense splitter for a few friends on the road."),
    h("ol", "how", ...steps.map(([a, b], i) => h("li", null, h("span", "num", String(i + 1)), h("div", null, h("p", "how-a", a), h("p", "how-b", b))))),
    h(
      "div",
      "card trust",
      stamp("signed"),
      h("p", null, "Every entry is signed by a person's passkey or their Claude key. Nothing is edited or deleted: a fix is a new entry. Your phone re-checks all of it."),
    ),
    mine.length ? h("p", "muted center", "Got a link? Open it as you got it. No link? Ask the person who runs your group.") : null,
  );
}

/** A group page opened without its key (e.g. from the home screen): let the person paste their full link. */
export function pasteLinkView(root: HTMLElement): void {
  messageView(root, "This page needs your group link", "Paste the full link you were sent (or copied from this page before). It stays on this phone.");
  const input = h("input", { class: "input", attrs: { id: "paste-link", type: "url", placeholder: `${location.origin}/g/…#…`, autocomplete: "off" } });
  const status = h("p", { class: "status", attrs: { role: "status" } });
  const go = button("Open", "btn primary");
  go.addEventListener("click", () => {
    let u: URL;
    try {
      u = new URL(input.value.trim());
    } catch {
      status.className = "status error";
      status.textContent = "That isn't a link. Paste the whole thing, starting with https://";
      return;
    }
    if (u.origin !== location.origin || !/^\/(g|join)\//.test(u.pathname) || u.hash.length < 2) {
      status.className = "status error";
      status.textContent = "That isn't a full Chit group link (it needs the part after the #).";
      return;
    }
    location.replace(u.href);
  });
  root.querySelector(".message")?.appendChild(
    h("div", "card form", h("label", { class: "field", attrs: { for: "paste-link" } }, h("span", null, "Group link"), input), go, status),
  );
}

export function messageView(root: HTMLElement, title: string, text: string, retry = false, dashboard?: string): void {
  const actions: HTMLElement[] = [];
  if (retry) {
    const b = button("Try again", "btn primary");
    b.addEventListener("click", () => location.reload());
    actions.push(b);
  }
  if (dashboard) actions.push(h("a", { class: "btn", attrs: { href: dashboard } }, "Open the group"));
  replaceKids(
    root,
    brandBar(),
    h("div", "message", icon("warn", "icon big"), h("h1", null, title), h("p", "lede", text), actions.length ? h("div", "row gap", ...actions) : null),
  );
}
