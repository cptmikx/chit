// Fix and Delete on an opened History card, for someone who can sign on this device. Any member may correct or delete
// any live entry (docs/DESIGN.md, principle 3); nothing is rewritten: a fix is a new entry that takes the old one's
// place, a deletion one that voids it, and the old row stays, struck through. History is drawn anew whenever something
// comes in, so what is open and typed lives here, not in the row. The pure part (what a fix keeps, what it may change)
// is web/fix.ts; the form for an expense is the add form itself (web/dashboard.ts buildAdd).
import type { Currency, Day, Entry, EventBodyOf, MemberId, SignedEvent, State } from "../src/core/types.ts";
import { parseAmount } from "../src/core/money.ts";
import { StaleError } from "./api.ts";
import { dayField } from "./day-field.ts";
import { button, fieldText, h, runBusy, setLabel, setStatus, statusLine, type Kid } from "./dom.ts";
import { NO_REASON, fixedPayment, goneText, keptParts, locksOf, saidAfter, unchanged, type AutoRate } from "./fix.ts";
import { describeError } from "./groupdata.ts";
import { cleanInput } from "./links.ts";
import { capital, money, nameOf, sayName } from "./render.ts";
import { amountText, readAs, typedAmount } from "./split.ts";

type ExpenseEntry = Extract<Entry, { kind: "expense" }>;
type PaymentEntry = Extract<Entry, { kind: "payment" }>;

/** An entry's form, ready to be put into its card. */
export interface FixForm {
  el: HTMLElement;
  first: HTMLElement;
  save: HTMLButtonElement;
  refresh?: (st: State) => void;
}

/** What the expense form is opened with: the entry, the lines it shows above its button, and where to go from there. */
export interface FixOf {
  entry: ExpenseEntry;
  /** "Kept as it is: ...", above the buttons */
  kept: Kid;
  cancel: HTMLButtonElement;
  done: (seq: number, more: string) => void;
}

/** What Fix and Delete need of the dashboard. */
export interface EditHost {
  state: () => State | null;
  /** who can sign here now: null for nobody, on a closed tab, on a browser that can't sign, and while the record doesn't
   * check out */
  me: () => MemberId | null;
  /** who this device is, whether or not they can sign now */
  self: () => MemberId | null;
  sign: (make: (st: State) => EventBodyOf, step: (t: string) => void) => Promise<SignedEvent>;
  /** the add form, opened on an expense */
  expenseForm: (me: MemberId, fix: FixOf) => FixForm;
  /** that day's market rate for signing, asked fresh; `tried` false: this entry gets none */
  ratesFor: (e: Entry, currency: Currency, day: Day, step: (t: string) => void) => Promise<{ tried: boolean; auto: (st: State) => AutoRate }>;
  /** what the amount comes to in the main currency, and at which rate, before signing */
  rateLine: (st: State, e: Entry, currency: Currency, amount: number | null, day: Day, again: () => void) => string;
  noRate: string;
  dayWord: (day: Day) => string;
  /** the cards that are open */
  open: Set<number>;
  /** draw History again, this row standing still */
  redraw: (seq: number) => void;
  jump: (seq: number) => void;
  /** said to screen readers */
  say: (text: string) => void;
}

/** A problem with one field: it is marked, and the person is taken to it. */
export class FieldProblem extends Error {
  readonly field: HTMLElement;
  constructor(field: HTMLElement, message: string) {
    super(message);
    this.field = field;
  }
}

/** Mark a field and go to it; what is said beside the button is read with it. */
export function showProblem(p: FieldProblem, status: HTMLElement): void {
  p.field.setAttribute("aria-invalid", "true");
  if (status.id) p.field.setAttribute("aria-describedby", status.id);
  p.field.focus();
}

export function clearProblem(el: Element): void {
  el.removeAttribute("aria-invalid");
  el.removeAttribute("aria-describedby");
}

/** A typed amount above zero, or the problem with it. */
export function readAmount(input: HTMLInputElement, currency: Currency): number {
  const raw = amountText(input.value, currency);
  if (!raw) throw new FieldProblem(input, "Type the amount first.");
  let n: number;
  try {
    n = parseAmount(raw, currency);
  } catch (err) {
    throw new FieldProblem(input, describeError(err));
  }
  if (n <= 0) throw new FieldProblem(input, "The amount must be more than zero.");
  return n;
}

