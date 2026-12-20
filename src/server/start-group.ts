// chit_start_group (MEMBER_GROUPS): a link for the person to open and start a new group with the people they name, with
// their own passkey: one signature makes the group, invites everyone named and brings this connector link in. The tool
// writes nothing. Kept apart from mcp.ts, which only offers it and says so in its instructions.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createHash, timingSafeEqual } from "node:crypto";
import { b64, nameKey, unb64 } from "../core/codec.ts";
import { ed25519PublicKey } from "../core/crypto.ts";
import { cleanText } from "./build.ts";
import type { LinkContext } from "./mcp.ts";

/** People one chit_start_group may name (the page and the fold take more; the rest are invited later). */
export const START_GROUP_MAX = 20;

/** The instructions' bullet for starting a group (MEMBER_GROUPS on). */
export const START_GROUP_BULLET =
  '\n- To start a new group with people, only when the person asks ("make a group for the ski trip with Ben and Cy"): call chit_start_group with its name and with = the other people, the ones they name or the chat makes plain (never the person themselves). If it is not clear who is in, ask once, offering the likeliest names as choices. It gives a link for the person to open. Say, in one line: "New group Rio Carnival with Ben, Cy, Dana and Eli. One Face ID: <link>. Say done and I\'ll log the flights." (their group, their people, their thing; with nothing to log, end at the link). When they say done, log what they asked with group set to the new name: people invited can be named in entries before they join. If that name is not found, call chit_group: they may have renamed it on the page, or left Claude out. Never start a group on your own.';

/** The instructions' bullet for joining a friend's group through Claude (MEMBER_GROUPS on). */
export const JOIN_BULLET =
  '\n- When the person pastes a Chit join link a friend sent them and asks to join ("join me to this"): call chit_join with it. It gives a link for the person to open. Say, in one line: "Join Rio Carnival as Cy. One Face ID: <link>. Say done when you\'re in." When they say done, that group is one of this link\'s (nothing to reconnect). Never call it with a link the person did not give you in this chat.';

