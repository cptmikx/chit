// Ways to pay a member (`pay_to`) and how a payment was made (`via`): their shapes, the IBAN check digits, the address
// formats and checksums, and the words for them. One place for every rule: the fold (chain.ts, money.ts), the server and the page
// all call these, so a way the page lets through before the passkey prompt is one the fold takes, and the reverse.
// Runs unchanged in Node 24 and browsers: no node: imports.
import type { PayVia, PayWay } from "./types.ts";
import { ChainError } from "./errors.ts";
import { textProblem } from "./codec.ts";

/** Most ways one member may list. */
export const MAX_WAYS = 6;
/** For this many days after a member changed their list, whoever pays them is told to check with them first (the pay
 * sheet, the assistant). */
export const CHANGED_WARN_DAYS = 14;
/** For this many days after a change, everyone else sees one line about it on History and Balances (until "Got it"). */
export const CHANGE_STRIP_DAYS = 7;

/** A crypto network and token a member may take, with its address and transaction formats. To take another pair,
 * add it here (and nowhere else): the fold, the page's picker, the assistant's `via` and the words all follow. Adding
 * one is a fold change older apps can't read, so it ships behind the same kind of switch as PAY_TO_WRITES. */
export interface PayPair {
  /** what the assistant passes as `via`, e.g. "usdc-base" */
  id: string;
  network: string;
  token: string;
  /** what people read: "USDC on Base" */
  label: string;
  address: RegExp;
  /** an address, in words, for an error */
  addressWhat: string;
  /** a transaction hash (or Solana signature) on that network */
  tx: RegExp;
  /** past the format: what is wrong with the address (a typo its checksum or length shows, another network), or null */
  addressCheck?: (address: string) => string | null;
  /** past the format: the transaction is the right length in bytes */
  txCheck?: (tx: string) => boolean;
  /** the same address in any letter case (EVM: hex, no EIP-55 check here, there is no keccak in the core) */
  caseless?: boolean;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX = /^0x[0-9a-fA-F]{64}$/;

// ---------------------------------------------------------------- base58, decode only, no dependencies

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 (the Bitcoin alphabet, as Solana uses it) to bytes, or null for a character outside it. Leading "1"s are
 * leading zero bytes. Quadratic, and fine for the at most 90 characters the formats let through. */
export function base58Decode(s: string): Uint8Array | null {
  const le: number[] = []; // the number in base 256, least significant first
  for (const ch of s) {
    let carry = B58.indexOf(ch);
    if (carry < 0) return null;
    for (let i = 0; i < le.length; i++) {
      carry += le[i]! * 58;
      le[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      le.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  const out = new Uint8Array(zeros + le.length);
  for (let i = 0; i < le.length; i++) out[out.length - 1 - i] = le[i]!;
  return out;
}

const TYPO = (why: string) => `that address has a typo (${why}); copy it again from the wallet`;

/** A Solana address is 32 bytes (base58 has no checksum: the length is all there is to check). */
function solanaAddress(address: string): string | null {
  return base58Decode(address)?.length === 32 ? null : TYPO("it isn't 32 bytes");
}

export const PAY_PAIRS: readonly PayPair[] = [
  { id: "usdc-ethereum", network: "ethereum", token: "USDC", label: "USDC on Ethereum", address: EVM_ADDRESS, addressWhat: "0x and 40 hex characters", tx: EVM_TX, caseless: true },
  { id: "usdc-base", network: "base", token: "USDC", label: "USDC on Base", address: EVM_ADDRESS, addressWhat: "0x and 40 hex characters", tx: EVM_TX, caseless: true },
  // base58 (no 0, O, I or l): an address is 32 bytes; a signature 64 (87 or 88 characters, fewer with leading zeros)
  {
    id: "usdc-solana",
    network: "solana",
    token: "USDC",
    label: "USDC on Solana",
    address: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
    addressWhat: "32 to 44 base58 characters",
    tx: /^[1-9A-HJ-NP-Za-km-z]{64,90}$/,
    addressCheck: solanaAddress,
    txCheck: (tx) => base58Decode(tx)?.length === 64,
  },
];

/** The pair of a network and token, or undefined. */
export function pairOf(network: string, token: string): PayPair | undefined {
  return PAY_PAIRS.find((p) => p.network === network && p.token === token);
}

export const REVOLUT_RE = /^[A-Za-z0-9._-]{3,32}$/;
/** ISO 13616: two letters, two check digits, then 11 to 30 letters and digits. A per-country length table is left out
 * on purpose: the fold is a rule every phone runs, and a country the registry adds later would split older phones. */
const IBAN_RE = /^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/;
const BIC_RE = /^[A-Z0-9]{8}(?:[A-Z0-9]{3})?$/;
const NAME_MAX = 70;

function fail(message: string): never {
  throw new ChainError("bad_shape", message);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Exactly these keys (the optional ones may be missing), all strings. */
function strings(v: unknown, required: readonly string[], optional: readonly string[], what: string): Record<string, string> {
  if (!isRecord(v)) fail(`${what} must be an object`);
  for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) fail(`${what}: unknown key ${JSON.stringify(k).slice(0, 40)}`);
  for (const k of required) if (!Object.hasOwn(v, k)) fail(`${what}: missing ${k}`);
  for (const [k, x] of Object.entries(v)) if (typeof x !== "string") fail(`${what}: ${k} must be text`);
  return v as Record<string, string>;
}

// ---------------------------------------------------------------- one value at a time (plain words, no prefix)

/** What is wrong with a Revolut tag as stored, or null. */
export function revolutProblem(handle: string): string | null {
  return REVOLUT_RE.test(handle) ? null : "revolut: a tag is 3 to 32 letters, digits, dots, dashes or underscores, without @";
}

/** What is wrong with an IBAN as stored (compact, upper case), or null: the format, then the ISO 7064 mod-97 check. */
export function ibanProblem(iban: string): string | null {
  if (!IBAN_RE.test(iban)) return "iban: 2 letters, 2 check digits, then 11 to 30 letters and digits (15 to 34 in all, no spaces)";
  // 00, 01 and 99 never come out of the check-digit computation (98 - n mod 97), though 01 and 98 pass mod 97 alike
  const cd = iban.slice(2, 4);
  if (cd === "00" || cd === "01" || cd === "99") return "iban: the check digits don't match";
  let r = 0;
  for (const ch of iban.slice(4) + iban.slice(0, 4)) {
    const c = ch.charCodeAt(0);
    r = c >= 65 ? (r * 100 + (c - 55)) % 97 : (r * 10 + (c - 48)) % 97;
  }
  return r === 1 ? null : "iban: the check digits don't match";
}

export function bicProblem(bic: string): string | null {
  return BIC_RE.test(bic) ? null : "bic: 8 or 11 letters and digits";
}

/** The account holder's name: 1..70 characters of clean text. */
export function holderProblem(name: string): string | null {
  if (name.length < 1 || name.length > NAME_MAX) return `name: the account holder's name, 1 to ${NAME_MAX} characters`;
  const p = textProblem(name);
  return p ? `name ${p}` : null;
}

/** What is wrong with an address on a pair, or null: its format, then its checksum or length (a typo). */
export function addressProblem(pair: PayPair, address: string): string | null {
  if (!pair.address.test(address)) return `${pair.label}: that is not an address (${pair.addressWhat})`;
  const why = pair.addressCheck?.(address);
  return why ? `${pair.label}: ${why}` : null;
}

/** A transaction on that network: its format and length. */
function isTx(pair: PayPair, tx: string): boolean {
  return pair.tx.test(tx) && (pair.txCheck?.(tx) ?? true);
}

export function txProblem(pair: PayPair, tx: string): string | null {
  return isTx(pair, tx) ? null : `${pair.label}: that is not a transaction on ${capital(pair.network)}`;
}

/** An address as two ways compare it: an EVM address in any letter case is the same address. */
function addressKey(pair: PayPair | undefined, address: string): string {
  return pair?.caseless ? address.toLowerCase() : address;
}

/**
 * Whether a payment's via is one of the payee's ways: the same kind, the same network and token, the same handle,
 * IBAN or address as the ways compare them (a Revolut tag and an EVM address in any letter case). The fold requires it
 * of every payment with a via, against the list in force at that payment.
 */
export function viaIsWay(v: PayVia, w: PayWay): boolean {
  if (v.kind === "revolut") return w.kind === "revolut" && w.handle.toLowerCase() === v.to.toLowerCase();
  if (v.kind === "iban") return w.kind === "iban" && w.iban === v.to;
  if (w.kind !== "crypto" || w.network !== v.network || w.token !== v.token) return false;
  const pair = pairOf(w.network, w.token);
  return addressKey(pair, w.address) === addressKey(pair, v.to);
}

/** What is wrong with one way, in plain words, or null. Unknown keys and non-strings are shape errors too. */
export function wayProblem(w: unknown): string | null {
  try {
    checkWay(w, "way");
    return null;
  } catch (err) {
    return err instanceof ChainError ? err.message : String(err);
  }
}

function checkWay(v: unknown, what: string): PayWay {
  if (!isRecord(v)) fail(`${what} must be an object`);
  const p = (problem: string | null) => {
    if (problem) fail(problem);
  };
  switch (v.kind) {
    case "revolut": {
      const o = strings(v, ["kind", "handle"], [], what);
      p(revolutProblem(o.handle!));
      break;
    }
    case "iban": {
      const o = strings(v, ["kind", "iban", "name"], ["bic"], what);
      p(ibanProblem(o.iban!));
      p(holderProblem(o.name!));
      if (o.bic !== undefined) p(bicProblem(o.bic));
      break;
    }
    case "crypto": {
      const o = strings(v, ["kind", "network", "token", "address"], [], what);
      const pair = pairOf(o.network!, o.token!);
      if (!pair) fail(`${what}: ${o.token} on ${o.network} is not one Chit takes (${PAY_PAIRS.map((x) => x.label).join(", ")})`.slice(0, 200));
      p(addressProblem(pair, o.address!));
      break;
    }
    default:
      fail(`${what}: kind must be "revolut", "iban" or "crypto"`);
  }
  return v as unknown as PayWay;
}

/** The `ways` of a pay_to: a list of 0..MAX_WAYS ways, each one valid, no two the same. Throws ChainError bad_shape. */
export function checkWays(v: unknown): PayWay[] {
  if (!Array.isArray(v)) fail("ways must be a list");
  if (v.length > MAX_WAYS) fail(`ways: at most ${MAX_WAYS}`);
  const seen = new Set<string>();
  v.forEach((w, i) => {
    checkWay(w, `ways[${i}]`);
    const k = wayKeyOf(w as PayWay);
    if (seen.has(k)) fail("ways: the same way twice");
    seen.add(k);
  });
  return v as PayWay[];
}

/** One way's identity (its kind and value; an IBAN's holder and BIC aside): two of these in one list are the same way. */
function wayKeyOf(w: PayWay): string {
  return w.kind === "revolut" ? `revolut:${w.handle.toLowerCase()}` : w.kind === "iban" ? `iban:${w.iban}` : `crypto:${w.network}:${w.token}:${addressKey(pairOf(w.network, w.token), w.address)}`;
}

/** A payment's `via`: its shape and formats. Throws ChainError bad_shape. That it is one of the payee's ways at that
 * payment (viaIsWay) is checked in the fold itself (chain.ts), which has the state. */
export function checkVia(v: unknown): PayVia {
  if (!isRecord(v)) fail("via must be an object");
  switch (v.kind) {
    case "revolut": {
      const o = strings(v, ["kind", "to"], [], "via");
      const p = revolutProblem(o.to!);
      if (p) fail(`via ${p}`);
      break;
    }
    case "iban": {
      const o = strings(v, ["kind", "to"], [], "via");
      const p = ibanProblem(o.to!);
      if (p) fail(`via ${p}`);
      break;
    }
    case "crypto": {
      const o = strings(v, ["kind", "network", "token", "to"], ["tx"], "via");
      const pair = pairOf(o.network!, o.token!);
      if (!pair) fail(`via: ${o.token} on ${o.network} is not one Chit takes`.slice(0, 200));
      const p = addressProblem(pair, o.to!) ?? (o.tx !== undefined ? txProblem(pair, o.tx) : null);
      if (p) fail(`via ${p}`);
      break;
    }
    default:
      fail('via: kind must be "revolut", "iban" or "crypto"');
  }
  return v as unknown as PayVia;
}

// ---------------------------------------------------------------- what people type, made into what is stored

/** "@ana", "revolut.me/ana", "https://revolut.me/ana" → "ana". */
export function revolutHandle(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^(www\.)?revolut\.me\//i, "")
    .replace(/^@/, "")
    .replace(/\/+$/, "");
}

/** "de89 3704 0044 0532 0130 00" → "DE89370400440532013000" (spaces, dashes and dots out, upper case). */
export function ibanCompact(raw: string): string {
  return raw.replace(/[\s.-]/g, "").toUpperCase();
}

/** "DE89 3704 0044 0532 0130 00": an IBAN in groups of four, as banks print it. */
export function ibanGrouped(iban: string): string {
  return iban.replace(/(.{4})(?=.)/g, "$1 ");
}

/**
 * A transaction as the person typed or pasted it: the hash itself, or a link to it on a block explorer (basescan.org,
 * etherscan.io, solscan.io, explorer.solana.com, or any other whose path holds it): the
 * first part of the path that is a transaction on that network. "" for nothing typed; null when it is neither.
 */
export function txFromInput(raw: string, pair: PayPair): string | null {
  const s = raw.trim();
  if (!s) return "";
  const evm = pair.tx === EVM_TX;
  const fix = (x: string) => (evm && /^[0-9a-fA-F]{64}$/.test(x) ? `0x${x}` : x);
  if (isTx(pair, fix(s))) return fix(s);
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  for (const part of url.pathname.split("/")) {
    let seg: string;
    try {
      seg = decodeURIComponent(part);
    } catch {
      continue;
    }
    if (seg && isTx(pair, fix(seg))) return fix(seg);
  }
  return null;
}

// ---------------------------------------------------------------- words

function capital(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** "Revolut", "IBAN", "USDC on Base" */
export function wayLabel(w: PayWay | PayVia): string {
  if (w.kind === "revolut") return "Revolut";
  if (w.kind === "iban") return "IBAN";
  return pairOf(w.network, w.token)?.label ?? `${w.token} on ${capital(w.network)}`;
}

/** What the assistant passes as `via` for a way: "revolut", "iban", or a pair's id ("usdc-base"). */
export function wayId(w: PayWay | PayVia): string {
  if (w.kind !== "crypto") return w.kind;
  return pairOf(w.network, w.token)?.id ?? `${w.token.toLowerCase()}-${w.network}`;
}

/** The ids the assistant may pass as `via`, in picker order. */
export const VIA_IDS: readonly string[] = ["revolut", "iban", ...PAY_PAIRS.map((p) => p.id)];

/** The way's value as people copy it: "@ana", the IBAN in groups of four, the full address. */
export function wayValue(w: PayWay): string {
  return w.kind === "revolut" ? `@${w.handle}` : w.kind === "iban" ? ibanGrouped(w.iban) : w.address;
}

/** One way in one line, nothing shortened: "Revolut @ana", "IBAN DE89 3704 … 00 (Ana Example)", "USDC on Base 0x…". */
export function wayText(w: PayWay): string {
  if (w.kind === "iban") return `IBAN ${ibanGrouped(w.iban)} (${w.name}${w.bic ? `, BIC ${w.bic}` : ""})`;
  return `${wayLabel(w)} ${wayValue(w)}`;
}

/** The neutral note a payment by this way carries: "Paid by Revolut", "Paid by bank transfer", "Paid in USDC on Base". */
export function payNote(w: PayWay | PayVia): string {
  return w.kind === "revolut" ? "Paid by Revolut" : w.kind === "iban" ? "Paid by bank transfer" : `Paid in ${wayLabel(w)}`;
}

/** How a payment was made, from the payee's way at the moment of paying (and the transaction, for crypto). */
export function viaOf(w: PayWay, tx?: string): PayVia {
  if (w.kind === "revolut") return { kind: "revolut", to: w.handle };
  if (w.kind === "iban") return { kind: "iban", to: w.iban };
  return { kind: "crypto", network: w.network, token: w.token, to: w.address, ...(tx ? { tx } : {}) };
}

/** "0x4b1e…a07d": an address or hash cut for a quiet line (the full one is always one tap away). */
export function shortRef(s: string): string {
  return s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

/** The way a payment's via came from, as people read it: "@ana", the grouped IBAN, the address. */
export function viaValue(v: PayVia): string {
  return v.kind === "revolut" ? `@${v.to}` : v.kind === "iban" ? ibanGrouped(v.to) : v.to;
}
