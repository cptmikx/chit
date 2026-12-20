// "Ways to pay me" on the start page (PAY_TO_WRITES): one list, saved to every group and tab of the person's that they
// tick. Each one is its own record, so each gets its own `pay_to`, signed with the person's passkey there: one passkey
// check per place, one after the other, each on that record as it is right then (a fresh look first, and the server's
// head asked again; nothing is signed when either fails, nor when who this device is there changed meanwhile). What to
// tick and the words: web/pay-all.ts. The fields and checks are the Group tab's.
import type { PayWay, State, UnsignedEvent } from "../src/core/types.ts";
import { applyEvent } from "../src/core/chain.ts";
import { MAX_WAYS, PAY_PAIRS, checkWays, ibanCompact, revolutHandle, wayLabel, wayProblem, wayValue } from "../src/core/payto.ts";
import { StaleError, getEvents, postEvent } from "./api.ts";
import { button, h, icon, replaceKids, setStatus, statusLine, type Kid } from "./dom.ts";
import { GroupData, describeError } from "./groupdata.ts";
import { cleanInput, laterIso } from "./links.ts";
import { passkeyErrorMessage, passkeyProblem, signWithPasskey } from "./passkey.ts";
import { alsoNamed, doneLine, picksFor, pickLine, placeOf, saveLine, settleUnsure, startWays, sameWays, type Chosen, type Outcome, type Place } from "./pay-all.ts";
import { listAll, loadGroup } from "./store.ts";

/** "Base", "Ethereum": a network's name as people say it. */
const netName = (network: string) => network.charAt(0).toUpperCase() + network.slice(1);
/** What the fold says about a way, as the page says it: "IBAN: the check digits don't match". */
const wayText = (problem: string) => problem.replace(/^iban\b/, "IBAN").replace(/^bic\b/, "BIC").replace(/^revolut\b/, "Revolut").replace(/^name\b/, "Name");
/** The kinds the add form offers, in the Group tab's order: Revolut, IBAN, then every crypto pair. */
const WAY_KINDS: ReadonlyArray<{ id: string; label: string }> = [{ id: "revolut", label: "Revolut" }, { id: "iban", label: "IBAN" }, ...PAY_PAIRS.map((p) => ({ id: p.id, label: p.label }))];

type Known = ReturnType<typeof listAll>[number];
/** The person cancelled a passkey check, or let it time out: the ones after it aren't asked for. */
class Stopped extends Error {}
/** Signed and sent, but the answer was lost and the record couldn't be asked: it may be in there (`sent`: where, and
 * its hash, to look for it later). */
class Unconfirmed extends Error {
  sent: { seq: number; hash: string };
  constructor(message: string, sent: { seq: number; hash: string }) {
    super(message);
    this.sent = sent;
  }
}
type Said = { kind: "busy" | "ok" | "error"; text: string };

/** Who this device is in each record it knows: when it changes (signed in or out, here or in another window), the
 * list is looked at again. */
