// Solana: USDC is an SPL token, held in token accounts that belong to a wallet (their "owner"). A payment shows as
// the payee's USDC balance going up in the transaction's pre/post token balances, which carry the owner, so every
// token account of the payee counts. Read with the public JSON-RPC (https://solana.com/docs/rpc):
//   checkTx      getSignatureStatuses (searchTransactionHistory) + getTransaction (jsonParsed)
//   findTransfer getTokenAccountsByOwner(payee, {mint}) -> getSignaturesForAddress per token account (newest first,
//                commitment "confirmed") -> getTransaction for those in the window.
// Commitment (https://solana.com/docs/rpc#configuring-state-commitment): "processed" is the node's newest block,
// which the cluster may still skip, so we call it pending; "confirmed" is voted on by a supermajority (seen);
// "finalized" is rooted, 31+ blocks on top (final).

import {
  ChainScanError,
  type Candidate,
  type Ctx,
  decBig,
  type FindResult,
  formatUnits,
  iso,
  isRec,
  matchOf,
  OutOfRequests,
  pool,
  rank,
  rpc,
  type RpcAnswer,
  type Search,
  shortAddress,
  spanText,
  type TxCheck,
  unreadable,
} from "./common.ts";
import type { SolanaNetwork, TokenInfo } from "./networks.ts";

/** getSignaturesForAddress's largest page */
const SIG_PAGE = 1000;
/** Version 1 transactions are about half of mainnet's now (Dec 2026); asking with 0 gets error -32015 for them. */
const TX_VERSION = 1;
/** getTransaction at once; the pace (networks.ts perTenSeconds) keeps them within the endpoint's limit */
const TX_POOL = 2;
/** getSignatureStatuses takes up to 256 signatures */
const STATUS_BATCH = 256;

/** getTransaction, asking again with the version the node names if it refuses ours as too old. */
async function getTx(ctx: Ctx, sig: string): Promise<RpcAnswer> {
  let version = TX_VERSION;
  for (;;) {
    const a = await rpc(ctx, "getTransaction", [sig, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: version }]);
    if (a.ok) return a;
    const m = /maxSupportedTransactionVersion\W{0,6}(\d+)/.exec(a.message);
    if (!m || Number(m[1]) <= version || Number(m[1]) > 16) return a;
    version = Number(m[1]);
  }
}

/** Per owner, how much of the mint a transaction added (negative: took away). null when the balances are missing. */
function deltas(meta: unknown, mint: string): Map<string, bigint> | null {
  if (!isRec(meta) || !Array.isArray(meta.preTokenBalances) || !Array.isArray(meta.postTokenBalances)) return null;
  const out = new Map<string, bigint>();
  const add = (rows: unknown[], sign: bigint): void => {
    for (const r of rows) {
      if (!isRec(r) || r.mint !== mint || typeof r.owner !== "string" || !isRec(r.uiTokenAmount)) continue;
      const a = decBig(r.uiTokenAmount.amount);
      if (a !== null) out.set(r.owner, (out.get(r.owner) ?? 0n) + sign * a);
    }
  };
  add(meta.preTokenBalances, -1n);
  add(meta.postTokenBalances, 1n);
  return out;
}

/** The owner whose balance fell most: the sender, as far as one can be named. */
function senderOf(d: Map<string, bigint>): string | undefined {
  let best: string | undefined;
  let low = 0n;
  for (const [owner, v] of d) {
    if (v < low) {
      low = v;
      best = owner;
    }
  }
  return best;
}

function describe(d: Map<string, bigint>, to: string, token: TokenInfo): string {
  const others = [...d].filter(([o, v]) => v > 0n && o !== to).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));
  if (others.length === 0) return `moved no ${token.symbol} to this address`;
  const [top, amt] = others[0]!;
  const more = others.length > 1 ? ` (and some to ${others.length - 1} other address${others.length > 2 ? "es" : ""})` : "";
  return `moved ${formatUnits(amt, token.decimals)} ${token.symbol} to ${shortAddress(top)}${more}, none to this address`;
}

