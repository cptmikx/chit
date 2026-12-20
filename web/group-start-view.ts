// Pure parts of the start-group page (web/group-start.ts): the people it is given, checked as the fold will check them,
// the words each person is sent, and a tag that knows this phone made a group from a link already. No DOM, so
// `node --test` loads it (test/group-start-web.test.ts).
import { MAX_GENESIS_INVITES } from "../src/core/chain.ts";
import { nameKey, textProblem } from "../src/core/codec.ts";

/** A name as typed, made one line: runs of spaces become one, the ends trimmed. */
export function cleanName(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * The people to invite, from the rows as typed (empty rows left out), or what to fix first: the row it is about and
 * the words. `me`: the person's own name (they are in it as the admin, never invited).
 */
export function checkPeople(rows: string[], me: string): { names: string[] } | { error: string; row: number } {
  const names: string[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const n = cleanName(rows[i]!);
    if (!n) continue;
    if (n.length > 80) return { error: `${n.slice(0, 20)}…: a name is at most 80 characters.`, row: i };
    const problem = textProblem(n);
    if (problem) return { error: `${n}: the name ${problem}.`, row: i };
    const key = nameKey(n);
    if (/^m[1-9][0-9]*$/.test(key)) return { error: `“${n}” looks like a member number. Use their name.`, row: i };
    if (key === nameKey(me)) return { error: `${n} is you: you're in it already. Remove that row, or tell your friend apart (“${n} B”).`, row: i };
    if (seen.has(key)) return { error: `${n} is there twice. For two people with one name, tell them apart (“${n} K”).`, row: i };
    seen.set(key, i);
    names.push(n);
  }
  if (names.length > MAX_GENESIS_INVITES) {
    return { error: `At most ${MAX_GENESIS_INVITES} people at once. Invite the rest from the group's page after.`, row: MAX_GENESIS_INVITES };
  }
  return { names };
}

/** What one person is sent (the share sheet adds ": <link>"). */
export function oneText(group: string, name: string): string {
  return `Join ${group} on Chit, as ${name}`;
}

/** "Send all": one message with every name and their own link. */
export function allText(group: string, people: Array<{ name: string; url: string }>): string {
  return `${group} on Chit. Your own link to join (it works once, for you only):\n${people.map((p) => `${p.name}: ${p.url}`).join("\n")}`;
}

/**
 * A short tag of a start-group link (its name, people and the connector link that asked; not enough to rebuild them):
 * this phone notes which group it made from which link, so opening the same link again offers that group, not a second.
 */
export function startTag(name: string, people: string[], link: string | undefined): string {
  const text = [nameKey(name), ...people.map(nameKey), link ?? ""].join("\u0000");
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `s${h.toString(36)}`;
}

/** "Ben", "Ben and Cy", "Ben, Cy and Dana". */
export function andText(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The one passkey (pkh) `name` answers to among `shared` (nameKey -> passkeys), or null: nobody, or two people of
 * that name (a link, never a guess). */
export function sharedPkh(shared: Map<string, Set<string>>, name: string): string | null {
  const all = shared.get(nameKey(name));
  return all?.size === 1 ? [...all][0]! : null;
}
