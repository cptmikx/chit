// Finding a crypto payment on chain. Ben pays Ana 131.20 USDC on Base and Chit records it (via: {kind: "crypto",
// network, token, to, tx?}); this module then finds that transfer, even before it is final, and gives its explorer
// link. Read-only, keyless public endpoints, no logging: what it is asked and what it finds go back to the caller
// only.
//
//   parseTxRef(network, text)   a hash or signature from a raw hash or an explorer link (links are read, never fetched)
//   checkTx(q, opts)            one transaction: pending / seen / final / failed / not_found / wrong_transfer
//   findTransfer(q, opts)       incoming transfers to an address within a time window, most likely first
//   endpointsFromEnv(env)       CHAIN_RPC_ETHEREUM, CHAIN_RPC_BASE, CHAIN_RPC_SOLANA
//
// Networks, tokens, explorers, endpoints and finality rules: networks.ts, one table. Per network: evm.ts (Ethereum,
// Base), solana.ts.

import {
  type ChainOptions,
  ChainScanError,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_TOLERANCE,
  type FindResult,
  makeCtx,
  type Search,
  type TxCheck,
  wantedOf,
} from "./common.ts";
import { checkEvm, findEvm } from "./evm.ts";
import { type Network, type NetworkName, networkOf, NETWORKS, type TokenInfo } from "./networks.ts";
import { checkSolana, findSolana } from "./solana.ts";
import { base58Decode } from "./codecs.ts";

export type { Candidate, ChainOptions, ChainScanErrorKind, FindResult, TxCheck, TxState } from "./common.ts";
export { ChainScanError, formatUnits, parseUnits, shortAddress } from "./common.ts";
export type { Network, NetworkName, TokenInfo } from "./networks.ts";
export { NETWORKS } from "./networks.ts";

const ENV_KEYS: Record<NetworkName, string> = {
  ethereum: "CHAIN_RPC_ETHEREUM",
  base: "CHAIN_RPC_BASE",
  solana: "CHAIN_RPC_SOLANA",
};

/** The endpoint overrides set in the environment, for ChainOptions.endpoints. A value that is not an http(s) URL
 * throws, naming the variable: a typo should stop the server at start, not send lookups somewhere odd. */