export async function checkSolana(ctx: Ctx, net: SolanaNetwork, token: TokenInfo, to: string, sig: string): Promise<TxCheck> {
  const base = { tx: sig, url: net.txUrl(sig) };
  const mint = token.contract!;
  const [st, got] = await Promise.all([rpc(ctx, "getSignatureStatuses", [[sig], { searchTransactionHistory: true }]), getTx(ctx, sig)]);
  if (!st.ok) return { ...base, state: "not_found", error: unreadable(net, st.message) };
  const status = isRec(st.result) && Array.isArray(st.result.value) ? st.result.value[0] : undefined;
  if (status === undefined || (status !== null && !isRec(status))) return { ...base, state: "not_found", error: unreadable(net, "the signature status") };
  if (!got.ok) return { ...base, state: "not_found", error: unreadable(net, got.message) };
  const t = got.result;
  if (status === null && t === null) return { ...base, state: "not_found", note: "not known to the Solana node: not sent yet, dropped, or sent on another cluster" };
  const level = status && typeof status.confirmationStatus === "string" ? status.confirmationStatus : t ? "confirmed" : "processed";
  const confirmations = status && typeof status.confirmations === "number" ? { confirmations: status.confirmations } : {};
  if (status && status.err !== null && status.err !== undefined) {
    const at = isRec(t) && typeof t.blockTime === "number" ? { at: iso(t.blockTime) } : {};
    return { ...base, state: "failed", ...at, ...confirmations, note: "the transaction failed and moved nothing" };
  }
  if (level === "processed") {
    return { ...base, state: "pending", ...confirmations, note: "processed by one node but not yet confirmed by the cluster; it can still be dropped" };
  }
  if (t === null) {
    // confirmed by the status, but getTransaction does not serve it yet (they are a moment apart)
    return { ...base, state: level === "finalized" ? "final" : "seen", ...confirmations, note: "confirmed; its details are not served yet, ask again in a moment" };
  }
  if (!isRec(t)) return { ...base, state: "not_found", error: unreadable(net, "the transaction") };
  const d = deltas(t.meta, mint);
  if (!d) return { ...base, state: "not_found", error: unreadable(net, "the token balances") };
  const at = typeof t.blockTime === "number" ? { at: iso(t.blockTime) } : {};
  const from = senderOf(d);
  if (isRec(t.meta) && t.meta.err !== null && t.meta.err !== undefined) return { ...base, state: "failed", ...at, ...confirmations, note: "the transaction failed and moved nothing" };
  const state = level === "finalized" ? "final" : "seen";
  const mine = d.get(to) ?? 0n;
  if (mine > 0n) return { ...base, state, amount: formatUnits(mine, token.decimals), ...(from ? { from } : {}), to, ...at, ...confirmations };
  return { ...base, state: "wrong_transfer", ...(from ? { from } : {}), ...at, ...confirmations, note: describe(d, to, token) };
}

interface Sig {
  sig: string;
  t: number;
  final: boolean;
}

