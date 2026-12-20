// The server address for the scripts that send it a secret (a create key, a connector link): https only, or plain http
// to this machine, and the bare address (no path).
import { normaliseOrigin } from "../src/server/links.ts";

export function secretOrigin(text: string): string {
  const origin = normaliseOrigin(text);
  const u = new URL(origin);
  if (u.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) {
    throw new Error("the origin must be https:// (plain http only for localhost)");
  }
  return origin;
}

/** The same, for a script that makes a group: its first record names the address, and takes plain http only as
 * http://localhost (not 127.0.0.1), as passkeys do. */
export function groupOrigin(text: string): string {
  const origin = secretOrigin(text);
  const u = new URL(origin);
  if (u.protocol === "http:" && u.hostname !== "localhost") throw new Error(`use http://localhost${u.port ? `:${u.port}` : ""}, not ${u.hostname}: a group is tied to the exact address`);
  return origin;
}

/** Why a fetch failed, in a few words ("ECONNREFUSED"): Node's own message is only "fetch failed". */
export function fetchError(err: unknown): string {
  const e = err as { message?: string; cause?: { message?: string; code?: string } };
  return e.cause?.message || e.cause?.code || e.message || String(err);
}
