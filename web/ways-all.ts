// "Ways to pay me" on the start page (PAY_TO_WRITES): one list, saved to every group and tab of the person's that they
// tick. Each one is its own record, so each gets its own `pay_to`, signed with the person's passkey there: one passkey
// check per place, one after the other, each on that record as it is right then (a fresh look first; nothing is signed
// when that look fails). What to tick and the words: web/pay-all.ts. The fields and checks are the Group tab's.
import type { PayWay, State, UnsignedEvent } from "../src/core/types.ts";
import { applyEvent } from "../src/core/chain.ts";
import { MAX_WAYS, PAY_PAIRS, checkWays, ibanCompact, revolutHandle, wayLabel, wayProblem, wayValue } from "../src/core/payto.ts";
import { StaleError, postEvent } from "./api.ts";
import { button, h, icon, replaceKids, setStatus, statusLine, type Kid } from "./dom.ts";
import { GroupData, describeError } from "./groupdata.ts";
import { cleanInput, laterIso } from "./links.ts";
import { passkeyErrorMessage, passkeyProblem, signWithPasskey } from "./passkey.ts";
import { picksFor, pickLine, placeOf, saveLine, sameWays, startWays, type Place } from "./pay-all.ts";
import { listAll } from "./store.ts";

/** "Base", "Ethereum": a network's name as people say it. */
const netName = (network: string) => network.charAt(0).toUpperCase() + network.slice(1);
/** What the fold says about a way, as the page says it: "IBAN: the check digits don't match". */
const wayText = (problem: string) => problem.replace(/^iban\b/, "IBAN").replace(/^bic\b/, "BIC").replace(/^revolut\b/, "Revolut").replace(/^name\b/, "Name");
/** The kinds the add form offers, in the Group tab's order: Revolut, IBAN, then every crypto pair. */
const WAY_KINDS: ReadonlyArray<{ id: string; label: string }> = [{ id: "revolut", label: "Revolut" }, { id: "iban", label: "IBAN" }, ...PAY_PAIRS.map((p) => ({ id: p.id, label: p.label }))];

type Known = ReturnType<typeof listAll>[number];
/** The person cancelled a passkey check (or let it time out): the ones after it aren't asked for. */
class Stopped extends Error {}
type Said = { kind: "busy" | "ok" | "error"; text: string };

/** Whether the start page offers it: the server takes the list, and this device knows the person somewhere. */
export function waysOffered(on: boolean): boolean {
  return on && listAll().some((g) => !!g.store.me);
}

