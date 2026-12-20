// A note is read by the whole group. Assistants used to open it with the person's chat lines ("His words: "log this"
// (photo of the bill), then "split the bag". Paid by card."): this drops that opening and keeps the facts after it.
// The server uses it before an entry is signed; the page uses it to show older entries, whose record stays as it is.

const Q = `(?:"[^"]*"|“[^”]*”)`;
const ASIDE = "(?:\\s*\\([^)]*\\))?";
/** What may stand between two quotes (", and then: "). Each run of spaces can be read in one way only: a note is up to
 * 1000 characters, stored as it was signed and read on every view, so the time must grow with its length, not faster. */
const BETWEEN = "\\s*(?:[,;.]\\s*)?(?:and\\s+)?(?:(?:then|and|later):?\\s*|:\\s*)?";
const CHAT = new RegExp(`^\\s*(?:(?:his|her|their|my|the person's|[\\p{L}\\p{N}_-]+['’]s)\\s+(?:own\\s+|exact\\s+)?words|verbatim)\\s*:\\s*${Q}${ASIDE}(?:${BETWEEN}${Q}${ASIDE})*\\s*[.,;·]*\\s*`, "iu");

/** The note without a leading quote of the chat; "" when nothing else was in it. Any other note comes back unchanged. */
export function withoutChatQuote(note: string): string {
  return note.replace(CHAT, "");
}
