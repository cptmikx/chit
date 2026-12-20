// Can a person read this screen? One check run inside the page (Runtime.evaluate) by the browser flows
// (scripts/e2e.ts, e2e-push.ts, e2e-tabs.ts) on the screens people see, light and dark, at phone width. It looks at
// what is drawn, not at the code, so it catches a stylesheet that never arrived as well as a bad rule:
//
//   sheet     a stylesheet the page links has no rules (not loaded: once the live server lacked notify.css)
//   glued     two pieces of text from different elements touch on one line with no space ("balanceEntries")
//   overlap   text drawn over other text
//   contrast  text under 4.5:1 on what is behind it (3:1 for large text), WCAG 2.1 AA
//   tiny      text under 11 px
//   wide      the page scrolls sideways
//
// Text inside something stuck to the screen (the tab bar, the + button, a toast) is left out of the overlap check:
// where it sits depends on the scroll. Screen-reader-only text and hidden text are left out of everything.

/** The expression: `{ problems: string[], texts: number }` for `scope` (a CSS selector, default the whole page). */
export function readable(scope = "body"): string {
  return `(() => {
  const problems = [];
  const say = (kind, what) => { if (problems.length < 20) problems.push(kind + ": " + what); };
  const cut = (t) => { t = t.replace(/\\s+/g, " ").trim(); return t.length > 40 ? t.slice(0, 39) + "…" : t; };

  for (const l of document.querySelectorAll('link[rel="stylesheet"]')) {
    let n = -1;
    try { n = l.sheet ? l.sheet.cssRules.length : -1; } catch (e) { n = -2; }
    if (n <= 0) say("sheet", new URL(l.href).pathname + (n === -1 ? " did not load" : " has no rules"));
  }
  if (document.documentElement.scrollWidth > innerWidth + 1) say("wide", "the page is " + document.documentElement.scrollWidth + " px wide on a " + innerWidth + " px screen");

  const root = document.querySelector(${JSON.stringify(scope)});
  if (!root) return { problems: ["scope: nothing at " + ${JSON.stringify(scope)}], texts: 0 };

  const rgb = (c) => (c.match(/[\\d.]+/g) || []).map(Number);
  const lum = (v) => { const [r, g, b] = v.slice(0, 3).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  // what is behind an element: the first opaque background up the tree; null when it is a picture or a gradient
  const behind = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.backgroundImage !== "none" || (s.borderImageSource && s.borderImageSource !== "none")) return null;
      const v = rgb(s.backgroundColor);
      if (v.length && (v.length < 4 || v[3] > 0.5)) return v;
    }
    return rgb(getComputedStyle(document.documentElement).backgroundColor).length ? rgb(getComputedStyle(document.documentElement).backgroundColor) : [255, 255, 255];
  };
  const opacityOf = (el) => { let o = 1; for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; };
  // where the text can be drawn: its rects cut to every box up the tree that clips (an ellipsis, a scroller)
  const clipOf = (el) => {
    let c = { left: -1e9, top: -1e9, right: 1e9, bottom: 1e9 };
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.overflowX !== "visible" || s.overflowY !== "visible") {
        const b = e.getBoundingClientRect();
        c = { left: Math.max(c.left, b.left), top: Math.max(c.top, b.top), right: Math.min(c.right, b.right), bottom: Math.min(c.bottom, b.bottom) };
      }
    }
    return c;
  };
  const cutTo = (r, c) => ({ left: Math.max(r.left, c.left), top: Math.max(r.top, c.top), right: Math.min(r.right, c.right), bottom: Math.min(r.bottom, c.bottom), get width() { return this.right - this.left; }, get height() { return this.bottom - this.top; } });
  // a line-through drawn on an ancestor is drawn through this text too
  const struckOf = (el) => { for (let e = el; e; e = e.parentElement) if ((getComputedStyle(e).textDecorationLine || "").includes("line-through")) return true; return false; };
  const name = (el) => { const one = (e) => e.tagName.toLowerCase() + (e.classList.length ? "." + [...e.classList].slice(0, 2).join(".") : ""); return one(el) + (el.parentElement ? " in " + one(el.parentElement) : ""); };
  const stuck = (el) => { for (let e = el; e; e = e.parentElement) { const p = getComputedStyle(e).position; if (p === "sticky" || p === "fixed") return true; } return false; };
  const hidden = (el) => {
    // not drawn: display none, visibility hidden, opacity 0, or inside a closed fold-out (content-visibility)
    if (el.checkVisibility && !el.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true })) return true;
    for (let e = el; e; e = e.parentElement) {
      if (e.classList && e.classList.contains("sr")) return true;
      if (e.getAttribute && e.getAttribute("aria-hidden") === "true" && e.tagName !== "svg") return true;
      const s = getComputedStyle(e);
      if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0) return true;
      if (s.clipPath && s.clipPath !== "none" && /inset\\(50%/.test(s.clipPath)) return true;
    }
    return false;
  };

  const texts = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!n.textContent.trim()) continue;
    const el = n.parentElement;
    if (!el || ["SCRIPT", "STYLE", "TITLE", "OPTION"].includes(el.tagName) || hidden(el)) continue;
    const r = document.createRange();
    r.selectNodeContents(n);
    const clip = clipOf(el);
    const rects = [...r.getClientRects()].map((x) => cutTo(x, clip)).filter((x) => x.width > 0.5 && x.height > 0.5);
    if (!rects.length) continue;
    texts.push({ n, el, rects, text: n.textContent });
  }

  for (const t of texts) {
    const s = getComputedStyle(t.el);
    const size = parseFloat(s.fontSize);
    if (size < 11) say("tiny", "'" + cut(t.text) + "' is " + size + " px");
    const bg = behind(t.el);
    const fg = rgb(s.color);
    if (bg && fg.length >= 3) {
      const a = (fg.length > 3 ? fg[3] : 1) * opacityOf(t.el);
      const seen = [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a));
      const hi = Math.max(lum(seen), lum(bg)), lo = Math.min(lum(seen), lum(bg));
      const ratio = (hi + 0.05) / (lo + 0.05);
      const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
      // struck-through text of a voided entry is meant to recede; it still has to be read: 3:1
      const struck = struckOf(t.el);
      const need = large || struck ? 3 : 4.5;
      if (ratio < need - 0.005) say("contrast", "'" + cut(t.text) + "' " + ratio.toFixed(2) + ":1 (needs " + need + "), " + name(t.el));
    }
  }

  // touching on one line, different elements, letters or digits on both sides
  const alnum = /[\\p{L}\\p{N}]/u;
  for (let i = 1; i < texts.length; i++) {
    const a = texts[i - 1], b = texts[i];
    if (a.el === b.el) continue;
    const ra = a.rects[a.rects.length - 1], rb = b.rects[0];
    const ta = a.text.replace(/\\s+$/, ""), tb = b.text.replace(/^\\s+/, "");
    if (ta.length !== a.text.length || tb.length !== b.text.length) continue; // a space between them in the text
    if (!alnum.test(ta.slice(-1)) || !alnum.test(tb[0])) continue;
    const sameLine = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top) > Math.min(ra.height, rb.height) * 0.5;
    const gap = rb.left - ra.right;
    if (sameLine && gap > -2 && gap < 2) say("glued", "'" + cut(ta).slice(-20) + "|" + cut(tb).slice(0, 20) + "'");
  }

  // text over text (left out: whatever is stuck to the screen)
  const lines = [];
  texts.forEach((t, i) => { if (!stuck(t.el)) for (const r of t.rects) lines.push({ i, r }); });
  lines.sort((x, y) => x.r.top - y.r.top);
  for (let x = 0; x < lines.length; x++) {
    for (let y = x + 1; y < lines.length && lines[y].r.top < lines[x].r.bottom; y++) {
      const p = lines[x], q = lines[y];
      if (p.i === q.i) continue;
      const w = Math.min(p.r.right, q.r.right) - Math.max(p.r.left, q.r.left);
      const h = Math.min(p.r.bottom, q.r.bottom) - Math.max(p.r.top, q.r.top);
      if (w <= 1 || h <= 1) continue;
      const small = Math.min(p.r.width * p.r.height, q.r.width * q.r.height);
      if (w * h > small * 0.2) say("overlap", "'" + cut(texts[p.i].text) + "' (" + name(texts[p.i].el) + ") over '" + cut(texts[q.i].text) + "' (" + name(texts[q.i].el) + ")");
    }
  }
  return { problems, texts: texts.length };
})()`;
}