export function endpointsFromEnv(env: Record<string, string | undefined>): Partial<Record<NetworkName, string>> {
  const out: Partial<Record<NetworkName, string>> = {};
  for (const [name, key] of Object.entries(ENV_KEYS) as Array<[NetworkName, string]>) {
    const v = env[key]?.trim();
    if (!v) continue;
    let url: URL;
    try {
      url = new URL(v);
    } catch {
      throw new Error(`${key} must be an http(s) URL.`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${key} must be an http(s) URL.`);
    out[name] = v.replace(/\/+$/, "");
  }
  return out;
}

/** The explorer page of a transaction on a network. */
export function txUrl(network: NetworkName, tx: string): string {
  return NETWORKS[network].txUrl(tx);
}

/** A hash or signature as the chain writes it (EVM: 0x + lower-case hex), or null. */
function normaliseHash(net: Network, s: string): string | null {
  if (net.family === "evm") return /^(0x)?[0-9a-fA-F]{64}$/.test(s) ? `0x${s.slice(s.length - 64).toLowerCase()}` : null;
  return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s) && base58Decode(s)?.length === 64 ? s : null;
}

/**
 * The transaction hash (signature on Solana) in what a person typed: the bare hash, or a link to the transaction on a
 * common explorer of that network (Etherscan, Basescan, Blockscout; Solscan, explorer.solana.com, Solana FM),
 * with or without https://. A link to another network's explorer, or to a test
 * network, gives null. The link is only parsed, never fetched.
 */
export function parseTxRef(network: string, text: string): string | null {
  const net = networkOf(network);
  if (!net || typeof text !== "string") return null;
  const s = text.trim();
  if (!s || s.length > 600) return null;
  const raw = normaliseHash(net, s);
  if (raw) return raw;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  for (const ex of net.explorers) {
    if (!ex.hosts.includes(host)) continue;
    if (ex.mainnet && !ex.mainnet(url)) return null;
    const m = ex.path.exec(url.pathname);
    if (!m) return null;
    let part: string;
    try {
      part = decodeURIComponent(m[1]!);
    } catch {
      return null;
    }
    return normaliseHash(net, part);
  }
  return null;
}

function resolve(network: string, token: string, to: string): { net: Network; token: TokenInfo } {
  const net = networkOf(network);
  if (!net) throw new ChainScanError("input", `Chit can't look up payments on "${String(network).slice(0, 30)}"; it knows ${Object.keys(NETWORKS).join(", ")}`);
  const t = net.tokens[String(token).toUpperCase()];
  if (!t) throw new ChainScanError("input", `${net.label}: Chit looks up ${Object.keys(net.tokens).join(", ")} only`, net.name);
  if (typeof to !== "string" || !net.isAddress(to.trim())) {
    throw new ChainScanError("input", `${net.label}: the payee's address is not a ${net.label} address (${net.addressHint})`, net.name);
  }
  return { net, token: t };
}

/**
 * What one transaction did for `to`. `tx` is a hash or an explorer link (see parseTxRef). Throws ChainScanError when
 * the question is malformed (kind "input") or the endpoint can't be used (rate limit, timeout, unreachable); an
 * answer that can't be read comes back as not_found with `error` set.
 */
export async function checkTx(q: { network: string; token: string; to: string; tx: string }, opts: ChainOptions = {}): Promise<TxCheck> {
  const { net, token } = resolve(q.network, q.token, q.to);
  const tx = parseTxRef(net.name, q.tx);
  if (!tx) throw new ChainScanError("input", `${net.label}: that is not a ${net.label} transaction hash or explorer link`, net.name);
  const to = q.to.trim();
  const ctx = makeCtx(net, opts, Infinity);
  switch (net.family) {
    case "evm":
      return checkEvm(ctx, net, token, to, tx);
    case "solana":
      return checkSolana(ctx, net, token, to, tx);
  }
}

/** Unix seconds from an ISO time, a Date or epoch milliseconds; null when it is none of those. */
function seconds(v: unknown): number | null {
  const ms = v instanceof Date ? v.getTime() : typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export interface FindQuery {
  network: string;
  token: string;
  /** the payee's address, as Chit recorded it */
  to: string;
  /** the amount asked, a decimal in token units ("131.20") */
  amount: string;
  /** the window: ISO time, Date or epoch ms; `before` defaults to now */
  after: string | number | Date;
  before?: string | number | Date;
  /** the payer's address when known: ranks their transfers first, never filters (they may have paid from an exchange) */
  from?: string;
}

/**
 * Incoming transfers of the token to `to` within [after, before] whose amount is the one asked (exact) or within the
 * tolerance (close: the payer converted a EUR debt at their own rate), most likely first. Sends at most maxRequests
 * requests (default 30); a search that stops short of the window says how far it got (complete false, a note
 * "searched only the last N hours ..."). Transfers still in a mempool are not found by address on any of the three
 * networks; with a hash, checkTx can see them on Ethereum. Throws ChainScanError like checkTx.
 */
export async function findTransfer(q: FindQuery, opts: ChainOptions = {}): Promise<FindResult> {
  const { net, token } = resolve(q.network, q.token, q.to);
  const tolerance = opts.tolerance ?? DEFAULT_TOLERANCE;
  if (!(tolerance >= 0 && tolerance < 1)) throw new ChainScanError("input", `the tolerance must be at least 0 and below 1 (0.03 is 3 %)`, net.name);
  let from: string | undefined;
  if (q.from !== undefined && q.from !== null && q.from !== "") {
    if (typeof q.from !== "string" || !net.isAddress(q.from.trim())) throw new ChainScanError("input", `${net.label}: the payer's address is not a ${net.label} address (${net.addressHint})`, net.name);
    from = q.from.trim();
  }
  const want = wantedOf(token, q.amount, tolerance, from);
  if (!want) throw new ChainScanError("input", `${net.label}: the amount must be a positive decimal with at most ${token.decimals} decimals`, net.name);
  const now = Math.floor((opts.now ?? Date.now)() / 1000);
  const after = seconds(q.after);
  const before = Math.min(q.before === undefined ? now : (seconds(q.before) ?? NaN), now);
  if (after === null || !Number.isFinite(before) || after >= before) {
    throw new ChainScanError("input", "the search window needs a start (after) before its end (before), and not in the future", net.name);
  }
  // at least 3: every search spends its first two requests on where to look (head and finalized block, tip, accounts)
  const maxRequests = Math.max(3, Math.floor(opts.maxRequests ?? DEFAULT_MAX_REQUESTS));
  const s: Search = { to: q.to.trim(), after, before, want, token, maxRequests };
  const ctx = makeCtx(net, opts, maxRequests);
  switch (net.family) {
    case "evm":
      return findEvm(ctx, net, s, opts.logRange);
    case "solana":
      return findSolana(ctx, net, s);
  }
}
