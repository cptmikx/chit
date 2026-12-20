// Ethereum and Base: USDC is an ERC-20 contract, so a payment is a Transfer event that contract emits. Read with
// plain JSON-RPC (https://ethereum.org/en/developers/docs/apis/json-rpc/):
//   checkTx      eth_getTransactionByHash (blockNumber null = still in the mempool), then the receipt's logs, the
//                head, and the "finalized" block tag.
//   findTransfer eth_getLogs on the USDC contract, Transfer topic, topic2 = the payee, over the blocks of the window,
//                newest first, in chunks the endpoint accepts.
// Final: at or below the block the node tags "finalized". Ethereum: two epochs of attestations (~13 min). Base: the
// L1 batch holding the block is itself finalized on Ethereum (~20 min, "in practice impossible to reverse":
// https://docs.base.org/base-chain/network-information/transaction-finality); before that, an L2 block is "seen".

import {
  ChainScanError,
  type Candidate,
  type Ctx,
  type FindResult,
  formatUnits,
  hexBig,
  hexNum,
  iso,
  isRec,
  matchOf,
  OutOfRequests,
  rank,
  rpc,
  type RpcAnswer,
  type Search,
  shortAddress,
  spanText,
  type TxCheck,
  unreadable,
} from "./common.ts";
import type { EvmNetwork, TokenInfo } from "./networks.ts";

/** keccak256("Transfer(address,address,uint256)"), the ERC-20 Transfer event (EIP-20). */
export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** transfer(address,uint256) and transferFrom(address,address,uint256): the calls readable before the block. */
const SEL_TRANSFER = "0xa9059cbb";
const SEL_TRANSFER_FROM = "0x23b872dd";

/** publicnode's answer for history it does not keep (also for an unknown hash on Base). */
const ARCHIVE_RE = /archive|personal token|pruned|missing trie node|history.{0,20}(not available|unavailable|expired)/i;
/** an eth_getLogs request over more blocks (or results) than the node serves at once */
const RANGE_RE = /range|too (large|many|big)|more than \d+|limited to|exceed/i;

export const addressTopic = (a: string): string => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;

function topicAddress(t: unknown): string | null {
  return typeof t === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(t) ? `0x${t.slice(26).toLowerCase()}` : null;
}

const isAddr = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const hex = (n: number): string => `0x${n.toString(16)}`;

interface Move {
  from: string;
  to: string;
  raw: bigint;
}

