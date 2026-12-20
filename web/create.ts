// /new#<create key> (the server owner) or /new#code=<create code> (a friend the owner sent a "start your own group"
// link; the code works once), or bare /new with a field for the code: name the group and yourself -> passkey -> sign
// genesis (with a first session grant) -> the dashboard with its welcome.
import type { PasskeyRef, SignedEvent, State, UnsignedEvent } from "../src/core/types.ts";
import { applyEvent } from "../src/core/chain.ts";
import { b64, eventHash, sha256, utf8 } from "../src/core/codec.ts";
import { isCurrency } from "../src/core/currencies.ts";
import { ApiError, createGroup, getConfig, getEvents, maybeSaved, type CreateAuth, type LinkedDevice } from "./api.ts";
import { brandBar, button, h, icon, nameText, PASSKEY_LINE, replaceKids, runBusy, setLabel, statusLine } from "./dom.ts";
import { GroupData, describeError } from "./groupdata.ts";
import { addDays, dashboardUrl } from "./links.ts";
import { createPasskey, ED25519_MISSING, ed25519Supported, newEd25519Key, passkeyErrorMessage, passkeyProblem, randomB64, rememberLink, signWithPasskey } from "./passkey.ts";
import { mountDashboard } from "./dashboard.ts";
import { leadWithReuse, welcomePanel } from "./welcome.ts";
import { forgetGroup, loadGroup, myCurrency, rememberMyCurrency, saveGroup } from "./store.ts";
import { messageView } from "./home.ts";

const CODE_RE = /^[A-Za-z0-9_-]{22,128}$/;
/** codes this phone already used, with the group each made: reopening the link says so before any passkey */
const USED_CODES = "chit:used-create-codes";