export async function findSolana(ctx: Ctx, net: SolanaNetwork, s: Search): Promise<FindResult> {
  const mint = s.token.contract!;
  const acc = await rpc(ctx, "getTokenAccountsByOwner", [s.to, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const rows = acc.ok && isRec(acc.result) && Array.isArray(acc.result.value) ? acc.result.value : null;
  if (!rows) return { candidates: [], complete: false, searchedFrom: iso(s.before), error: unreadable(net, acc.ok ? "the token accounts" : acc.message) };
  const accounts: string[] = [];
  for (const r of rows) {
    const info = isRec(r) && isRec(r.account) && isRec(r.account.data) && isRec(r.account.data.parsed) && isRec(r.account.data.parsed.info) ? r.account.data.parsed.info : null;
    if (isRec(r) && typeof r.pubkey === "string" && info && info.mint === mint && info.owner === s.to) accounts.push(r.pubkey);
  }
  if (accounts.length === 0) return { candidates: [], complete: true, searchedFrom: iso(s.after), note: `this address has no ${s.token.symbol} account, so it has received no ${s.token.symbol}` };

  // 1. the signatures of each token account within the window, newest first, page by page
  const sigs = new Map<string, Sig>();
  let listedFrom = s.after; // the window is fully listed from here on, for every account
  let stop: "cap" | "error" | undefined;
  let error: string | undefined;
  let listed = 0;
  for (const account of accounts) {
    let cursor: string | undefined;
    let reached = s.before;
    for (;;) {
      let a: RpcAnswer;
      try {
        a = await rpc(ctx, "getSignaturesForAddress", [account, { limit: SIG_PAGE, commitment: "confirmed", ...(cursor ? { before: cursor } : {}) }]);
      } catch (e) {
        if (e instanceof OutOfRequests) stop = "cap";
        else if (e instanceof ChainScanError && e.kind !== "aborted" && (sigs.size > 0 || cursor)) {
          stop = "error";
          error = e.message;
        } else throw e;
        break;
      }
      if (!a.ok || !Array.isArray(a.result)) {
        stop = "error";
        error = unreadable(net, a.ok ? "the signatures" : a.message);
        break;
      }
      let older = false;
      for (const r of a.result) {
        if (!isRec(r) || typeof r.signature !== "string" || typeof r.blockTime !== "number") continue;
        if (r.blockTime < s.after) {
          older = true;
          break;
        }
        if (r.blockTime > s.before) continue;
        if (r.err !== null && r.err !== undefined) continue; // a failed transaction moved nothing
        sigs.set(r.signature, { sig: r.signature, t: r.blockTime, final: r.confirmationStatus === "finalized" });
      }
      const last = a.result.at(-1);
      if (older || a.result.length < SIG_PAGE || !isRec(last) || typeof last.signature !== "string") {
        reached = s.after;
        break;
      }
      cursor = last.signature;
      if (typeof last.blockTime === "number") reached = Math.min(reached, last.blockTime);
    }
    listedFrom = Math.max(listedFrom, reached);
    if (stop) break;
    listed++;
  }
  // an account never listed leaves the whole window unsearched
  if (stop && listed < accounts.length - 1) listedFrom = s.before;

  // 2. each transaction, newest first, until the budget runs out
  const order = [...sigs.values()].filter((x) => x.t >= listedFrom).sort((a, b) => b.t - a.t);
  const results = await pool(order, TX_POOL, (x) => getTx(ctx, x.sig));
  const found: Array<Candidate & { raw: bigint }> = [];
  let checkedFrom = listedFrom;
  for (let i = 0; i < order.length; i++) {
    const r = results[i];
    const x = order[i]!;
    if (!r || !r.ok) {
      // not started (an earlier one failed), out of budget, or refused: the search ends just after this one
      const err = r?.error;
      if (err !== undefined && !(err instanceof OutOfRequests) && !(err instanceof ChainScanError)) throw err;
      if (err instanceof ChainScanError && err.kind === "aborted") throw err;
      if (!stop) {
        stop = err instanceof ChainScanError ? "error" : "cap";
        if (err instanceof ChainScanError) error = err.message;
      }
      checkedFrom = Math.max(checkedFrom, x.t + 1);
      break;
    }
    const a = r.value;
    if (!a.ok || !isRec(a.result)) continue; // one unreadable transaction does not end the search
    const d = deltas(a.result.meta, mint);
    if (!d || (isRec(a.result.meta) && a.result.meta.err !== null && a.result.meta.err !== undefined)) continue;
    const mine = d.get(s.to) ?? 0n;
    if (mine <= 0n) continue;
    const match = matchOf(mine, s.want, s.token);
    if (!match) continue;
    const from = senderOf(d);
    found.push({ tx: x.sig, url: net.txUrl(x.sig), amount: formatUnits(mine, s.token.decimals), ...(from ? { from } : {}), at: iso(x.t), state: x.final ? "final" : "seen", match, raw: mine });
  }

  // 3. confirmations for those not final yet: one request for all
  const open = found.filter((c) => c.state !== "final");
  for (let i = 0; i < open.length; i += STATUS_BATCH) {
    const batch = open.slice(i, i + STATUS_BATCH);
    try {
      const a = await rpc(ctx, "getSignatureStatuses", [batch.map((c) => c.tx)]);
      const vals = a.ok && isRec(a.result) && Array.isArray(a.result.value) ? a.result.value : [];
      batch.forEach((c, j) => {
        const v = vals[j];
        if (!isRec(v)) return;
        if (v.confirmationStatus === "finalized") c.state = "final";
        if (typeof v.confirmations === "number") c.confirmations = v.confirmations;
      });
    } catch (e) {
      if (!(e instanceof OutOfRequests) && !(e instanceof ChainScanError)) throw e;
      break;
    }
  }

  const candidates = rank(found, s.want, (a, b) => a === b);
  if (!stop) return { candidates, complete: true, searchedFrom: iso(s.after) };
  const from = Math.min(s.before, Math.max(s.after, checkedFrom));
  const span = from >= s.before ? "searched nothing" : `searched only the last ${spanText(s.before - from)} of the window`;
  const why = stop === "cap" ? `the cap of ${s.maxRequests} requests was reached` : (error ?? "the node stopped answering");
  return { candidates, complete: false, searchedFrom: iso(from), note: `${span}: ${why}`, ...(error ? { error } : {}) };
}