/** The same, for a line that is only shown while typing: null when there is no amount yet. */
export function peekAmount(input: HTMLInputElement, currency: Currency): number | null {
  try {
    const n = parseAmount(amountText(input.value, currency), currency);
    return n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** A text field opened on what the entry says: untouched, it gives back exactly that; "" = nothing. */
export function textOf(el: HTMLInputElement | HTMLTextAreaElement, old: string | undefined, what: string, max: number): () => string {
  el.value = old ?? "";
  const was = el.value;
  return () => {
    if (el.value === was) return old ?? "";
    if (!cleanInput(el.value, true)) return "";
    try {
      return fieldText(el.value, what, max, true);
    } catch (err) {
      throw new FieldProblem(el, describeError(err));
    }
  };
}

interface Edit {
  seq: number;
  /** the entry as it was opened: a record replaced meanwhile may hold another entry under the same number */
  hash: string;
  /** "said": only what happened, once it is saved or the entry went meanwhile */
  kind: "fix" | "delete" | "said";
  el: HTMLElement;
  save?: HTMLButtonElement;
  refresh?: (st: State) => void;
}

const busy = (x: Edit | null) => x?.save?.getAttribute("aria-busy") === "true";

export class EntryEditor {
  private readonly host: EditHost;
  /** the one entry being fixed or deleted, or the word on what became of it */
  private edit: Edit | null = null;

  constructor(host: EditHost) {
    this.host = host;
  }

  /** What an opened card ends with: Fix and Delete, or the one of them that is open. */
  slot(st: State, e: Entry): HTMLElement | null {
    const me = this.host.me();
    // the tab closed under an open form: said in its place, not just gone (nothing more can be signed there)
    if (!me && st.closed && this.edit?.seq === e.seq && this.edit.kind !== "said") {
      const self = this.host.self();
      this.tell(e.seq, "error", goneText(st, e.seq, self, (m) => nameOf(st, m))!.text);
    }
    if (!me) return this.edit?.seq === e.seq && this.edit.kind === "said" ? this.edit.el : null;
    let x = this.edit?.seq === e.seq ? this.edit : null;
    if (x?.kind === "said" && !this.host.open.has(e.seq)) x = this.edit = null; // read, and the card closed since
    if (x && x.kind !== "said") {
      const gone = goneText(st, e.seq, me, (m) => nameOf(st, m), x.hash);
      // the person's own save lands in the record a moment before it is said here
      if (gone && !(gone.mine && busy(x))) {
        this.tell(e.seq, gone.mine ? "ok" : "error", gone.text);
        x = this.edit;
      }
    }
    if (x) {
      x.refresh?.(st);
      return x.el;
    }
    return e.voided ? null : this.buttons(e, me);
  }

  /** The keyboard stays where it was when History is drawn again under an open form. Call before; the result after. */
  holdFocus(): () => void {
    const a = document.activeElement;
    if (!(a instanceof HTMLElement) || !this.edit?.el.contains(a)) return () => {};
    const box = a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement ? a : null;
    const at = box ? [box.selectionStart, box.selectionEnd] : [null, null]; // null: a date has no cursor
    return () => {
      if (!a.isConnected || document.activeElement === a) return;
      a.focus({ preventScroll: true });
      if (box && at[0] !== null) box.setSelectionRange(at[0]!, at[1]!);
    };
  }

  private buttons(e: Entry, me: MemberId): HTMLElement {
    const what = e.kind === "expense" ? e.body.desc : "this payment";
    const fix = button("Fix", "btn small ent-fix");
    fix.setAttribute("aria-label", `Fix ${what}`);
    fix.addEventListener("click", () => this.startFix(e, me));
    const del = button("Delete", "btn small danger ent-del");
    del.setAttribute("aria-label", `Delete ${what}`);
    del.addEventListener("click", () => this.startDelete(e, me));
    return h("div", "ent-acts", fix, del);
  }

  private show(x: Edit, first: HTMLElement): void {
    this.edit = x;
    this.host.redraw(x.seq);
    first.focus({ preventScroll: true });
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    x.el.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: x.kind === "fix" ? "start" : "nearest" });
  }

  private close(seq: number, back: string): void {
    if (busy(this.edit) || this.edit?.seq !== seq) return;
    this.edit = null;
    this.host.redraw(seq);
    document.querySelector<HTMLElement>(`#e${seq} ${back}`)?.focus({ preventScroll: true });
  }

  /** One line in the place of the form: saved, deleted, or gone meanwhile. */
  private tell(seq: number, kind: "ok" | "error", text: string): void {
    const p = statusLine();
    setStatus(p, kind, text);
    this.edit = { seq, hash: this.edit?.hash ?? "", kind: "said", el: h("div", { class: "ent-edit ent-said", attrs: { tabindex: "-1" } }, p) };
    this.host.open.add(seq);
    this.host.say(text);
  }

  /** The target as the record has it at the moment of signing: never sign on one that changed or went. */
  private mustBeLive(st: State, e: Entry, me: MemberId): void {
    const gone = goneText(st, e.seq, me, (m) => nameOf(st, m), e.hash);
    if (gone) throw new Error(gone.text);
  }

  private label(btn: HTMLButtonElement, err: unknown, plain: string, again: string): string {
    setLabel(btn, err instanceof StaleError ? again : plain);
    return describeError(err);
  }

  /** An archived group stays writable, and the first new money reopens it (the fold's rule): said before signing. */
  private reopens(st: State, did: string): HTMLElement | null {
    return st.archived ? h("p", "edit-who", `This group is archived: ${did} it reopens the group.`) : null;
  }

  /** Someone else's entry: said before it is touched, as everyone will see it. */
  private whose(st: State, e: Entry, me: MemberId, did: string): HTMLElement | null {
    if (e.actor === me) return null;
    const name = nameOf(st, e.actor);
    return h("p", "edit-who", st.tab ? `${name} added this, and sees that you ${did} it.` : `${name} added this. Everyone sees that you ${did} it.`);
  }

  // ---------------------------------------------------------------- delete

  private startDelete(e: Entry, me: MemberId): void {
    const st = this.host.state();
    if (!st || busy(this.edit)) return;
    const id = `del-${e.seq}`;
    const reason = h("input", { class: "input", attrs: { id: `${id}-why`, type: "text", maxlength: "300", autocomplete: "off", enterkeyhint: "done", placeholder: "Logged twice" } });
    const save = button("Delete with my passkey", "btn danger", "key");
    const cancel = button("Keep it", "btn quiet");
    const status = statusLine();
    status.id = `${id}-status`;
    const b = e.body;
    const what = e.kind === "expense" ? `“${e.body.desc}”, ${money(e.body.total, b.currency)}` : `this payment of ${money(e.body.amount, b.currency)}`;
    const el = h(
      "div",
      { class: "ent-edit", attrs: { role: "group", "aria-labelledby": `${id}-t` } },
      h("h4", { class: "edit-t", attrs: { id: `${id}-t` } }, `Delete ${what}?`),
      h("p", "edit-sub", `It stops counting and stays here, struck through.${b.replaces !== undefined ? ` It took the place of #${b.replaces}, which doesn't come back.` : ""}`),
      this.whose(st, e, me, "deleted"),
      this.reopens(st, "deleting"),
      h("label", { class: "field", attrs: { for: reason.id } }, h("span", null, "Why? (optional, everyone can read it)"), reason),
      h("div", "edit-btns", save, cancel),
      status,
    );
    cancel.addEventListener("click", () => this.close(e.seq, ".ent-del"));
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") cancel.click();
    });
    reason.addEventListener("input", () => clearProblem(reason));
    reason.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" || ev.isComposing) return;
      ev.preventDefault();
      save.click();
    });
    const why = textOf(reason, undefined, "The reason", 300);
    save.addEventListener("click", () => {
      clearProblem(reason);
      void runBusy(
        save,
        status,
        async (step) => {
          const text = why() || NO_REASON;
          await this.host.sign((now) => {
            this.mustBeLive(now, e, me);
            return { type: "void", body: { seq: e.seq, reason: text } };
          }, step);
          this.tell(e.seq, "ok", "Deleted. It no longer counts.");
          this.host.redraw(e.seq);
          this.edit?.el.focus({ preventScroll: true });
        },
        (err) => {
          if (err instanceof FieldProblem) showProblem(err, status);
          return this.label(save, err, "Delete with my passkey", "Delete again");
        },
      );
    });
    this.show({ seq: e.seq, hash: e.hash, kind: "delete", el, save }, reason);
  }

  // ---------------------------------------------------------------- fix

  private startFix(e: Entry, me: MemberId): void {
    const st = this.host.state();
    if (!st || busy(this.edit)) return;
    const cancel = button("Cancel", "btn quiet");
    cancel.addEventListener("click", () => this.close(e.seq, ".ent-fix"));
    const name = (m: MemberId) => sayName(st, m, me);
    const parts = keptParts(e, me, name);
    const said = e.body.said_by;
    const kept = [
      parts.length ? h("p", "edit-kept", `Kept as it is: ${parts.join(" · ")}.`) : null,
      said !== undefined && said !== me && !saidAfter(e, me) ? h("p", "edit-kept", `${capital(name(said))} said this one through ${name(e.actor)}'s assistant. The fix is yours, so it won't say that.`) : null,
    ];
    const done = (seq: number, more: string) => {
      this.host.open.delete(e.seq);
      this.tell(seq, "ok", `Saved. It takes the place of #${e.seq}.${more}`);
      this.host.redraw(seq);
      this.host.jump(seq);
      this.edit?.el.focus({ preventScroll: true });
    };
    const keptEl = kept.some(Boolean) ? h("div", "edit-keeps", ...kept) : null;
    const form = e.kind === "expense" ? this.host.expenseForm(me, { entry: e, kept: keptEl, cancel, done }) : this.paymentForm(st, e, me, keptEl, cancel, done);
    const el = h(
      "div",
      { class: "ent-edit fix-form", attrs: { role: "group", "aria-labelledby": `fix-${e.seq}-t` } },
      h("h4", { class: "edit-t", attrs: { id: `fix-${e.seq}-t` } }, `Fix #${e.seq}`),
      this.whose(st, e, me, "changed"),
      this.reopens(st, "saving"),
      form.el,
    );
    this.show({ seq: e.seq, hash: e.hash, kind: "fix", el, save: form.save, ...(form.refresh ? { refresh: form.refresh } : {}) }, form.first);
  }

  /** A payment's form: the amount, the day, a note. Who paid whom, and how it was paid, stay. */
  private paymentForm(st0: State, e: PaymentEntry, me: MemberId, kept: Kid, cancel: HTMLButtonElement, done: (seq: number, more: string) => void): FixForm {
    const b = e.body;
    const cur = b.currency;
    const locked = locksOf(e).money;
    const amt = h("input", { class: "input amt-in", attrs: { id: "fix-amt", type: "text", inputmode: "decimal", autocomplete: "off", enterkeyhint: "done" } });
    amt.value = typedAmount(b.amount, cur);
    const day = dayField("fix-day", b.date, this.host.dayWord, () => sync());
    const note = h("textarea", { class: "input", attrs: { id: "fix-note", rows: "2", maxlength: "1000", autocomplete: "off" } });
    const noteText = textOf(note, b.note, "The note", 1000);
    const auto = h("p", { class: "add-auto", attrs: { id: "fix-auto", "aria-live": "polite" } });
    const read = h("p", { class: "add-auto", attrs: { id: "fix-read", "aria-live": "polite" } });
    const save = button("Save with my passkey", "btn primary", "key");
    const status = statusLine();
    status.id = "fix-status";
    const sync = () => {
      const st = this.host.state() ?? st0;
      const n = locked ? b.amount : peekAmount(amt, cur);
      for (const [el, text] of [[auto, this.host.rateLine(st, e, cur, n, day.day(), sync)], [read, locked ? "" : readAs(amt.value, cur)]] as const) {
        if (el.textContent !== text) el.textContent = text;
        el.hidden = !text;
      }
    };
    amt.addEventListener("input", () => {
      clearProblem(amt);
      sync();
    });
    note.addEventListener("input", () => clearProblem(note));
    amt.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" || ev.isComposing) return;
      ev.preventDefault();
      save.click();
    });
    save.addEventListener("click", () => {
      for (const x of [amt, note]) clearProblem(x);
      void runBusy(
        save,
        status,
        async (step) => {
          const fix = { date: day.day(), note: noteText(), ...(locked ? {} : { amount: readAmount(amt, cur) }) };
          if (unchanged(e, fixedPayment(e, me, fix, () => undefined))) throw new Error("Nothing changed yet, so there is nothing to sign.");
          const { tried, auto: rate } = await this.host.ratesFor(e, cur, fix.date, step);
          const saved = await this.host.sign((st) => {
            this.mustBeLive(st, e, me);
            return { type: "payment", body: fixedPayment(e, me, fix, rate(st)) };
          }, step);
          done(saved.seq, tried && saved.type === "payment" && !saved.body.fx?.length ? ` ${this.host.noRate}` : "");
        },
        (err) => {
          if (err instanceof FieldProblem) showProblem(err, status);
          return this.label(save, err, "Save with my passkey", "Save again");
        },
      );
    });
    sync();
    const el = h(
      "div",
      "add-body",
      h("p", "edit-sub", `${capital(sayName(st0, b.from, me))} paid ${sayName(st0, b.to, me)}`),
      locked ? lockedMoney(money(b.amount, cur), locked) : h("div", "field", h("label", { class: "field-l", attrs: { for: "fix-amt" } }, "Amount"), h("div", "amt-box", amt, h("span", "cur-fixed", cur))),
      read,
      auto,
      h("label", { class: "field", attrs: { for: "fix-day" } }, h("span", null, "Day"), day.box),
      h("label", { class: "field", attrs: { for: "fix-note" } }, h("span", null, "Note"), note),
      kept,
      h("div", "add-actions", save, cancel, status),
    );
    // "Nothing changed yet" (or any other refusal) goes once something is changed
    for (const ev of ["input", "change"]) el.addEventListener(ev, () => !busy(this.edit) && status.classList.contains("error") && setStatus(status, "", ""));
    return { el, first: locked ? note : amt, save, refresh: sync };
  }
}

/** Money the form keeps as it is: the figure, and one line on why. */
export function lockedMoney(amount: string, why: string): HTMLElement {
  return h("div", "fix-locked", h("p", "fix-amt", amount), h("p", "fix-why", why));
}
