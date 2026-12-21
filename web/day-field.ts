// A day as people say it ("Today", "Tue 8 Dec") on a field that opens the phone's own date picker: the real date input
// lies over the words, invisible, so a tap anywhere on the field reaches it (the add form's Day, for the other forms).
import { h, icon } from "./dom.ts";
import type { Day } from "../src/core/types.ts";

export interface DayField {
  box: HTMLElement;
  input: HTMLInputElement;
  /** the day picked; the one it started with while the field is empty */
  day: () => Day;
}

export function dayField(id: string, start: Day, word: (day: Day) => string, changed: () => void): DayField {
  const input = h("input", { class: "date-native", attrs: { id, type: "date" } });
  input.value = start;
  const face = h("span", { class: "date-face", attrs: { "aria-hidden": "true" } }, word(start));
  const day = () => (/^\d{4}-\d{2}-\d{2}$/.test(input.value) ? input.value : start);
  input.addEventListener("click", () => {
    try {
      if (typeof input.showPicker === "function") input.showPicker(); // desktop: the picker, not the typed segments
    } catch {
      /* already open, or not allowed here: the input still takes the tap */
    }
  });
  const sync = () => {
    face.textContent = word(day());
    changed();
  };
  input.addEventListener("input", sync);
  input.addEventListener("change", sync);
  return { box: h("span", "date-box", icon("calendar", "icon sm"), face, input), input, day };
}
