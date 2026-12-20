// A member proves with their passkey that a device is theirs, outside the record (tick sync, phone notifications):
//
//   the server sends a one-time nonce (made here, good for 5 minutes), the page signs the challenge it works out itself
//   from a fixed prefix, what the proof is for, the group and that nonce (core/crypto.ts proofChallenge), and the server
//   works out the same. So a passkey never signs bytes a server chose: no answer to a nonce can be an entry's signature.
//
// Nothing is stored for a nonce until it is answered: it carries its time and a MAC over it.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { b64, unb64 } from "../core/codec.ts";
import { proofChallenge, verifyWebAuthn, type ProofFor } from "../core/crypto.ts";
import type { Member, SigWebAuthn, State } from "../core/types.ts";

/** how long a nonce may be answered */
export const CHALLENGE_MS = 5 * 60_000;

/** what a page from before proofChallenge is told: it signed the nonce itself */
export const RELOAD = "this page is older than the server. Reload it, then try again";

export class ProofError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ProofError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export class Proofs {
  private readonly key = randomBytes(32);
  /** answered nonces, until they run out */
  private readonly used = new Map<string, number>();
  private readonly state: (group: string) => Promise<State>;
  private readonly origin: string;
  private readonly rpId: string;
  private readonly now: () => number;

  /** `state`: the group's state, or only who is in it (Store.rights) */
  constructor(o: { state: (group: string) => Promise<State>; publicOrigin: string; now?: () => number }) {
    this.state = o.state;
    this.origin = o.publicOrigin;
    this.rpId = new URL(o.publicOrigin).hostname;
    this.now = o.now ?? Date.now;
  }

  /** `head`: the nonce's time (8 bytes) and its own random bytes (8) */
  private mac(what: ProofFor, group: string, head: Buffer): Buffer {
    return createHmac("sha256", this.key).update(`chit-proof|${what}|${group}|`).update(head).digest().subarray(0, 16);
  }

  /** A nonce for one proof in this group. */
  challenge(what: ProofFor, group: string): { challenge: string } {
    const head = Buffer.alloc(16);
    head.writeBigUInt64BE(BigInt(this.now()));
    randomBytes(8).copy(head, 8);
    return { challenge: b64(new Uint8Array(Buffer.concat([head, this.mac(what, group, head)]))) };
  }

  /** The nonce was made here for this, is fresh and was not answered before. Returns when it runs out. */
  private fresh(what: ProofFor, group: string, nonce: unknown): { nonce: string; until: number } {
    if (typeof nonce !== "string" || nonce.length > 64) throw new ProofError(400, "challenge missing");
    let raw: Buffer;
    try {
      raw = Buffer.from(unb64(nonce));
    } catch {
      throw new ProofError(400, "challenge is not one of ours");
    }
    if (raw.length !== 32) throw new ProofError(400, "challenge is not one of ours");
    const head = raw.subarray(0, 16);
    if (!timingSafeEqual(raw.subarray(16), this.mac(what, group, head))) throw new ProofError(400, "challenge is not one of ours");
    const at = Number(head.readBigUInt64BE());
    const t = this.now();
    if (at > t + 60_000 || t - at > CHALLENGE_MS) throw new ProofError(400, "challenge ran out: try again");
    if (this.used.has(nonce)) throw new ProofError(400, "challenge already used: try again");
    return { nonce, until: at + CHALLENGE_MS };
  }

  /**
   * Whose passkey answered the nonce: a member of the group now. Only a good answer uses the nonce up, so nobody else
   * can spend it, and a wrong answer leaves nothing behind.
   */
  async check(what: ProofFor, group: string, answer: { challenge?: unknown; sig?: unknown }): Promise<Member> {
    const { nonce, until } = this.fresh(what, group, answer.challenge);
    const sig = answer.sig as SigWebAuthn | null | undefined;
    if (!sig || typeof sig !== "object" || sig.alg !== "webauthn" || typeof sig.cred !== "string") throw new ProofError(400, "sig must be a passkey assertion");
    const st = await this.state(group);
    const m = st.members.find((x) => x.passkey?.cred === sig.cred && x.joined_seq !== null && x.removed_seq === null);
    if (!m?.passkey) throw new ProofError(403, "that passkey isn't a member here", "not_member");
    if (!(await verifyWebAuthn(sig, m.passkey.spki, await proofChallenge(what, group, nonce), this.origin, this.rpId))) {
      if (await verifyWebAuthn(sig, m.passkey.spki, nonce, this.origin, this.rpId)) throw new ProofError(400, RELOAD, "reload");
      throw new ProofError(403, "the passkey's signature doesn't check out");
    }
    const t = this.now();
    for (const [n, end] of this.used) if (end < t) this.used.delete(n);
    // again, with no wait since: of two answers at once, one counts
    if (this.used.has(nonce)) throw new ProofError(400, "challenge already used: try again");
    this.used.set(nonce, until);
    return m;
  }
}
