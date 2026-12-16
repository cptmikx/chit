/** Secrets in and links out: seed parsing, constant-time comparison, and the links the server hands out. */
import { createHash, timingSafeEqual } from "node:crypto";
import { unb64 } from "../core/codec.ts";

const B64URL = /^[A-Za-z0-9_-]+$/;

/** Constant-time string equality (both sides hashed first, so lengths leak nothing either). */
export function secretEquals(given: string | null | undefined, expected: string | null | undefined): boolean {
  const a = createHash("sha256").update(given ?? "", "utf8").digest();
  const b = createHash("sha256").update(expected ?? "", "utf8").digest();
  // Hash both even when one is missing, so a missing secret takes the same time as a wrong one.
  return timingSafeEqual(a, b) && typeof given === "string" && typeof expected === "string" && given.length > 0;
}

/** A session seed: exactly 32 bytes, base64url without padding (43 chars). Undefined if it is not one. */
export function parseSeed(text: string | null | undefined): Uint8Array | undefined {
  if (!text || text.length !== 43 || !B64URL.test(text)) return undefined;
  try {
    const bytes = unb64(text);
    return bytes.length === 32 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The seed from an Authorization header. Accepts `Bearer <seed>`, the bare seed and `Bearer Bearer <seed>`:
 * claude.ai sends the header value as typed and a connector can't be edited afterwards.
 */
export function seedFromAuthorization(header: string | null): Uint8Array | undefined {
  if (!header) return undefined;
  const match = /^(?:Bearer[ \t]+){0,2}(\S+)[ \t]*$/i.exec(header.trim());
  return match ? parseSeed(match[1]) : undefined;
}

export function dashboardLink(origin: string, group: string, viewKey: string): string {
  return `${origin}/g/${group}#${viewKey}`;
}

/** The dashboard opened at its Notify me card (phone notifications); the view key stays in the fragment. */
export function notifyLinkOf(origin: string, group: string, viewKey: string): string {
  return `${origin}/g/${group}?notify=1#${viewKey}`;
}

/** `PUBLIC_ORIGIN` as given, without a trailing slash; must be an http(s) origin with no path. */
export function normaliseOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("PUBLIC_ORIGIN must be an http(s) URL.");
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) throw new Error("PUBLIC_ORIGIN must have no path.");
  return url.origin;
}