/** A create code from what was pasted: the code itself, or a whole /new#code=… link. "" if it isn't one. */
function codeFrom(text: string): string {
  const t = text.trim();
  const m = /(?:^|[#&?])code=([^&\s]+)/.exec(t);
  const code = m ? decodeURIComponent(m[1]!) : t;
  return CODE_RE.test(code) ? code : "";
}

function usedCodes(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(USED_CODES) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** A short tag of a code (not the code, and not enough to rebuild it): the phone never keeps a used code itself. */
function codeTag(code: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < code.length; i++) h = Math.imul(h ^ code.charCodeAt(i), 0x01000193) >>> 0;
  return `t${h.toString(36)}`;
}

function rememberUsed(code: string, group: string): void {
  try {
    localStorage.setItem(USED_CODES, JSON.stringify({ ...usedCodes(), [codeTag(code)]: group }));
  } catch {
    // private mode: the server still refuses a second use
  }
}

const SESSION_DAYS = 90;
/** a signed genesis older than this is signed again (the server wants ts within 10 minutes) */
const RESIGN_MS = 8 * 60_000;

/** True when the server already holds this exact genesis (same group id, same first-event hash). */
async function alreadyCreated(group: string, viewKey: string, genesisHash: string): Promise<boolean> {
  try {
    const { events } = await getEvents(group, viewKey, 0);
    return !!events[0] && (await eventHash(events[0])) === genesisHash;
  } catch {
    return false;
  }
}

export async function renderCreate(root: HTMLElement, fragment: string): Promise<void> {
  // the fragment: "code=<code>" (a friend's link), the owner's create key, or nothing (the code goes in a field)
  const fromLink = fragment.startsWith("code=") ? codeFrom(fragment) : "";
  let createKey = fragment && !fragment.startsWith("code=") ? fragment : "";
  if (fragment.startsWith("code=") && !fromLink) {
    messageView(root, "This link to start a group is damaged", "Open the whole link exactly as you got it, or ask for it again.");
    return;
  }
  const usedFor = fromLink ? usedCodes()[codeTag(fromLink)] : undefined;
  if (usedFor) {
    const g = loadGroup(usedFor);
    messageView(
      root,
      "You already started a group with this link",
      "A link like this starts one group, once. To start another, ask for a new link.",
      false,
      g ? dashboardUrl(location.origin, usedFor, g.view_key) : undefined,
    );
    return;
  }
  const withCode = !createKey;
  const problem = passkeyProblem() ?? ((await ed25519Supported()) ? null : ED25519_MISSING);

  const groupIn = h("input", { class: "input", attrs: { id: "g-name", type: "text", maxlength: "80", placeholder: "Patagonia trip", autocomplete: "off" } });
  const meIn = h("input", { class: "input", attrs: { id: "me-name", type: "text", maxlength: "80", placeholder: "Ana", autocomplete: "given-name" } });
  // the group's main currency, signed into the genesis itself (no extra passkey prompt); only while the server takes
  // it (MAIN_CURRENCY_WRITES): hidden until /api/config says so. Starts with the person's own last choice on this
  // device; empty the first time (never guessed from the language or region).
  const curIn = h("input", {
    class: "input mc-in",
    // no placeholder: an empty field must not look like a currency picked for the person
    attrs: { id: "g-cur", type: "text", maxlength: "3", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", "aria-describedby": "g-cur-hint" },
  });
  curIn.value = myCurrency();
  curIn.addEventListener("input", () => {
    const v = curIn.value.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3);
    if (curIn.value !== v) curIn.value = v;
    curIn.removeAttribute("aria-invalid");
  });
  const curField = h(
    "div",
    { class: "field cur-field", attrs: { hidden: "" } },
    h("label", { attrs: { for: "g-cur" } }, h("span", null, "Main currency ", h("span", "opt", "(optional)"))),
    curIn,
    h("p", { class: "hint", attrs: { id: "g-cur-hint" } }, "The currency you want totals in. You can change it later."),
  );
  let curOn = false;
  // what the server allows: the main currency field now; LINK_REUSE for the welcome after Create group
  const config = getConfig();
  void config.then((c) => {
    curOn = c.main_currency;
    curField.hidden = !curOn;
  });
  // bare /new: the code (or its whole link) is pasted here
  const codeIn =
    withCode && !fromLink
      ? h("input", { class: "input mono", attrs: { id: "create-code", type: "text", placeholder: `${location.origin}/new#code=…`, autocomplete: "off", autocapitalize: "off", spellcheck: "false" } })
      : null;
  const status = statusLine();
  const btn = button("Create group", "btn primary big", "key");
  let codeUsed = "";

  // kept across retries so a failed step never makes a second passkey or a second group
  const ids = { group: randomB64(16), viewKey: randomB64(24) };
  let pk: PasskeyRef | null = null;
  let session: { seed: Uint8Array; pub: string } | null = null;
  type Sent = { event: SignedEvent; state: State; at: number };
  let signed: Sent | null = null;
  /** every one sent: with the answers lost, any of them may be the group */
  const sent: Sent[] = [];
  /** a try got no answer: the group may be there */
  let maybe = false;

  btn.addEventListener("click", () => {
    void runBusy(
      btn,
      status,
      async (step) => {
        // the code and the names are checked before any passkey is made
        let auth: CreateAuth;
        if (createKey) auth = { key: createKey };
        else {
          // the owner's whole link (/new#<create key>) pasted here works as if opened
          const own = /\/new#(?!code=)(\S{32,})$/.exec((codeIn?.value ?? "").trim());
          const code = own ? "" : fromLink || codeFrom(codeIn?.value ?? "");
          if (!code && !own) {
            codeIn?.setAttribute("aria-invalid", "true");
            codeIn?.focus();
            throw new Error("That isn't a code to start a group. Paste the whole link you were sent.");
          }
          codeIn?.removeAttribute("aria-invalid");
          if (own) createKey = decodeURIComponent(own[1]!);
          auth = own ? { key: createKey } : { code };
          codeUsed = code;
        }
        // trimmed and checked by the core's text rule
        const groupName = nameText(groupIn.value, "The group's name");
        const person = nameText(meIn.value, "Your name");
        groupIn.value = groupName;
        meIn.value = person;
        // optional; checked by the core's currency rule before any passkey
        const cur = curOn ? curIn.value.trim().toUpperCase() : "";
        if (cur) {
          try {
            if (!isCurrency(cur)) throw new Error("not a currency");
          } catch {
            curIn.setAttribute("aria-invalid", "true");
            curIn.focus();
            throw new Error("Main currency: type its 3-letter code, like USD, or leave it empty.");
          }
        }

        if (!pk) {
          step("Making your passkey…");
          try {
            pk = await createPasskey(person, groupName);
          } catch (err) {
            throw new Error(passkeyErrorMessage(err, "making your passkey"));
          }
          groupIn.disabled = true;
          meIn.disabled = true;
          curIn.disabled = true;
          if (codeIn) codeIn.disabled = true;
          setLabel(btn, "Sign the group with your passkey");
        }

        if (!signed || Date.now() - signed.at > RESIGN_MS) {
          session ??= await newEd25519Key();
          const ts = new Date().toISOString();
          const ev = {
            v: 1,
            group: ids.group,
            seq: 1,
            prev: "",
            ts,
            actor: "m1",
            type: "genesis",
            body: {
              name: groupName,
              origin: location.origin,
              rp_id: location.hostname,
              admin_name: person,
              passkey: pk,
              view_hash: b64(await sha256(utf8(ids.viewKey))),
              session: { key: session.pub, label: "Claude connector", expires: addDays(ts, SESSION_DAYS) },
              // left out when none is given: the genesis is then exactly as before
              ...(cur ? { main_currency: cur } : {}),
            },
          } as UnsignedEvent;
          step("Confirm with your passkey…");
          let ev2: SignedEvent;
          try {
            ev2 = await signWithPasskey(ev, pk.cred);
          } catch (err) {
            throw new Error(passkeyErrorMessage(err, "signing the group"));
          }
          step("Checking it on this phone…");
          let state: State;
          try {
            state = await applyEvent(null, ev2);
          } catch (err) {
            throw new Error(`This group can't be made: ${describeError(err)}`);
          }
          signed = { event: ev2, state, at: Date.now() };
          setLabel(btn, "Try again");
        }

        step("Creating the group…");
        let device: LinkedDevice | null = null;
        // noted before it goes: the key to the group is only here, and the answer may never come (a closed page)
        const mine = { view_key: ids.viewKey, name: groupName, me: { member: "m1", cred: pk.cred } };
        saveGroup(ids.group, { ...mine, starting: Date.now() });
        if (!sent.includes(signed)) sent.push(signed);
        try {
          device = await createGroup(auth, signed.event, ids.viewKey);
        } catch (err) {
          // a retry after an answer that got lost: the first try went through (409 duplicate; with a code, 401: the
          // code was used up by that very try). The group is there with this exact first entry: carry on.
          let lost = false;
          if (err instanceof ApiError && (err.status === 409 || err.status === 401)) {
            for (const s of sent) {
              if (!(await alreadyCreated(ids.group, ids.viewKey, s.state.head.hash))) continue;
              signed = s;
              lost = true;
              break;
            }
          }
          maybe ||= maybeSaved(err);
          if (!lost) {
            if (!maybe) forgetGroup(ids.group); // refused: there is no such group
            if (err instanceof ApiError && err.status === 401) {
              throw new Error(
                createKey
                  ? "The key in this create link is wrong. Ask for the right /new link."
                  : "This code doesn't work: it was used already, or it isn't complete. Ask for a new “start your own group” link. (Your own server's create key goes in the address: /new#your-key.)",
              );
            }
            if (err instanceof ApiError && err.status === 403) throw new Error("Making new groups is turned off on this server.");
            throw err;
          }
        }

        const data = new GroupData(ids.group, ids.viewKey);
        if (codeUsed) rememberUsed(codeUsed, ids.group);
        // the person's own currency, for their next new group on this device
        if (signed.state.mainCurrency) rememberMyCurrency(signed.state.mainCurrency);
        saveGroup(ids.group, { ...mine, ...(device ? { tick_link: { token: device.token, member: "m1", cred: pk.cred } } : {}) });
        // which link this phone made here (nothing secret), for the revoke question in other groups
        rememberLink(session!.pub, signed.state, ids.group, "m1");
        data.adoptAll([signed.event], signed.state, [signed.state.head.hash]);
        const url = dashboardUrl(location.origin, ids.group, ids.viewKey);
        history.replaceState(null, "", url.slice(location.origin.length));
        // a phone that knows another of this person's groups: the welcome leads with the link Claude already has
        const reuse = await leadWithReuse(config, ids.group);
        const welcome = welcomePanel({ name: person, group: groupName, seed: session!.seed, dashboard: url, admin: true, reuse });
        session = null;
        await mountDashboard(root, { data, welcome, preloaded: true });
        window.scrollTo(0, 0);
      },
      (err) => describeError(err),
    );
  });

  const fields = [
    codeIn ? h("label", { class: "field", attrs: { for: "create-code" } }, h("span", null, "Link or code"), codeIn) : null,
    h("label", { class: "field", attrs: { for: "g-name" } }, h("span", null, "Group name"), groupIn),
    h("label", { class: "field", attrs: { for: "me-name" } }, h("span", null, "Your name"), meIn),
    curField,
    btn,
    h("p", "hint", PASSKEY_LINE, " You confirm twice: once to make it, once to sign the group."),
    status,
  ];
  const warn = problem ? h("div", "banner bad", icon("warn"), h("p", null, problem)) : null;
  if (withCode) {
    // a friend's "start your own group" link: the same chit as an invite, on the same cobalt band
    const band = brandBar(undefined, fromLink ? h("p", "invite-from", "You got a link to") : null, h("h1", "invite-name", "Start your own group"));
    band.classList.add("invite-top");
    replaceKids(
      root,
      band,
      h(
        "div",
        "slip-wrap",
        h(
          "section",
          { class: "card form slip", attrs: { "aria-label": "Start your own group" } },
          h(
            "p",
            "slip-lede",
            fromLink
              ? "It starts one group, once. You set it up; then you invite the others. No account, no email."
              : "Paste the link or the code you were sent. It starts one group, once. No account, no email.",
          ),
          warn,
          ...fields,
        ),
      ),
      h("p", "muted center", "Got an invite to someone else's group instead? Open that link: it joins you there."),
    );
  } else {
    replaceKids(
      root,
      brandBar(),
      h("h1", null, "New group"),
      h("p", "lede", "Your phone makes a passkey for this group: that is your key. Nothing to remember."),
      warn,
      h("div", "card form", ...fields),
    );
  }
  if (problem) btn.disabled = true;
}
