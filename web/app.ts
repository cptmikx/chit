// Chit web app entry: picks the view from the path; keys come from the URL fragment (never sent to the server).
import { parseRoute } from "./links.ts";
import { h, replaceKids } from "./dom.ts";
import { GroupData } from "./groupdata.ts";
import { ED25519_MISSING, ed25519Supported } from "./passkey.ts";
import { loadGroup } from "./store.ts";
import { messageView, pasteLinkView, renderHome } from "./home.ts";
import { renderCreate } from "./create.ts";
import { renderJoin } from "./join.ts";
import { renderNamedJoin } from "./join-named.ts";
import { mountDashboard } from "./dashboard.ts";
import { renderStartTab } from "./tab.ts";
import { renderStartGroup } from "./group-start.ts";
import { renderUsage } from "./usage.ts";

async function boot(root: HTMLElement): Promise<void> {
  const r = parseRoute(location.pathname, location.hash);
  switch (r.kind) {
    case "home":
      renderHome(root);
      return;
    case "new":
      await renderCreate(root, r.createKey);
      return;
    case "join":
      await renderJoin(root, r);
      return;
    case "joinNamed":
      await renderNamedJoin(root, r);
      return;
    case "tab":
      await renderStartTab(root, r);
      return;
    case "startGroup":
      await renderStartGroup(root, r);
      return;
    case "stats":
      await renderUsage(root, r.key);
      return;
    case "group": {
      let viewKey = r.viewKey;
      if (!viewKey) {
        viewKey = loadGroup(r.group)?.view_key ?? "";
        if (!viewKey) {
          pasteLinkView(root);
          return;
        }
        history.replaceState(null, "", `/g/${r.group}#${viewKey}`);
      }
      if (!(await ed25519Supported())) {
        messageView(root, "This browser can't check the group", ED25519_MISSING);
        return;
      }
      const data = new GroupData(r.group, viewKey);
      data.opening = true; // the one read that may be counted as a page open (STATS_KEY), never by whom
      await mountDashboard(root, { data });
      return;
    }
    case "broken":
      messageView(root, "This link doesn't work", r.message);
      return;
    case "notfound":
      messageView(root, "Nothing here", "Check the link, or go to the start page.");
      return;
  }
}

const root = document.getElementById("app") ?? document.body.appendChild(h("main", { class: "wrap", attrs: { id: "app" } }));
// Pasting another Chit link into this tab only changes the fragment: start over with it.
window.addEventListener("hashchange", () => location.reload());
// Offline: a service worker keeps the app's own files so the page opens with no network (the records are already
// kept on this phone). Failing to register changes nothing else. Not from the usage counts' page: it is nobody's app.
if ("serviceWorker" in navigator && location.pathname !== "/stats") navigator.serviceWorker.register("/sw.js").catch(() => undefined);
boot(root).catch((err: unknown) => {
  replaceKids(root);
  messageView(root, "Something went wrong", err instanceof Error ? err.message : String(err), true);
});