/** The spot: a fold, opened from "#ways" (the Group tab's line links here); its places are looked at when it opens. */
export function waysSpot(): HTMLElement {
  const input = (id: string, o: Record<string, string> = {}) =>
    h("input", { class: "input pt-in", attrs: { id, type: "text", autocomplete: "off", autocapitalize: "off", spellcheck: "false", ...o } });
  const f = {
    handle: input("pt-handle", { placeholder: "@yourtag", maxlength: "60" }),
    iban: input("pt-iban", { placeholder: "DE89 3704 0044 0532 0130 00", maxlength: "50", autocapitalize: "characters" }),
    name: input("pt-name", { placeholder: "Name on the account", maxlength: "70", autocapitalize: "words", autocomplete: "name" }),
    bic: input("pt-bic", { placeholder: "Optional", maxlength: "11", autocapitalize: "characters" }),
    address: input("pt-address", { maxlength: "120" }),
    add: button("Add", "btn primary small pt-add"),
    save: button("Save with my passkey", "btn primary pt-save", "key"),
    addStatus: statusLine(),
    status: statusLine(),
  };
  const s = {
    loaded: false,
    loading: false,
    places: [] as Place[],
    known: new Map<string, Known>(),
    start: [] as PayWay[],
    draft: [] as PayWay[],
    /** boxes ticked or unticked by hand, by group */
    chosen: new Map<string, boolean>(),
    adding: false,
    kind: "revolut",
    saving: false,
    /** per place, while and after saving */
    said: new Map<string, Said>(),
  };
  const body = h("div", { class: "card pt-card ways-card", attrs: { id: "ways-body" } });
  const fold = h("details", { class: "fold ways-fold", attrs: { id: "ways" } }, h("summary", null, icon("key", "icon sm"), h("span", null, "Ways to pay me")), body);

  const load = async () => {
    if (s.loading) return;
    s.loading = true;
    setStatus(f.status, "busy", "Looking at your groups and tabs…");
    draw();
    const all = listAll().sort((a, b) => Number(!!a.store.tab) - Number(!!b.store.tab));
    const places: Place[] = [];
    for (let i = 0; i < all.length; i += 4) places.push(...(await Promise.all(all.slice(i, i + 4).map(look))));
    s.known = new Map(all.map((g) => [g.group, g]));
    s.places = places;
    if (!s.loaded) s.draft = (s.start = startWays(places)).map((w) => ({ ...w }));
    s.loaded = true;
    s.loading = false;
    if (f.status.classList.contains("busy")) setStatus(f.status, "", "");
    draw();
  };
  fold.addEventListener("toggle", () => {
    if (fold.open && !s.loaded) void load();
  });
  if (location.hash === "#ways") {
    fold.open = true;
    requestAnimationFrame(() => fold.scrollIntoView({ block: "start" }));
  }

  for (const el of [f.handle, f.iban, f.name, f.bic, f.address]) {
    el.addEventListener("input", () => {
      el.removeAttribute("aria-invalid");
      setStatus(f.addStatus, "", "");
    });
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        f.add.click();
      }
    });
  }
  /** a change of the list: what was said beside each place was about the one before */
  const edited = () => {
    s.said.clear();
    setStatus(f.status, "", "");
  };
  f.add.addEventListener("click", () => {
    if (s.saving) return;
    let way: PayWay;
    let field: HTMLInputElement;
    if (s.kind === "revolut") {
      way = { kind: "revolut", handle: revolutHandle(f.handle.value) };
      field = f.handle;
    } else if (s.kind === "iban") {
      const bic = ibanCompact(f.bic.value);
      way = { kind: "iban", iban: ibanCompact(f.iban.value), name: cleanInput(f.name.value, true), ...(bic ? { bic } : {}) };
      field = f.iban;
    } else {
      const pair = PAY_PAIRS.find((p) => p.id === s.kind)!;
      way = { kind: "crypto", network: pair.network, token: pair.token, address: f.address.value.trim() };
      field = f.address;
    }
    const problem = wayProblem(way);
    if (problem) {
      const bad = /^name\b/.test(problem) ? f.name : /^bic\b/.test(problem) ? f.bic : field;
      bad.setAttribute("aria-invalid", "true");
      setStatus(f.addStatus, "error", `${wayText(problem)}.`);
      bad.focus();
      return;
    }
    if (s.draft.length >= MAX_WAYS) {
      setStatus(f.addStatus, "error", `At most ${MAX_WAYS} ways.`);
      return;
    }
    try {
      checkWays([...s.draft, way]);
    } catch {
      setStatus(f.addStatus, "error", "That one is on the list already.");
      return;
    }
    s.draft.push(way);
    s.adding = false;
    for (const el of [f.handle, f.iban, f.name, f.bic, f.address]) el.value = "";
    setStatus(f.addStatus, "", "");
    edited();
    draw();
    body.querySelector<HTMLElement>(".ways-where input:not(:disabled)")?.focus();
  });
  f.save.addEventListener("click", () => void saveAll());

  /** One place, from its record as it is now. */
  async function look(g: Known): Promise<Place> {
    const data = new GroupData(g.group, g.viewKey);
    data.known = true;
    const at = { group: g.group, name: g.name, tab: !!g.store.tab };
    try {
      await data.loadAll();
    } catch {
      return placeOf(at, null, false, g.store.me ?? null);
    }
    return placeOf(at, data.offline ? null : data.state, data.ok, g.store.me ?? null);
  }

  /** Sign the list in one place, on its record as it is right now: "saved", or "same" when it has it already. */
  async function saveIn(p: Place, ways: PayWay[], step: (t: string) => void): Promise<"saved" | "same"> {
    const g = s.known.get(p.group);
    const me = g?.store.me;
    if (!g || !me) throw new Error("This device doesn't know you there any more.");
    step("Getting the latest entries…");
    const data = new GroupData(g.group, g.viewKey);
    data.known = true;
    await data.loadAll();
    // nothing is signed on an older copy
    if (data.offline || data.pullError || !data.state) throw new Error(`No answer from the server, so nothing was signed there. ${data.pullError ?? ""}`.trim());
    const st: State = data.state;
    const now = placeOf({ group: p.group, name: p.name, tab: p.tab }, st, data.ok, me);
    if (now.out) throw new Error(now.out);
    if (sameWays(now.ways, ways)) return "same";
    // set on another device since this list was drawn: never replaced unseen
    if (!sameWays(now.ways, p.ways)) throw new Error("Your ways there changed meanwhile, on another device. Look again, then save.");
    const ev = { v: 1, group: g.group, seq: st.head.seq + 1, prev: st.head.hash, ts: laterIso(new Date().toISOString(), st.head.ts), actor: me.member, type: "pay_to", body: { ways } } as UnsignedEvent;
    step("Confirm with your passkey…");
    let signed;
    try {
      signed = await signWithPasskey(ev, me.cred);
    } catch (err) {
      const name = err instanceof DOMException || err instanceof Error ? err.name : "";
      if (name === "NotAllowedError" || name === "AbortError") throw new Stopped("The passkey check was cancelled, so nothing was signed here.");
      throw new Error(passkeyErrorMessage(err, "signing"));
    }
    let next: State;
    try {
      next = await applyEvent(st, signed);
    } catch (err) {
      throw new Error(`This can't be recorded: ${describeError(err)}`);
    }
    step("Saving…");
    try {
      await data.send(signed, st, next, () => postEvent(g.group, g.viewKey, signed));
    } catch (err) {
      if (err instanceof StaleError) throw new Error("Something was added there while you were signing, so this one wasn't. Save again for it.");
      throw err;
    }
    return "saved";
  }

  async function saveAll(): Promise<void> {
    // a second tap while it saves does nothing
    if (s.saving || !s.loaded) return;
    const on = picksFor(s.places, s.draft, s.start, s.chosen).filter((p) => p.ticked);
    if (!on.length) return setStatus(f.status, "error", "Tick at least one group or tab.");
    const problem = passkeyProblem();
    if (problem) return setStatus(f.status, "error", problem);
    let ways: PayWay[];
    try {
      ways = checkWays(s.draft.map((w) => ({ ...w })));
    } catch (err) {
      return setStatus(f.status, "error", describeError(err));
    }
    s.saving = true;
    f.save.setAttribute("aria-busy", "true");
    s.said.clear();
    setStatus(f.status, "busy", `Saving to ${on.length === 1 ? "1 place" : `${on.length} places`}, one at a time…`);
    draw();
    const failed: string[] = [];
    let stopped = false;
    for (const p of on) {
      const say = (kind: Said["kind"], text: string) => {
        s.said.set(p.place.group, { kind, text });
        draw();
      };
      failed.push(p.place.name);
      // a cancelled passkey check stops the rest: nobody is asked again and again for what they turned down
      if (stopped) {
        say("error", "Not asked: you cancelled a passkey check before it.");
        continue;
      }
      try {
        const r = await saveIn(p.place, ways, (t) => say("busy", t));
        failed.pop();
        say("ok", r === "same" ? "Has these already." : "Saved.");
      } catch (err) {
        stopped = err instanceof Stopped;
        say("error", describeError(err));
      }
    }
    s.saving = false;
    f.save.removeAttribute("aria-busy");
    s.start = ways;
    s.chosen.clear();
    // what each record says now (the saved ones have the list); what was said beside each stays
    await load();
    const done = on.length - failed.length;
    if (!failed.length) setStatus(f.status, "ok", on.length === 1 ? "Saved there." : `Saved in all ${on.length}.`);
    else setStatus(f.status, "error", `${done ? `Saved in ${done}; ` : ""}not in ${failed.join(", ")}: why is said beside each.`);
    draw();
  }

  function draw(): void {
    if (!s.loaded) {
      replaceKids(body, h("p", "pt-sub", "One list for all your groups and tabs: tick where it goes. Everyone there sees it; only your passkey changes it."), f.status);
      return;
    }
    const busy = s.saving;
    const rows = s.draft.map((w, i) => {
      const remove = h("button", { class: "linkish small pt-remove", attrs: { type: "button", "aria-label": `Remove ${wayLabel(w)}` } }, "Remove");
      remove.disabled = busy;
      remove.addEventListener("click", () => {
        if (s.saving) return;
        s.draft.splice(i, 1);
        edited();
        draw();
        body.querySelector<HTMLElement>(".pt-remove, .pt-open")?.focus();
      });
      return h(
        "li",
        { class: "pt-way", attrs: { "data-kind": w.kind } },
        h("div", "pt-main", h("p", "pt-what", wayLabel(w)), h("p", "pt-val mono", w.kind === "crypto" ? w.address : wayValue(w)), w.kind === "iban" ? h("p", "pt-holder", w.name, w.bic ? ` · BIC ${w.bic}` : "") : null),
        remove,
      );
    });
    const list = rows.length ? h("ul", "pt-list", ...rows) : h("p", "pt-none", "None. Saved like this, it clears your ways where it goes.");
    let tail: Kid[];
    if (s.adding) tail = [addBox()];
    else {
      const open = button("Add a way", "btn small pt-open", "plus");
      open.disabled = busy || s.draft.length >= MAX_WAYS;
      open.addEventListener("click", () => {
        s.adding = true;
        setStatus(f.addStatus, "", "");
        draw();
        body.querySelector<HTMLElement>(`.pt-kind[aria-pressed="true"]`)?.focus();
      });
      tail = [open, s.draft.length >= MAX_WAYS ? h("p", "hint", `At most ${MAX_WAYS}.`) : null];
    }
    const picks = picksFor(s.places, s.draft, s.start, s.chosen);
    const where = picks.map((p, i) => {
      const id = `ways-at-${i}`;
      const box = h("input", { attrs: { type: "checkbox", id, "data-g": p.place.group } });
      box.checked = p.ticked;
      box.disabled = busy || !p.can;
      box.addEventListener("change", () => {
        s.chosen.set(p.place.group, box.checked);
        setStatus(f.status, "", "");
        draw();
        body.querySelector<HTMLElement>(`#${id}`)?.focus();
      });
      const said = s.said.get(p.place.group);
      const line = h("p", { class: `ways-line${said ? ` status ${said.kind}` : ""}`, attrs: { id: `${id}-l` } }, said?.kind === "busy" ? h("span", "spinner", "") : said?.kind === "error" ? icon("warn", "icon sm") : null, said?.text ?? pickLine(p));
      box.setAttribute("aria-describedby", line.id);
      const replace = p.kind === "other" && !p.ticked && !busy ? h("button", { class: "linkish small ways-replace", attrs: { type: "button", "aria-label": `Replace them in ${p.place.name}` } }, "Replace") : null;
      replace?.addEventListener("click", () => {
        s.chosen.set(p.place.group, true);
        draw();
        body.querySelector<HTMLElement>(`#${id}`)?.focus();
      });
      return h(
        "li",
        { class: `ways-at ${p.kind}`, attrs: { "data-g": p.place.group } },
        h("label", { class: "check ways-check", attrs: { for: id } }, box, h("span", "ways-name", p.place.name, p.place.tab ? h("span", "ways-tab", " · tab") : null)),
        h("div", "ways-sub", line, replace),
      );
    });
    const say = saveLine(picks);
    f.save.disabled = busy;
    replaceKids(
      body,
      h("p", "pt-sub", "One list for all your groups and tabs: tick where it goes. Everyone there sees it; only your passkey changes it."),
      list,
      ...tail,
      h("h3", { class: "ways-h", attrs: { id: "ways-where-h" } }, "Save it to"),
      where.length ? h("ul", { class: "ways-where", attrs: { "aria-labelledby": "ways-where-h" } }, ...where) : h("p", "pt-none", "No groups or tabs on this device yet."),
      h("p", { class: "ways-say", attrs: { id: "ways-say", "aria-live": "polite" } }, say),
      // Save only with somewhere to save to
      say || busy ? h("div", "pt-btns", f.save) : null,
      f.status,
    );
    f.save.setAttribute("aria-describedby", "ways-say");
  }

  /** "Add a way": the kind, its fields, Add and Cancel (the Group tab's). */
  function addBox(): HTMLElement {
    const kinds = WAY_KINDS.map((k) => {
      const b = h("button", { class: "pt-kind", attrs: { type: "button", "data-kind": k.id, "aria-pressed": String(s.kind === k.id) } }, k.label);
      b.addEventListener("click", () => {
        s.kind = k.id;
        setStatus(f.addStatus, "", "");
        draw();
        body.querySelector<HTMLElement>(`.pt-kind[data-kind="${CSS.escape(k.id)}"]`)?.focus();
      });
      return b;
    });
    const field = (label: string, el: HTMLInputElement, hint?: string) => h("label", { class: "field pt-field", attrs: { for: el.id } }, h("span", null, label), el, hint ? h("span", "hint", hint) : null);
    const pair = PAY_PAIRS.find((p) => p.id === s.kind);
    let fields: Kid[];
    if (s.kind === "revolut") fields = [field("Revolut tag", f.handle, "Your @tag, from your Revolut profile.")];
    else if (s.kind === "iban") fields = [field("IBAN", f.iban), field("Account holder", f.name), field("BIC (optional)", f.bic)];
    else {
      f.address.placeholder = pair?.network === "solana" ? "Your Solana address" : "0x…";
      fields = [field(`Address on ${netName(pair?.network ?? "")}`, f.address, `Only ${pair?.label ?? ""}: money sent on another network can be lost.`)];
    }
    const cancel = button("Cancel", "btn small quiet");
    cancel.addEventListener("click", () => {
      s.adding = false;
      setStatus(f.addStatus, "", "");
      draw();
      body.querySelector<HTMLElement>(".pt-open")?.focus();
    });
    return h(
      "div",
      { class: "pt-add-box", attrs: { role: "group", "aria-label": "Add a way to pay you" } },
      h("div", { class: "pt-kinds", attrs: { role: "group", "aria-label": "Kind" } }, ...kinds),
      ...fields,
      h("div", "pt-add-btns", f.add, cancel),
      f.addStatus,
    );
  }

  draw();
  if (fold.open) void load();
  return h("section", "sec home-ways", fold);
}