/** The token's Transfer events among some logs; any other log, or a malformed one, is skipped. null: not a list. */
function movesOf(logs: unknown, contract: string): Array<Move & { log: Record<string, unknown> }> | null {
  if (!Array.isArray(logs)) return null;
  const out: Array<Move & { log: Record<string, unknown> }> = [];
  for (const l of logs) {
    if (!isRec(l) || l.removed === true) continue; // removed: undone by a reorg
    if (typeof l.address !== "string" || l.address.toLowerCase() !== contract) continue; // only the real USDC counts
    const t = l.topics;
    if (!Array.isArray(t) || t.length !== 3 || String(t[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
    const from = topicAddress(t[1]);
    const to = topicAddress(t[2]);
    const raw = typeof l.data === "string" && /^0x[0-9a-fA-F]{64}$/.test(l.data) ? BigInt(l.data) : null;
    if (!from || !to || raw === null) continue;
    out.push({ from, to, raw, log: l });
  }
  return out;
}

/** A direct transfer or transferFrom call to the token, read from the transaction's input. */
function decodeCall(input: unknown, sender: string | undefined): Move | null {
  if (typeof input !== "string" || !/^0x[0-9a-fA-F]*$/.test(input)) return null;
  const s = input.toLowerCase();
  const word = (i: number): string => `0x${s.slice(10 + 64 * i, 74 + 64 * i)}`;
  if (s.startsWith(SEL_TRANSFER) && s.length >= 138 && sender) {
    const to = topicAddress(word(0));
    return to ? { from: sender, to, raw: BigInt(word(1)) } : null;
  }
  if (s.startsWith(SEL_TRANSFER_FROM) && s.length >= 202) {
    const from = topicAddress(word(0));
    const to = topicAddress(word(1));
    return from && to ? { from, to, raw: BigInt(word(2)) } : null;
  }
  return null;
}

/** What a transaction moved instead, in a few words. */
function describe(moves: Move[], value: bigint, net: EvmNetwork, token: TokenInfo): string {
  if (moves.length > 0) {
    const by = new Map<string, bigint>();
    for (const m of moves) by.set(m.to, (by.get(m.to) ?? 0n) + m.raw);
    const [top, amt] = [...by].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))[0]!;
    const more = by.size > 1 ? ` (and some to ${by.size - 1} other address${by.size > 2 ? "es" : ""})` : "";
    return `moved ${formatUnits(amt, token.decimals)} ${token.symbol} to ${shortAddress(top)}${more}, none to this address`;
  }
  if (value > 0n) return `moved ${formatUnits(value, 18)} ${net.nativeSymbol} and no ${token.symbol}`;
  return `moved no ${token.symbol}`;
}

export async function checkEvm(ctx: Ctx, net: EvmNetwork, token: TokenInfo, to: string, tx: string): Promise<TxCheck> {
  const base = { tx, url: net.txUrl(tx) };
  const payee = to.toLowerCase();
  const contract = token.contract!;
  const got = await rpc(ctx, "eth_getTransactionByHash", [tx]);
  if (!got.ok) {
    if (ARCHIVE_RE.test(got.message)) return { ...base, state: "not_found", note: `the public ${net.label} node doesn't know this transaction (it keeps only recent history)` };
    return { ...base, state: "not_found", error: unreadable(net, got.message) };
  }
  if (got.result === null) return { ...base, state: "not_found", note: `not known to the ${net.label} node: not sent yet, dropped, or sent on another network` };
  const t = got.result;
  if (!isRec(t) || typeof t.hash !== "string" || t.hash.toLowerCase() !== tx) return { ...base, state: "not_found", error: unreadable(net, "the transaction") };
  const sender = isAddr(t.from) ? t.from.toLowerCase() : undefined;
  const callee = isAddr(t.to) ? t.to.toLowerCase() : null;
  const value = hexBig(t.value) ?? 0n;
  const call = callee === contract ? decodeCall(t.input, sender) : null;
  const plainSend = callee !== contract && (t.input === "0x" || t.input === "") && value > 0n;
  const fromCall = (c: Move): string => `${formatUnits(c.raw, token.decimals)} ${token.symbol} to ${shortAddress(c.to)}`;

  if (t.blockNumber === null || t.blockNumber === undefined) {
    // In the mempool. Only a direct call to the token can be read before the block; a smart wallet or a router shows
    // what it moved once the block is there. (Base's mempool is private to its sequencer: its public nodes rarely
    // see a transaction before its block, 200 ms later.)
    if (call) {
      if (call.to === payee) return { ...base, state: "pending", amount: formatUnits(call.raw, token.decimals), from: call.from, to };
      return { ...base, state: "wrong_transfer", from: call.from, note: `sends ${fromCall(call)}, not to this address (not in a block yet)` };
    }
    if (plainSend) return { ...base, state: "wrong_transfer", from: sender, note: `sends ${formatUnits(value, 18)} ${net.nativeSymbol} and no ${token.symbol} (not in a block yet)` };
    return { ...base, state: "pending", from: sender, note: "waiting for a block; what it moves shows once it is in one" };
  }

  const bn = hexNum(t.blockNumber);
  if (bn === null) return { ...base, state: "not_found", error: unreadable(net, "the block number") };
  const known = hexNum(t.blockTimestamp); // publicnode adds it; plain nodes may not
  const none: Promise<RpcAnswer | null> = Promise.resolve(null);
  const [rc, head, fin, blk] = await Promise.all([
    rpc(ctx, "eth_getTransactionReceipt", [tx]),
    rpc(ctx, "eth_blockNumber", []),
    rpc(ctx, "eth_getBlockByNumber", ["finalized", false]),
    known === null ? rpc(ctx, "eth_getBlockByNumber", [hex(bn), false]) : none,
  ]);
  const ts = known ?? (blk?.ok && isRec(blk.result) ? hexNum(blk.result.timestamp) : null);
  const headN = head.ok ? hexNum(head.result) : null;
  const finN = fin.ok && isRec(fin.result) ? hexNum(fin.result.number) : null;
  const when = {
    ...(ts !== null ? { at: iso(ts) } : {}),
    ...(headN !== null && headN >= bn ? { confirmations: headN - bn + 1 } : {}),
  };
  const state = finN !== null && bn <= finN ? "final" : "seen";
  if (!rc.ok) return { ...base, state: "not_found", error: unreadable(net, rc.message) };
  if (rc.result === null) {
    // The public Ethereum node drops receipts after 3 to 7 days but keeps the transactions: a direct transfer can
    // still be read from its input, though whether it succeeded can't be checked any more.
    const old = "the public node no longer keeps this transaction's receipt";
    if (call && call.to === payee) return { ...base, state, amount: formatUnits(call.raw, token.decimals), from: call.from, to, ...when, note: `${old}: the amount is read from the transaction itself, and whether it succeeded can't be checked` };
    if (call) return { ...base, state: "wrong_transfer", from: call.from, ...when, note: `sent ${fromCall(call)}, not to this address` };
    if (plainSend) return { ...base, state: "wrong_transfer", from: sender, ...when, note: `moved ${formatUnits(value, 18)} ${net.nativeSymbol} and no ${token.symbol}` };
    return { ...base, state, from: sender, ...when, note: `${old}, so what it moved can't be read` };
  }
  const r = rc.result;
  if (!isRec(r)) return { ...base, state: "not_found", error: unreadable(net, "the receipt") };
  if (r.status === "0x0") return { ...base, state: "failed", from: sender, ...when, note: "the transaction failed and moved nothing" };
  const moves = movesOf(r.logs, contract);
  if (moves === null) return { ...base, state: "not_found", error: unreadable(net, "the receipt's logs") };
  const incoming = moves.filter((m) => m.to === payee);
  const total = incoming.reduce((s, m) => s + m.raw, 0n);
  if (total > 0n) {
    const top = incoming.reduce((a, b) => (b.raw > a.raw ? b : a));
    return { ...base, state, amount: formatUnits(total, token.decimals), from: top.from, to, ...when };
  }
  return { ...base, state: "wrong_transfer", from: sender, ...when, note: describe(moves, value, net, token) };
}

/** The block count a node names in its "range too large" answer, when smaller than the one we asked for; else half. */
function smallerRange(message: string, current: number): number {
  const named = (message.match(/\d+/g) ?? []).map(Number).filter((n) => n > 0 && n < current);
  return Math.max(1, named.length > 0 ? Math.max(...named) : Math.floor(current / 2));
}

interface Hit {
  tx: string;
  n: number;
  t: number | null;
  from: string;
  raw: bigint;
}

/**
 * Incoming USDC transfers to `to` within the window, from eth_getLogs. A transfer still in the mempool can't be found
 * this way: plain JSON-RPC has no index of pending transactions by recipient (and Base's mempool is private). With
 * the transaction's hash, checkTx can see it.
 */
export async function findEvm(ctx: Ctx, net: EvmNetwork, s: Search, logRange: number | undefined): Promise<FindResult> {
  const contract = s.token.contract!;
  const payee = s.to.toLowerCase();
  const [headA, finA] = await Promise.all([rpc(ctx, "eth_getBlockByNumber", ["latest", false]), rpc(ctx, "eth_getBlockByNumber", ["finalized", false])]);
  const head = headA.ok && isRec(headA.result) ? { n: hexNum(headA.result.number), t: hexNum(headA.result.timestamp) } : null;
  if (!head || head.n === null || head.t === null) {
    return { candidates: [], complete: false, searchedFrom: iso(s.before), error: unreadable(net, headA.ok ? "the latest block" : headA.message) };
  }
  const L = head.n;
  const TL = head.t;
  const fin = finA.ok && isRec(finA.result) ? { n: hexNum(finA.result.number), t: hexNum(finA.result.timestamp) } : null;
  const F = fin?.n ?? null;
  // Seconds per block, measured between the finalized block and the head. The range errs wide: its start uses the
  // faster of measured and nominal (more blocks back), its end the slower; a block too many costs a little more
  // searching, one too few could miss the payment.
  const measured = F !== null && fin?.t != null && L > F && TL > fin.t ? (TL - fin.t) / (L - F) : net.blockSeconds;
  const fast = Math.min(net.blockSeconds, measured);
  const slow = Math.max(net.blockSeconds, measured);
  const back = (t: number, spb: number): number => Math.max(0, Math.floor((TL - t) / spb));
  const margin = (blocks: number): number => Math.ceil(blocks * 0.02) + 2;
  const toBlock = s.before >= TL ? L : Math.min(L, L - back(s.before, slow) + margin(back(s.before, slow)));
  const fromBlock = Math.max(0, L - back(s.after, fast) - margin(back(s.after, fast)));
  const timeOf = (n: number): number => TL - (L - n) * measured;

  let range = Math.max(1, Math.floor(logRange ?? net.logRange));
  let hi = toBlock;
  let searchedLo = toBlock + 1;
  let archiveShrinks = 0;
  let stop: "cap" | "depth" | "error" | undefined;
  let error: string | undefined;
  const hits: Hit[] = [];
  while (hi >= fromBlock) {
    const lo = Math.max(fromBlock, hi - range + 1);
    let a: RpcAnswer;
    try {
      a = await rpc(ctx, "eth_getLogs", [{ address: contract, topics: [TRANSFER_TOPIC, null, addressTopic(payee)], fromBlock: hex(lo), toBlock: hex(hi) }]);
    } catch (e) {
      if (e instanceof OutOfRequests) {
        stop = "cap";
        break;
      }
      // a refusal halfway still leaves what was searched worth reporting
      if (e instanceof ChainScanError && e.kind !== "aborted" && searchedLo <= toBlock) {
        stop = "error";
        error = e.message;
        break;
      }
      throw e;
    }
    if (!a.ok) {
      if (ARCHIVE_RE.test(a.message)) {
        // the node's history may end inside this chunk: halve it twice before giving up on older blocks
        if (archiveShrinks < 2 && hi - lo >= 100) {
          archiveShrinks++;
          range = Math.ceil((hi - lo + 1) / 2);
          continue;
        }
        stop = "depth";
        break;
      }
      if (RANGE_RE.test(a.message) && hi > lo) {
        range = smallerRange(a.message, hi - lo + 1);
        continue;
      }
      stop = "error";
      error = unreadable(net, a.message);
      break;
    }
    const moves = movesOf(a.result, contract);
    if (moves === null) {
      stop = "error";
      error = unreadable(net, "the logs");
      break;
    }
    for (const m of moves) {
      const n = hexNum(m.log.blockNumber);
      const txh = typeof m.log.transactionHash === "string" ? m.log.transactionHash.toLowerCase() : null;
      if (n === null || !txh || !/^0x[0-9a-f]{64}$/.test(txh) || m.to !== payee) continue;
      hits.push({ tx: txh, n, t: hexNum(m.log.blockTimestamp), from: m.from, raw: m.raw });
    }
    searchedLo = lo;
    hi = lo - 1;
  }

  // one transaction may pay twice (a batch): its transfers to the payee add up
  const byTx = new Map<string, Hit & { top: bigint }>();
  for (const h of hits) {
    const prev = byTx.get(h.tx);
    if (!prev) byTx.set(h.tx, { ...h, top: h.raw });
    else {
      prev.raw += h.raw;
      if (h.raw > prev.top) {
        prev.top = h.raw;
        prev.from = h.from;
      }
    }
  }
  const found: Array<Candidate & { raw: bigint }> = [];
  for (const h of byTx.values()) {
    const match = matchOf(h.raw, s.want, s.token);
    if (!match) continue;
    let t = h.t;
    if (t === null) {
      // a node that does not put blockTimestamp on logs: the block's own time, when the budget allows
      try {
        const b = await rpc(ctx, "eth_getBlockByNumber", [hex(h.n), false]);
        t = b.ok && isRec(b.result) ? hexNum(b.result.timestamp) : null;
      } catch (e) {
        if (!(e instanceof OutOfRequests) && !(e instanceof ChainScanError)) throw e;
      }
    }
    const when = t ?? Math.round(timeOf(h.n));
    if (when < s.after || when > s.before) continue;
    found.push({
      tx: h.tx,
      url: net.txUrl(h.tx),
      amount: formatUnits(h.raw, s.token.decimals),
      from: h.from,
      at: iso(when),
      state: F !== null && h.n <= F ? "final" : "seen",
      confirmations: L - h.n + 1,
      match,
      raw: h.raw,
    });
  }
  const candidates = rank(found, s.want, (a, b) => a.toLowerCase() === b.toLowerCase());
  if (!stop) return { candidates, complete: true, searchedFrom: iso(s.after) };
  const from = searchedLo > toBlock ? s.before : Math.max(s.after, Math.min(s.before, Math.round(timeOf(searchedLo))));
  const span = from >= s.before ? "searched nothing" : `searched only the last ${spanText(s.before - from)} of the window`;
  const why =
    stop === "cap" ? `the cap of ${s.maxRequests} requests was reached` : stop === "depth" ? `the public ${net.label} node keeps no older logs` : (error ?? "the node stopped answering");
  return { candidates, complete: false, searchedFrom: iso(from), note: `${span}: ${why}`, ...(error ? { error } : {}) };
}