const who = () =>
  listAll()
    .map((g) => `${g.group} ${g.viewKey} ${g.store.me?.member ?? ""} ${g.store.me?.cred ?? ""}`)
    .join("\n");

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
    /** who this device was in each record when the list was looked at */
    who: "",
    /** the person's own lists: the one the form started from, and each saved from it since */
    mine: [] as PayWay[][],
    draft: [] as PayWay[],
    /** boxes ticked or unticked by hand, by group, with the ways the place had then; kept across saves and looks */
    chosen: new Map<string, Chosen>(),
    adding: false,
    kind: "revolut",
    /** from the tap until the records were looked at again afterwards */
    saving: false,
    /** per place, while and after saving */
    said: new Map<string, Said>(),
  };
  // drawn anew on each change; the status line and what a screen reader is told stay the same elements
  const inner = h("div", "ways-in");
  const live = h("p", { class: "sr", attrs: { role: "status", "aria-live": "polite" } });
  const body = h("div", { class: "card pt-card ways-card", attrs: { id: "ways-body" } }, inner, f.status, live);
  const fold = h("details", { class: "fold ways-fold", attrs: { id: "ways" } }, h("summary", null, icon("key", "icon sm"), h("span", null, "Ways to pay me")), body);

  const load = async () => {
    if (s.loading) return;
    s.loading = true;
    if (!s.saving) setStatus(f.status, "busy", "Looking at your groups and tabs…");
    draw();
    s.who = who();
    const all = listAll().sort((a, b) => Number(!!a.store.tab) - Number(!!b.store.tab));
    const looked: Array<{ place: Place; known: Known | null }> = [];
    for (let i = 0; i < all.length; i += 4) looked.push(...(await Promise.all(all.slice(i, i + 4).map(look))));
    const places = looked.map((x) => x.place);
    s.known = new Map(looked.flatMap((x) => (x.known ? [[x.known.group, x.known] as const] : [])));
    s.places = places;
    if (!s.loaded) {
      const start = startWays(places);
      s.mine = [start];
      s.draft = start.map((w) => ({ ...w }));
    }
    s.loaded = true;
    s.loading = false;
    if (!s.saving && f.status.classList.contains("busy")) setStatus(f.status, "", "");
    if (restarted) setStatus(f.status, "", "Who you are on this device changed, so the list starts again from your records.");
    restarted = false;
    draw();
    recheck();
  };
  let restarted = false;
  /** What was typed, ticked and said was for who this device was before: it all starts again from the records. */
  const reset = () => {
    s.loaded = false;
    s.adding = false;
    s.mine = [];
    s.draft = [];
    s.chosen.clear();
    s.said.clear();
  };
  /** Signed in or out somewhere meanwhile (here or in another window). */
  const recheck = () => {
    if (!s.loaded || s.saving || s.loading || who() === s.who) return;
    reset();
    restarted = true;
    void load();
  };
  window.addEventListener("storage", recheck);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && recheck());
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
    inner.querySelector<HTMLElement>(".ways-where input:not(:disabled)")?.focus();
  });
  f.save.addEventListener("click", () => void saveAll());

  /** One place, from its record as it is now, and who this device is there. That is read again right before (another
   * window may have signed out meanwhile); a record it has no one in isn't asked for: nothing can be saved there from
   * here, and its key stays on this device. */
  async function look(g: Known): Promise<{ place: Place; known: Known | null }> {
    const at = { group: g.group, name: g.name, tab: !!g.store.tab };
    const store = loadGroup(g.group);
    const me = store?.me ?? null;
    if (!store || !me) return { place: placeOf(at, null, false, null), known: null };
    const known: Known = { ...g, viewKey: store.view_key, store };
    const data = new GroupData(g.group, store.view_key);
    data.known = true;
    try {
      await data.loadAll();
    } catch {
      return { place: placeOf(at, null, false, me), known };
    }
    return { place: placeOf(at, data.offline ? null : data.state, data.ok, me), known };
  }

  /** A write whose answer was lost, held against its record looked at again; null: it couldn't be (nor where this
   * device has no one any more). */
  async function settle(group: string, sent: { seq: number; hash: string }, ways: PayWay[]): Promise<"saved" | "has" | "failed" | null> {
    const g = loadGroup(group);
    if (!g?.me) return null;
    const data = new GroupData(group, g.view_key);
    data.known = true;
    try {
      await data.loadAll();
    } catch {
      return null;
    }
    if (data.offline || !data.ok || !data.state) return null;
    const m = data.state.members.find((x) => x.id === g.me!.member);
    return settleUnsure(sent, data.hashes, m?.pay_to?.ways ?? [], ways);
  }

  /** Sign the list in one place, on its record as it is right now: "saved", or "same" when it has it already. */
  async function saveIn(p: Place, ways: PayWay[], step: (t: string) => void): Promise<"saved" | "same"> {
    const was = s.known.get(p.group);
    // who this device is there, read again: the one the list was drawn for, or nothing is signed (or, once signed,
    // sent)
    const still = (signed = false) => {
      const now = loadGroup(p.group);
      const me = was?.store.me;
      if (!was || !me || !now?.me || now.view_key !== was.viewKey || now.me.member !== me.member || now.me.cred !== me.cred) {
        throw new Error(signed ? "Who you are there changed on this device while you were signing, so nothing was sent there." : "Who you are there changed on this device meanwhile, so nothing was signed. Look again.");
      }
      return now.me;
    };
    const me = still();
    const viewKey = was!.viewKey;
    step("Getting the latest entries…");
    const data = new GroupData(p.group, viewKey);
    data.known = true;
    await data.loadAll();
    // nothing is signed on an older copy
    if (data.offline || data.pullError || !data.state) throw new Error(`No answer from the server, so nothing was signed there. ${data.pullError ?? ""}`.trim());
    const st: State = data.state;
    const now = placeOf({ group: p.group, name: p.name, tab: p.tab }, st, data.ok, me);
    if (now.out) throw new Error(now.out);
    if (sameWays(now.ways, ways)) return "same";
    // set on another device since this list was drawn: never replaced unseen
    if (!sameWays(now.ways, p.ways)) throw new Error("Changed on another device meanwhile, so nothing was signed there.");
    // the server's record still ends where the checked one does, and no other window of this browser saw more
    const tip = await getEvents(p.group, viewKey, st.head.seq).catch(() => null);
    if (!tip) throw new Error("No answer from the server, so nothing was signed there.");
    const kept = loadGroup(p.group)?.head;
    if (!tip.head || tip.events.length || tip.head.seq !== st.head.seq || tip.head.hash !== st.head.hash || (kept && (kept.seq > st.head.seq || (kept.seq === st.head.seq && kept.hash !== st.head.hash)))) {
      throw new Error("Something was added there just now, so nothing was signed. Save again for it.");
    }
    still();
    const ev = { v: 1, group: p.group, seq: st.head.seq + 1, prev: st.head.hash, ts: laterIso(new Date().toISOString(), st.head.ts), actor: me.member, type: "pay_to", body: { ways } } as UnsignedEvent;
    step("Confirm with your passkey…");
    let signed;
    try {
      signed = await signWithPasskey(ev, me.cred);
    } catch (err) {
      const name = err instanceof DOMException || err instanceof Error ? err.name : "";
      // a cancel and a timeout look the same to the page
      if (name === "NotAllowedError" || name === "AbortError") throw new Stopped("The passkey check was cancelled or timed out, so nothing was signed here.");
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
      // the prompt can stay open a while: still the same person here, right before it is sent
      await data.send(signed, st, next, () => {
        still(true);
        return postEvent(p.group, viewKey, signed);
      });
    } catch (err) {
      if (err instanceof StaleError) throw new Error("Something was added there while you were signing, so this one wasn't. Save again for it.");
      // the answer lost, and the record couldn't be asked after it
      if (data.pullError && data.unsure.some((u) => u.event === signed)) throw new Unconfirmed(describeError(err), { seq: signed.seq, hash: next.head.hash });
      throw err;
    }
    return "saved";
  }

  async function saveAll(): Promise<void> {
    // a second tap while it saves (or looks again after) does nothing; a way half typed is added or cancelled first
    if (s.saving || s.loading || !s.loaded || s.adding) return;
    // signed in or out somewhere since the list was drawn: it starts again first
    if (who() !== s.who) return recheck();
    const was = s.who;
    const on = picksFor(s.places, s.draft, s.mine, s.chosen).filter((p) => p.ticked);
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
    const done: Array<{ place: Place; outcome: Outcome; sent?: { seq: number; hash: string } }> = [];
    let stopped = false;
    for (const p of on) {
      const say = (kind: Said["kind"], text: string) => {
        s.said.set(p.place.group, { kind, text });
        live.textContent = `${p.place.tab ? `Your tab with ${p.place.name}` : p.place.name}: ${text}`;
        draw();
      };
      // a cancelled passkey check stops the rest: nobody is asked again and again for what they turned down
      if (stopped) {
        done.push({ place: p.place, outcome: "skipped" });
        say("error", "Not asked: a passkey check before it was cancelled or timed out.");
        continue;
      }
      try {
        const r = await saveIn(p.place, ways, (t) => say("busy", t));
        done.push({ place: p.place, outcome: r });
        say("ok", r === "same" ? "Had these already: nothing to sign." : "Saved.");
      } catch (err) {
        stopped = err instanceof Stopped;
        done.push(err instanceof Unconfirmed ? { place: p.place, outcome: "unsure", sent: err.sent } : { place: p.place, outcome: "failed" });
        say("error", describeError(err));
      }
    }
    // who this device is changed while saving: nothing typed, ticked or said is carried over to whoever it is now
    const moved = who() !== was;
    if (moved) reset();
    // a box ticked by hand counted for this save: where it was saved, the next list ticks it as the person's own
    else for (const d of done) if ((d.outcome === "saved" || d.outcome === "same") && s.chosen.get(d.place.group)?.on) s.chosen.delete(d.place.group);
    // still saving while each record is looked at again (what each says now stands beside what was said)
    await load();
    // one whose answer was lost: saved only when its own entry is in the record
    for (const d of done) {
      if (d.outcome !== "unsure" || !d.sent) continue;
      const r = await settle(d.place.group, d.sent, ways);
      if (!r) continue;
      d.outcome = r;
      if (moved) continue;
      s.said.set(
        d.place.group,
        r === "saved" ? { kind: "ok", text: "Saved: the record has it." } : r === "has" ? { kind: "ok", text: "Has them now (maybe from another device)." } : { kind: "error", text: "Not saved: the answer was lost, and the record doesn't have it. Save again for it." },
      );
    }
    if (!moved && done.some((d) => d.outcome === "saved" || d.outcome === "same")) s.mine.push(ways);
    s.saving = false;
    f.save.removeAttribute("aria-busy");
    const line = doneLine(done);
    setStatus(f.status, line.ok && !moved ? "ok" : "error", moved ? `${line.text} Who you are on this device changed meanwhile, so the list starts again from your records.` : line.text);
    live.textContent = "";
    draw();
    // Save gone with nothing left to save (and the focus with it): the outcome is where it goes
    if (!document.activeElement || document.activeElement === document.body) {
      f.status.tabIndex = -1;
      f.status.focus({ preventScroll: true });
    }
    // signed in or out during the last look
    recheck();
  }

  function draw(): void {
    const active = document.activeElement instanceof HTMLElement && inner.contains(document.activeElement) ? document.activeElement : null;
    drawInner();
    // the same control again (or the one with its id): focus isn't lost to a redraw
    if (active && !inner.contains(document.activeElement)) {
      const back = active.isConnected ? active : active.id ? inner.querySelector<HTMLElement>(`#${CSS.escape(active.id)}`) : null;
      back?.focus({ preventScroll: true });
    }
  }

  function drawInner(): void {
    if (!s.loaded) {
      replaceKids(inner, h("p", "pt-sub", "One list for all your groups and tabs: tick where it goes. Everyone there sees it; only your passkey changes it."));
      return;
    }
    const busy = s.saving;
    const rows = s.draft.map((w, i) => {
      const value = w.kind === "crypto" ? w.address : wayValue(w);
      const remove = h("button", { class: "linkish small pt-remove", attrs: { type: "button", id: `ways-rm-${i}`, "aria-label": `Remove ${wayLabel(w)} ${value}` } }, "Remove");
      remove.disabled = busy;
      remove.addEventListener("click", () => {
        if (s.saving) return;
        s.draft.splice(i, 1);
        edited();
        draw();
        inner.querySelector<HTMLElement>(".pt-remove, .pt-open")?.focus();
      });
      return h(
        "li",
        { class: "pt-way", attrs: { "data-kind": w.kind } },
        h("div", "pt-main", h("p", "pt-what", wayLabel(w)), h("p", "pt-val mono", value), w.kind === "iban" ? h("p", "pt-holder", w.name, w.bic ? ` · BIC ${w.bic}` : "") : null),
        remove,
      );
    });
    const list = rows.length ? h("ul", "pt-list", ...rows) : h("p", "pt-none", "None. Saved like this, it clears your ways where it goes.");
    let tail: Kid[];
    if (s.adding) tail = [addBox()];
    else {
      const open = button("Add a way", "btn small pt-open", "plus");
      open.id = "ways-open";
      open.disabled = busy || s.draft.length >= MAX_WAYS;
      open.addEventListener("click", () => {
        s.adding = true;
        setStatus(f.addStatus, "", "");
        draw();
        inner.querySelector<HTMLElement>(`.pt-kind[aria-pressed="true"]`)?.focus();
      });
      tail = [open, s.draft.length >= MAX_WAYS ? h("p", "hint", `At most ${MAX_WAYS}.`) : null];
    }
    const picks = picksFor(s.places, s.draft, s.mine, s.chosen);
    const where = picks.map((p, i) => {
      const id = `ways-at-${i}`;
      const box = h("input", { attrs: { type: "checkbox", id, "data-g": p.place.group } });
      box.checked = p.ticked;
      box.disabled = busy || !p.can;
      box.addEventListener("change", () => {
        s.chosen.set(p.place.group, { on: box.checked, ways: p.place.ways });
        setStatus(f.status, "", "");
        draw();
        inner.querySelector<HTMLElement>(`#${id}`)?.focus();
      });
      const said = s.said.get(p.place.group);
      const line = h("p", { class: `ways-line${said ? ` status ${said.kind}` : ""}`, attrs: { id: `${id}-l` } }, said?.kind === "busy" ? h("span", "spinner", "") : said?.kind === "error" ? icon("warn", "icon sm") : null, said?.text ?? pickLine(p));
      // what its record says now as well: after it wasn't saved, or when the record says other than "has these"
      const now = said && said.kind !== "busy" && !busy && (said.kind === "error" || p.kind !== "same") ? h("p", { class: "ways-line", attrs: { id: `${id}-n` } }, pickLine(p)) : null;
      box.setAttribute("aria-describedby", now ? `${line.id} ${now.id}` : line.id);
      const also = alsoNamed(p.place, s.places);
      const label = p.place.tab ? `your tab with ${p.place.name}` : p.place.name;
      const replace =
        p.kind === "other" && !p.ticked && !busy
          ? h("button", { class: "linkish small ways-replace", attrs: { type: "button", id: `${id}-r`, "aria-label": p.place.ways.length ? `Replace them in ${label}` : `Add them in ${label}` } }, p.place.ways.length ? "Replace" : "Add there")
          : null;
      replace?.addEventListener("click", () => {
        s.chosen.set(p.place.group, { on: true, ways: p.place.ways });
        draw();
        inner.querySelector<HTMLElement>(`#${id}`)?.focus();
      });
      return h(
        "li",
        { class: `ways-at ${p.kind}`, attrs: { "data-g": p.place.group } },
        h("label", { class: "check ways-check", attrs: { for: id } }, box, h("span", "ways-name", p.place.name, p.place.tab ? h("span", "ways-tab", " · tab") : null, also ? h("span", "ways-tab ways-also", ` · ${also}`) : null)),
        h("div", "ways-sub", line, now, replace),
      );
    });
    // with a way half typed, Save waits: Add it or Cancel first (an emptied list is never signed by a slip)
    const say = s.adding && !busy && saveLine(picks, s.draft) ? "Add this way or cancel it, then save." : saveLine(picks, s.draft);
    const canSave = busy || (!s.adding && !!say);
    f.save.disabled = busy;
    replaceKids(
      inner,
      h("p", "pt-sub", "One list for all your groups and tabs: tick where it goes. Everyone there sees it; only your passkey changes it."),
      list,
      ...tail,
      h("h3", { class: "ways-h", attrs: { id: "ways-where-h" } }, "Save it to"),
      where.length ? h("ul", { class: "ways-where", attrs: { "aria-labelledby": "ways-where-h" } }, ...where) : h("p", "pt-none", "No groups or tabs on this device yet."),
      h("p", { class: "ways-say", attrs: { id: "ways-say" } }, say),
      // Save only with somewhere to save to
      canSave ? h("div", "pt-btns", f.save) : null,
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
        inner.querySelector<HTMLElement>(`.pt-kind[data-kind="${CSS.escape(k.id)}"]`)?.focus();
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
      inner.querySelector<HTMLElement>(".pt-open")?.focus();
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