/** "Ben", "Ben and Cy", "Ben, Cy and Dana" */
function andList(xs: string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** The page that starts it: /new#name=…&with=…&with=…&link=<the public key of the connector link that asked>. */
export function startGroupUrl(origin: string, name: string, names: string[], link: string): string {
  return `${origin}/new#name=${encodeURIComponent(name)}${names.map((n) => `&with=${encodeURIComponent(n)}`).join("")}&link=${link}`;
}

/**
 * Of `names`, the people the link's person can add with no join link (LinkStore.sharedPeople, for each passkey the
 * person uses in the link's groups): one passkey by that name. The page decides the same from the records on the phone
 * and says who got a link; the server checks it again when the group is made.
 */
async function sharedPeople(link: LinkContext, names: string[]): Promise<string[]> {
  const found = new Map<string, Set<string>>();
  const mine = new Set<string>();
  for (const g of link.groups) {
    if (g.tab) continue;
    const st = await link.store.rights(g.group).catch(() => null);
    const pkh = st?.members.find((m) => m.id === g.member)?.pkh;
    if (pkh) mine.add(pkh);
  }
  for (const pkh of mine) {
    for (const [key, pkhs] of await link.store.sharedPeople(pkh)) for (const p of pkhs) found.set(key, (found.get(key) ?? new Set()).add(p));
  }
  return names.filter((n) => found.get(nameKey(n))?.size === 1);
}

/** Words that mean the person themselves, not someone to invite. */
const SELF = new Set(["me", "i", "myself", "you", "yourself"]);

export function registerStartGroup(server: McpServer, link: LinkContext): void {
  server.registerTool(
    "chit_start_group",
    {
      title: "Start a group with people (writes nothing: gives a link)",
      description:
        "Only when the person asks to start a new group with people. Writes nothing: returns a link for the person to open. There one Face ID, with the passkey they already use here, creates the group with them as its admin, invites everyone in `with` (the page then gives each person's own join link to send) and puts this connector link in it, so nothing needs reconnecting. " +
        'Then tell them in one line, e.g. "New group Rio Carnival with Ben, Cy, Dana and Eli. One Face ID: <link>. Say done and I\'ll log the flights." When they say done, log with group set to the group\'s name; invited people can be named in entries before they join. If the name is not found, call chit_group (they may have renamed it, or left Claude out on the page).',
      inputSchema: {
        name: z.string().max(160).describe('The group\'s name, as the person says it, e.g. "Rio Carnival".'),
        with: z
          .array(z.string().max(160))
          .max(100)
          .describe(`The other people in it, one name each, as the person or the chat names them, e.g. ["Ben", "Cy"]. Not the person themselves: they are in it anyway, as its admin. At most ${START_GROUP_MAX}; more can be invited later on the dashboard.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args: { name?: string; with?: string[] }) => {
      const answer = (text: string, data: Record<string, unknown>, isError = false): CallToolResult => {
        link.log({ tool: "chit_start_group", ok: !isError, ...(isError ? { error: String(data.error ?? data.status) } : {}) });
        return { content: [{ type: "text", text }], structuredContent: data, ...(isError ? { isError: true } : {}) };
      };
      const refuse = (error: string, text: string) => answer(`Not started: ${text}`, { status: "error", error }, true);
      const name = cleanText(typeof args.name === "string" ? args.name : "", 80);
      if (!name) return refuse("name", "say what the group is called: name.");
      const names = (Array.isArray(args.with) ? args.with : []).map((n) => cleanText(typeof n === "string" ? n : "", 80)).filter((n) => n !== "");
      if (!names.length) return refuse("with", "say who is in it: with, one name per person (not the person themselves).");
      if (names.length > START_GROUP_MAX) {
        return refuse("too_many", `at most ${START_GROUP_MAX} people at once. Start it with ${START_GROUP_MAX} or fewer; the rest can be invited on the dashboard after.`);
      }
      if (/^m[1-9][0-9]*$/.test(nameKey(name))) return refuse("name", "the group's name can't look like a member number; use its real name.");
      const seen = new Set<string>();
      for (const n of names) {
        const key = nameKey(n);
        if (/^m[1-9][0-9]*$/.test(key)) return refuse("with", `"${n}" looks like a member number; use people's names.`);
        if (SELF.has(key)) return refuse("with", "leave the person out of with: they are in it anyway, as its admin.");
        if (seen.has(key)) return refuse("with", `${n} is named twice: each person once. For two people with one name, tell them apart, e.g. "${n} K".`);
        seen.add(key);
      }
      const groups = link.groups.filter((g) => !g.tab);
      if (!groups.length) {
        return answer("A group can only be started this way by someone who is in a group here; this link is only in tabs. Ask someone in a group to start it.", { status: "not_eligible" }, true);
      }
      // the person's own name, as their groups here have it: they are in it as the admin, never invited
      for (const g of groups) {
        const own = (await link.store.rights(g.group)).members.find((m) => m.id === g.member)?.name;
        if (own && seen.has(nameKey(own))) {
          return refuse("with", `"${own}" is the person's own name: leave them out of with (they are in it as its admin). For a friend with the same name, tell them apart, e.g. "${own} B".`);
        }
      }
      // a ledger of this link that answers to that name already (as group takes it: a group's name, a tab's name or
      // its other person): never guessed to be the one meant, and never a second one that group can't tell apart
      const same = link.groups.find((g) => nameKey(g.name) === nameKey(name) || (g.tab !== undefined && nameKey(g.tab.other) === nameKey(name)));
      if (same) {
        const what = same.tab ? `a tab with ${same.tab.other}` : `a group called ${same.name}`;
        return answer(
          `Not started: this link is in ${what} already, and group "${name}" would name that. Ask the person once: is it that one (then log there), or a new group (then give it another name, e.g. "${name} 2")?`,
          { status: "exists", group_id: same.group, name: same.name },
          true,
        );
      }
      // which connector link asked (its public key, as every member's record shows it; not a secret): the page brings
      // exactly this one into the group, with the same passkey check, and only if it is that person's own
      const url = startGroupUrl(link.publicOrigin, name, names, link.sessionKey);
      const who = andList(names);
      // people the person shares a group with (one passkey by that name in their groups here) are added by it: no link
      const added = link.addByPasskey ? await sharedPeople(link, names) : [];
      const linked = names.filter((n) => !added.includes(n));
      // said only when someone is added that way: else everyone gets a link, as the page always said
      const how = !added.length
        ? ""
        : `${andList(added)} ${added.length > 1 ? "share" : "shares"} a group with the person already: added in Chit, no link needed (${added.length > 1 ? "they join" : "joins"} from the Chit start page; the page says who still needs a link). ` +
          (linked.length ? `${andList(linked)} ${linked.length > 1 ? "get" : "gets"} a join link the page shows, to send. ` : "");
      return answer(
        `New group ${name} with ${who}. Nothing is made until the person opens this link. One Face ID: ${url}\n` +
          how +
          `Ask them to open it and say done; then log with group "${name}" (nothing to reconnect). Once it is made, ${who} ${names.length > 1 ? "are" : "is"} invited, not joined yet: entries can name them before they join. If "${name}" is not found then, call chit_group: they may have renamed it on the page, or left Claude out.`,
        { status: "link", url, name, with: names, added, links: linked },
      );
    },
  );
}

const B64URL = /^[A-Za-z0-9_-]+$/;
const GROUP = /^[A-Za-z0-9_-]{16,32}$/;

/** A join link as the join page reads it: /join/<group>#<view key>.<member>.<invite seed>, on this server. */
export function parseJoinLink(text: string, origin: string): { group: string; viewKey: string; member: string; seed: string } | null {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return null;
  }
  if (u.origin !== new URL(origin).origin) return null;
  const m = /^\/join\/([^/]+)$/.exec(u.pathname);
  const parts = u.hash.slice(1).split("&")[0]!.split(".");
  if (!m || !GROUP.test(m[1]!) || parts.length !== 3) return null;
  const [viewKey, member, seed] = parts as [string, string, string];
  if (!B64URL.test(viewKey) || !/^m[1-9][0-9]*$/.test(member) || !/^[A-Za-z0-9_-]{43}$/.test(seed)) return null;
  try {
    if (unb64(seed).length !== 32) return null;
  } catch {
    return null; // 43 characters that are no key
  }
  return { group: m[1]!, viewKey, member, seed };
}

/** The join page with this connector link named in it (its public key, not a secret): the page brings exactly this
 * one into the group, in the join's own signature, and only if it is the person's own. */
export function joinWithLinkUrl(origin: string, j: { group: string; viewKey: string; member: string; seed: string }, link: string): string {
  return `${origin}/join/${j.group}#${j.viewKey}.${j.member}.${j.seed}&link=${link}`;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * chit_join (MEMBER_GROUPS): the person pastes a friend's join link; the answer is that link with this connector link
 * named in it. Writes nothing. Checked first against the record (the view key, the invite still open and this seed's),
 * so a used or replaced link is said at once. Never logs the link or any part of it.
 */
export function registerJoin(server: McpServer, link: LinkContext): void {
  server.registerTool(
    "chit_join",
    {
      title: "Join a friend's group (writes nothing: gives a link)",
      description:
        "When the person pastes a Chit join link a friend sent them and asks to join. Writes nothing: returns a link for the person to open. There one Face ID, with the passkey they already use in Chit, joins them and puts this connector link in the group too, so nothing needs reconnecting. On a phone without their Chit passkey the page joins the usual way instead (a new passkey, and a new Claude link to paste). " +
        'Then tell them in one line, e.g. "Join Rio Carnival as Cy. One Face ID: <link>. Say done when you\'re in."',
      inputSchema: {
        link: z.string().max(400).describe("The join link exactly as the person pasted it: https://…/join/…#…"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args: { link?: string }) => {
      // never the link, the view key or the seed in a log line: only whether it went
      const answer = (text: string, data: Record<string, unknown>, isError = false): CallToolResult => {
        link.log({ tool: "chit_join", ok: !isError, ...(isError ? { error: String(data.error ?? data.status) } : {}) });
        return { content: [{ type: "text", text }], structuredContent: data, ...(isError ? { isError: true } : {}) };
      };
      const refuse = (error: string, text: string) => answer(`Not joined: ${text}`, { status: "error", error }, true);
      const j = parseJoinLink(typeof args.link === "string" ? args.link : "", link.publicOrigin);
      if (!j) return refuse("link", `that is not a whole join link of this Chit (${link.publicOrigin}/join/…#…). Ask the person to paste all of it.`);
      const stored = link.store.viewKeyOf(j.group);
      if (stored === undefined || !timingSafeEqual(digest(stored), digest(j.viewKey))) {
        return refuse("link", "that join link doesn't open a group here. Ask the friend for the link again.");
      }
      const mine = link.groups.find((g) => g.group === j.group);
      if (mine) return answer(`This link is in ${mine.name} already: log there with group "${mine.name}". Nothing to join.`, { status: "already", group_id: j.group, name: mine.name });
      let st;
      try {
        st = await link.store.rights(j.group);
      } catch {
        return refuse("record", "that group's record can't be read right now. Try again later.");
      }
      const who = st.members.find((m) => m.id === j.member);
      const by = st.tab ? (st.members.find((m) => m.id === "m1")?.name ?? "the friend") : `the admin of ${st.name}`;
      if (!who || who.removed_seq !== null) return refuse("cancelled", `that invite was cancelled. Ask ${by} for a new link.`);
      if (st.tab) return refuse("tab", `that is a link to a tab (just two people). Ask the person to open it as it is; once in, Settings › "Let Claude log here too" brings this link in.`);
      if (who.joined_seq !== null) return refuse("used", `${who.name} has already joined ${st.name}. If that wasn't the person, tell ${by}.`);
      const pub = b64(await ed25519PublicKey(unb64(j.seed)));
      const open = st.invites.find((i) => i.member === j.member && i.used_seq === null);
      if (!open || open.invite_key !== pub) return refuse("replaced", `that join link doesn't match the current invite for ${who.name}. Ask ${by} for the latest link.`);
      const url = joinWithLinkUrl(link.publicOrigin, j, link.sessionKey);
      return answer(
        `Join ${st.name} as ${who.name}. Nothing happens until the person opens this link. One Face ID: ${url}\n` +
          `Ask them to open it and say done. Then call chit_group: ${st.name} should be there, nothing to reconnect. If it is not, the page joined the usual way (another phone, or Claude left unticked): the person pastes the new link it gave them.`,
        { status: "link", url, group_id: j.group, name: st.name, as: who.name },
      );
    },
  );
}
