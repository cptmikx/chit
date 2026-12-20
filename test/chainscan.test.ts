// Payment lookups on chain (src/server/chainscan). Offline: fetch is faked, answering JSON-RPC requests from
// fixtures shaped like the real nodes' answers (captured with scripts/chain-probe.ts on Dec 16 2026), with every
// address, hash and signature replaced by an obviously made-up one that still passes the format checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ChainScanError,
  checkTx,
  endpointsFromEnv,
  findTransfer,
  formatUnits,
  NETWORKS,
  parseTxRef,
  parseUnits,
  shortAddress,
  type ChainOptions,
} from "../src/server/chainscan/index.ts";
import { base58Decode, base58Encode } from "../src/server/chainscan/codecs.ts";
import { TRANSFER_TOPIC } from "../src/server/chainscan/evm.ts";
import { isSolanaKey } from "../src/server/chainscan/networks.ts";

// ------------------------------------------------------------------------------------------------- the fake fetch

interface Call {
  url: string;
  method: string;
  body: any;
  bytes: number;
}
type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | "hang";
type Answer = (url: string, body: any) => Reply | Promise<Reply>;

function fakeFetch(answer: Answer, calls: Call[] = []): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const raw = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method: init?.method ?? "GET", body: raw ? JSON.parse(raw) : undefined, bytes: raw ? Buffer.byteLength(raw) : 0 });
    const r = await answer(url, raw ? JSON.parse(raw) : undefined);
    if (r === "hang") {
      return new Promise((_, reject) => {
        const s = init?.signal;
        if (s?.aborted) reject(s.reason);
        s?.addEventListener("abort", () => reject(s.reason), { once: true });
      });
    }
    return new Response(r.text ?? JSON.stringify(r.json), { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
}

/** A JSON-RPC error a node answers with (some send it with HTTP 403 or 429). */
class RpcFail {
  code: number;
  message: string;
  status: number;
  constructor(code: number, message: string, status = 200) {
    this.code = code;
    this.message = message;
    this.status = status;
  }
}

function jsonRpc(handle: (method: string, params: any[]) => unknown): Answer {
  return (_url, body) => {
    const out = handle(body.method, body.params);
    if (out instanceof RpcFail) return { status: out.status, json: { jsonrpc: "2.0", id: body.id, error: { code: out.code, message: out.message } } };
    return { json: { jsonrpc: "2.0", id: body.id, result: out } };
  };
}

const options = (answer: Answer, calls: Call[] = [], extra: ChainOptions = {}): ChainOptions => ({ fetch: fakeFetch(answer, calls), retryDelayMs: 0, pace: false, ...extra });

async function rejects(p: Promise<unknown>, kind: string, message: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof ChainScanError, `a ChainScanError, not ${String(e)}`);
    assert.equal(e.kind, kind);
    assert.match(e.message, message);
    return true;
  });
}

// ------------------------------------------------------------------------------------------------------- EVM fixtures

const ANA = "0x00000000000000000000000000000000000a11ce";
const BEN = "0x0000000000000000000000000000000000000b0b";
const CY = "0x00000000000000000000000000000000000000c7";
const SMART_WALLET = "0x0000000000000000000000000000000000005a1e";
const FAKE_USDC = "0x000000000000000000000000000000000000f4ce";
const h = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
const hex = (n: number | bigint): string => `0x${n.toString(16)}`;
const word = (v: bigint): string => `0x${v.toString(16).padStart(64, "0")}`;
const topic = (a: string): string => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
const units = (s: string, d = 6): bigint => parseUnits(s, d)!.raw;
const transferInput = (to: string, raw: bigint): string => `0xa9059cbb${topic(to).slice(2)}${word(raw).slice(2)}`;

interface LogSpec {
  n: number;
  tx: string;
  from: string;
  to: string;
  raw: bigint;
  contract?: string;
  li?: number;
}

interface EvmFake {
  net: "ethereum" | "base";
  head: number;
  headTime: number;
  finalized: number;
  spb: number;
  txs?: Record<string, unknown>;
  receipts?: Record<string, unknown>;
  logs?: LogSpec[];
  /** "exceed maximum block range: N" past N blocks (Base publicnode: 50,000) */
  maxRange?: number;
  /** no logs older than head - depth (Ethereum publicnode: ~10,000), with HTTP 403 */
  depth?: number;
  /** a node that does not add blockTimestamp to logs */
  noTimestamps?: boolean;
  /** Base publicnode: an unknown hash gets the archive error, not null */
  unknownIsArchive?: boolean;
}

const ARCHIVE = "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode";

function evmTime(c: EvmFake, n: number): number {
  return c.headTime - Math.round((c.head - n) * c.spb);
}

function logJson(c: EvmFake, l: LogSpec): Record<string, unknown> {
  return {
    address: l.contract ?? NETWORKS[c.net].tokens.USDC!.contract,
    topics: [TRANSFER_TOPIC, topic(l.from), topic(l.to)],
    data: word(l.raw),
    blockNumber: hex(l.n),
    transactionHash: l.tx,
    transactionIndex: "0x0",
    blockHash: h(1_000_000 + l.n),
    logIndex: hex(l.li ?? 0),
    removed: false,
    ...(c.noTimestamps ? {} : { blockTimestamp: hex(evmTime(c, l.n)) }),
  };
}

/** eth_getTransactionByHash's shape (type 2 transaction); blockNumber null while pending. */
function evmTx(c: EvmFake, o: { hash: string; from: string; to: string; input?: string; value?: bigint; n: number | null }): Record<string, unknown> {
  const mined = o.n !== null;
  return {
    type: "0x2",
    chainId: hex(c.net === "base" ? 8453 : 1),
    nonce: "0x2a",
    gas: "0x186a0",
    maxFeePerGas: "0x3b9aca00",
    maxPriorityFeePerGas: "0x5f5e100",
    to: o.to,
    value: hex(o.value ?? 0n),
    accessList: [],
    input: o.input ?? "0x",
    r: h(0xaa),
    s: h(0xbb),
    yParity: "0x1",
    v: "0x1",
    hash: o.hash,
    blockHash: mined ? h(1_000_000 + o.n!) : null,
    blockNumber: mined ? hex(o.n!) : null,
    transactionIndex: mined ? "0x3" : null,
    from: o.from,
    gasPrice: "0x3b9aca00",
    ...(mined ? { blockTimestamp: hex(evmTime(c, o.n!)) } : {}),
  };
}

function evmReceipt(c: EvmFake, o: { hash: string; from: string; to: string; n: number; status?: string; logs?: LogSpec[] }): Record<string, unknown> {
  return {
    type: "0x2",
    status: o.status ?? "0x1",
    cumulativeGasUsed: "0x5208",
    logs: (o.logs ?? []).map((l) => logJson(c, l)),
    logsBloom: `0x${"0".repeat(512)}`,
    transactionHash: o.hash,
    transactionIndex: "0x3",
    blockHash: h(1_000_000 + o.n),
    blockNumber: hex(o.n),
    gasUsed: "0xfde8",
    effectiveGasPrice: "0x3b9aca00",
    from: o.from,
    to: o.to,
    contractAddress: null,
  };
}

function evmNode(c: EvmFake): Answer {
  const contract = NETWORKS[c.net].tokens.USDC!.contract!;
  const block = (n: number) => ({ number: hex(n), hash: h(1_000_000 + n), parentHash: h(999_999 + n), timestamp: hex(evmTime(c, n)), transactions: [] });
  return jsonRpc((method, params) => {
    switch (method) {
      case "eth_blockNumber":
        return hex(c.head);
      case "eth_getBlockByNumber": {
        const tag = params[0] as string;
        return block(tag === "latest" ? c.head : tag === "finalized" ? c.finalized : parseInt(tag, 16));
      }
      case "eth_getTransactionByHash": {
        const t = c.txs?.[params[0]];
        if (t === undefined && c.unknownIsArchive) return new RpcFail(-32602, ARCHIVE, 403);
        return t ?? null;
      }
      case "eth_getTransactionReceipt":
        return c.receipts?.[params[0]] ?? null;
      case "eth_getLogs": {
        const f = params[0];
        const lo = parseInt(f.fromBlock, 16);
        const hi = parseInt(f.toBlock, 16);
        assert.equal(f.address, contract, "logs are asked of the real USDC contract only");
        assert.equal(f.topics[0], TRANSFER_TOPIC);
        if (c.depth !== undefined && lo < c.head - c.depth) return new RpcFail(-32602, ARCHIVE, 403);
        if (c.maxRange !== undefined && hi - lo + 1 > c.maxRange) {
          // Base publicnode's wording, and cloudflare-eth's (whose code is a bigger number than the cap it names)
          return c.maxRange === 2000 ? new RpcFail(-32701, `exceed maximum block range: ${c.maxRange}`) : new RpcFail(-32047, `Invalid eth_getLogs request. 'fromBlock'-'toBlock' range too large. Max range: ${c.maxRange}`);
        }
        return (c.logs ?? []).filter((l) => (l.contract ?? contract) === contract && l.n >= lo && l.n <= hi && topic(l.to) === f.topics[2]).map((l) => logJson(c, l));
      }
    }
    throw new Error(`unexpected ${method}`);
  });
}

/** Base around block 71,370,000: 200 ms blocks, finalized ~20 minutes back. */
function baseChain(extra: Partial<EvmFake> = {}): EvmFake {
  return { net: "base", head: 71_370_000, headTime: 1_797_464_400, finalized: 71_363_600, spb: 0.2, ...extra };
}

/** Ethereum: 12 s blocks, finalized ~13 minutes back. */
function ethChain(extra: Partial<EvmFake> = {}): EvmFake {
  return { net: "ethereum", head: 26_646_000, headTime: 1_797_464_400, finalized: 26_645_935, spb: 12, ...extra };
}

/** A transfer of USDC to Ana, mined at block n, as tx + receipt fixtures. */
function minedTransfer(c: EvmFake, hash: string, n: number, amount: string, to = ANA, from = BEN): void {
  const contract = NETWORKS[c.net].tokens.USDC!.contract!;
  c.txs = { ...c.txs, [hash]: evmTx(c, { hash, from, to: contract, input: transferInput(to, units(amount)), n }) };
  c.receipts = { ...c.receipts, [hash]: evmReceipt(c, { hash, from, to: contract, n, logs: [{ n, tx: hash, from, to, raw: units(amount) }] }) };
}

// ------------------------------------------------------------------------------------------------------ EVM checkTx

test("EVM checkTx: pending (mempool) reads a direct transfer call; to another address it is a wrong transfer", async () => {
  const c = baseChain();
  const usdc = NETWORKS.base.tokens.USDC!.contract!;
  c.txs = {
    [h(1)]: evmTx(c, { hash: h(1), from: BEN, to: usdc, input: transferInput(ANA, units("131.20")), n: null }),
    [h(2)]: evmTx(c, { hash: h(2), from: BEN, to: usdc, input: transferInput(CY, units("131.20")), n: null }),
    [h(3)]: evmTx(c, { hash: h(3), from: BEN, to: SMART_WALLET, input: "0x1fad948c0000", n: null }),
    [h(4)]: evmTx(c, { hash: h(4), from: BEN, to: ANA, value: 50_000_000_000_000_000n, n: null }),
  };
  const calls: Call[] = [];
  const o = options(evmNode(c), calls);
  const p = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(1) }, o);
  assert.deepEqual(p, { tx: h(1), url: `https://basescan.org/tx/${h(1)}`, state: "pending", amount: "131.20", from: BEN, to: ANA });
  assert.equal(calls.length, 1, "a pending transaction costs one request");
  const w = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(2) }, o);
  assert.equal(w.state, "wrong_transfer");
  assert.match(w.note!, /sends 131\.20 USDC to 0x0000…00c7, not to this address \(not in a block yet\)/);
  const sw = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(3) }, o);
  assert.equal(sw.state, "pending", "a smart-wallet call can't be read before its block");
  assert.equal(sw.amount, undefined);
  assert.match(sw.note!, /once it is in one/);
  const eth = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(4) }, o);
  assert.equal(eth.state, "wrong_transfer");
  assert.match(eth.note!, /sends 0\.05 ETH and no USDC/);
});

test("EVM checkTx: seen in a block, then final at the finalized tag; confirmations count the block itself", async () => {
  const c = baseChain();
  minedTransfer(c, h(10), c.head - 2, "131.20");
  minedTransfer(c, h(11), c.finalized - 5, "131.2");
  const calls: Call[] = [];
  const o = options(evmNode(c), calls);
  const seen = await checkTx({ network: "base", token: "usdc", to: ANA, tx: `https://basescan.org/tx/${h(10)}` }, o);
  assert.deepEqual(seen, {
    tx: h(10),
    url: `https://basescan.org/tx/${h(10)}`,
    state: "seen",
    amount: "131.20",
    from: BEN,
    to: ANA,
    at: new Date((c.headTime - 0) * 1000).toISOString(),
    confirmations: 3,
  });
  assert.equal(calls.length, 4, "transaction, receipt, head and the finalized block (the time comes with the transaction)");
  const fin = await checkTx({ network: "base", token: "USDC", to: ANA.toUpperCase().replace("0X", "0x"), tx: h(11) }, o);
  assert.equal(fin.state, "final");
  assert.equal(fin.amount, "131.20");
  assert.equal(fin.confirmations, c.head - (c.finalized - 5) + 1);
});

test("EVM checkTx: failed, not found, wrong transfer, a look-alike token, and an old one whose receipt is gone", async () => {
  const c = ethChain();
  const usdc = NETWORKS.ethereum.tokens.USDC!.contract!;
  const n = c.head - 1;
  c.txs = {
    [h(20)]: evmTx(c, { hash: h(20), from: BEN, to: usdc, input: transferInput(ANA, units("5")), n }),
    [h(21)]: evmTx(c, { hash: h(21), from: BEN, to: usdc, input: transferInput(CY, units("131.20")), n }),
    [h(22)]: evmTx(c, { hash: h(22), from: BEN, to: FAKE_USDC, input: transferInput(ANA, units("131.20")), n }),
    [h(23)]: evmTx(c, { hash: h(23), from: BEN, to: usdc, input: transferInput(ANA, units("131.20")), n: c.head - 40_000 }),
    [h(24)]: evmTx(c, { hash: h(24), from: BEN, to: ANA, value: 10n ** 18n, n }),
  };
  c.receipts = {
    [h(20)]: evmReceipt(c, { hash: h(20), from: BEN, to: usdc, n, status: "0x0" }),
    [h(21)]: evmReceipt(c, { hash: h(21), from: BEN, to: usdc, n, logs: [{ n, tx: h(21), from: BEN, to: CY, raw: units("131.20") }] }),
    [h(22)]: evmReceipt(c, { hash: h(22), from: BEN, to: FAKE_USDC, n, logs: [{ n, tx: h(22), from: BEN, to: ANA, raw: units("131.20"), contract: FAKE_USDC }] }),
    [h(24)]: evmReceipt(c, { hash: h(24), from: BEN, to: ANA, n }),
  };
  const o = options(evmNode(c));
  const q = (tx: string) => checkTx({ network: "ethereum", token: "USDC", to: ANA, tx }, o);
  const failed = await q(h(20));
  assert.equal(failed.state, "failed");
  assert.equal(failed.amount, undefined);
  assert.equal(failed.confirmations, 2);
  const missing = await q(h(99));
  assert.equal(missing.state, "not_found");
  assert.equal(missing.url, `https://etherscan.io/tx/${h(99)}`, "the link is given even when not found");
  assert.match(missing.note!, /not sent yet, dropped, or sent on another network/);
  const wrong = await q(h(21));
  assert.equal(wrong.state, "wrong_transfer");
  assert.equal(wrong.note, "moved 131.20 USDC to 0x0000…00c7, none to this address");
  const lookalike = await q(h(22));
  assert.equal(lookalike.state, "wrong_transfer", "a Transfer event from another contract is not USDC");
  assert.equal(lookalike.note, "moved no USDC");
  const old = await q(h(23));
  assert.equal(old.state, "final");
  assert.equal(old.amount, "131.20");
  assert.match(old.note!, /no longer keeps this transaction's receipt/);
  const ether = await q(h(24));
  assert.equal(ether.state, "wrong_transfer");
  assert.equal(ether.note, "moved 1.00 ETH and no USDC");
});

test("EVM checkTx: Base's archive answer for an unknown hash is not found; malformed answers never throw", async () => {
  const c = baseChain({ unknownIsArchive: true });
  const nf = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(5) }, options(evmNode(c)));
  assert.equal(nf.state, "not_found");
  assert.match(nf.note!, /keeps only recent history/);
  assert.equal(nf.error, undefined);
  const junk = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(5) }, options(() => ({ json: { jsonrpc: "2.0", id: 1, result: { foo: 1 } } })));
  assert.equal(junk.state, "not_found");
  assert.match(junk.error!, /^Base: the node's answer could not be read/);
  const html = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(5) }, options(() => ({ text: "<html>maintenance</html>" })));
  assert.equal(html.state, "not_found");
  assert.match(html.error!, /not a JSON-RPC answer/);
});

// ------------------------------------------------------------------------------------------------- EVM findTransfer

const iso = (t: number): string => new Date(t * 1000).toISOString();

test("EVM findTransfer: exact before close, none left out; a payment in two transfers adds up; window edges hold", async () => {
  const c = baseChain();
  const at = (secondsAgo: number) => c.head - secondsAgo * 5;
  c.logs = [
    { n: at(600), tx: h(1), from: BEN, to: ANA, raw: units("128.00") }, // close: -2.4 %
    { n: at(300), tx: h(2), from: CY, to: ANA, raw: units("131.20") }, // exact
    { n: at(200), tx: h(3), from: BEN, to: ANA, raw: units("100.00") }, // none
    { n: at(100), tx: h(4), from: BEN, to: CY, raw: units("131.20") }, // to someone else
    { n: at(50), tx: h(5), from: BEN, to: ANA, raw: units("100.00"), li: 1 },
    { n: at(50), tx: h(5), from: BEN, to: ANA, raw: units("31.20"), li: 2 }, // tx 5 pays 131.20 in two parts
    { n: at(4000), tx: h(6), from: BEN, to: ANA, raw: units("131.20") }, // before the window
    { n: at(120), tx: h(7), from: BEN, to: ANA, raw: units("131.20"), contract: FAKE_USDC }, // not USDC
  ];
  const r = await findTransfer({ network: "base", token: "USDC", to: ANA, amount: "131.20", after: iso(c.headTime - 3600), before: iso(c.headTime) }, options(evmNode(c), [], { now: () => c.headTime * 1000 }));
  assert.equal(r.complete, true);
  assert.equal(r.note, undefined);
  assert.equal(r.searchedFrom, iso(c.headTime - 3600));
  assert.deepEqual(
    r.candidates.map((x) => [x.tx, x.match, x.amount]),
    [
      [h(5), "exact", "131.20"],
      [h(2), "exact", "131.20"],
      [h(1), "close", "128.00"],
    ],
  );
  const top = r.candidates[0]!;
  assert.equal(top.from, BEN, "the larger part names the sender");
  assert.equal(top.state, "seen");
  assert.equal(top.confirmations, 251);
  assert.equal(top.at, iso(c.headTime - 50));
  assert.equal(top.url, `https://basescan.org/tx/${h(5)}`);
});

test("EVM findTransfer: the payer's own address ranks first among equals; a tolerance of 0 keeps exact only", async () => {
  const c = baseChain();
  c.logs = [
    { n: c.head - 100, tx: h(1), from: CY, to: ANA, raw: units("131.20") },
    { n: c.head - 900, tx: h(2), from: BEN, to: ANA, raw: units("131.20") },
    { n: c.head - 50, tx: h(3), from: BEN, to: ANA, raw: units("130.00") },
  ];
  const q = { network: "base", token: "USDC", to: ANA, amount: "131.20", after: (c.headTime - 3600) * 1000, before: c.headTime * 1000, from: BEN.toUpperCase().replace("0X", "0x") };
  const r = await findTransfer(q, options(evmNode(c), [], { now: () => c.headTime * 1000 }));
  assert.deepEqual(r.candidates.map((x) => x.tx), [h(2), h(1), h(3)]);
  const strict = await findTransfer(q, options(evmNode(c), [], { now: () => c.headTime * 1000, tolerance: 0 }));
  assert.deepEqual(strict.candidates.map((x) => x.tx), [h(2), h(1)]);
});

test("EVM findTransfer: chunks the block range newest first, without gaps or overlaps", async () => {
  const c = baseChain();
  c.logs = [
    { n: c.head - 17_000, tx: h(1), from: BEN, to: ANA, raw: units("131.20") },
    { n: c.head - 3, tx: h(2), from: BEN, to: ANA, raw: units("131.20") },
  ];
  const calls: Call[] = [];
  const r = await findTransfer({ network: "base", token: "USDC", to: ANA, amount: "131.20", after: (c.headTime - 3600) * 1000 }, options(evmNode(c), calls, { now: () => c.headTime * 1000, logRange: 5000 }));
  const ranges = calls.filter((x) => x.body.method === "eth_getLogs").map((x) => [parseInt(x.body.params[0].fromBlock, 16), parseInt(x.body.params[0].toBlock, 16)] as const);
  assert.equal(ranges.length, 4, "one hour of Base is 18,000 blocks (and a margin): four chunks of 5,000");
  assert.equal(ranges[0]![1], c.head, "newest first");
  for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i]![1], ranges[i - 1]![0] - 1, "each chunk ends just below the one before");
  for (const [lo, hi] of ranges) assert.ok(hi - lo + 1 <= 5000);
  assert.ok(ranges.at(-1)![0] <= c.head - 18_000, "the oldest chunk reaches the window's start");
  assert.equal(r.complete, true);
  assert.deepEqual(r.candidates.map((x) => x.tx).sort(), [h(1), h(2)]);
});

test("EVM findTransfer: the request cap stops the search and says how far it got", async () => {
  const c = baseChain();
  c.logs = [
    { n: c.head - 1000, tx: h(1), from: BEN, to: ANA, raw: units("131.20") }, // 200 s ago: in the first chunk
    { n: c.head - 16_000, tx: h(2), from: BEN, to: ANA, raw: units("131.20") }, // 53 min ago: never reached
  ];
  const calls: Call[] = [];
  const r = await findTransfer({ network: "base", token: "USDC", to: ANA, amount: "131.20", after: (c.headTime - 3600) * 1000 }, options(evmNode(c), calls, { now: () => c.headTime * 1000, logRange: 5000, maxRequests: 4 }));
  assert.equal(calls.length, 4, "never more requests than the cap");
  assert.equal(r.complete, false);
  assert.deepEqual(r.candidates.map((x) => x.tx), [h(1)]);
  assert.equal(r.note, "searched only the last 33 minutes of the window: the cap of 4 requests was reached");
  assert.equal(r.searchedFrom, iso(c.headTime - 2000));
});

test("EVM findTransfer: a node's smaller range cap is learned from its answer; a history limit ends the search politely", async () => {
  const c = baseChain({ maxRange: 2000 });
  c.logs = [{ n: c.head - 9000, tx: h(1), from: BEN, to: ANA, raw: units("131.20") }];
  const calls: Call[] = [];
  const r = await findTransfer({ network: "base", token: "USDC", to: ANA, amount: "131.20", after: (c.headTime - 1800) * 1000 }, options(evmNode(c), calls, { now: () => c.headTime * 1000 }));
  assert.equal(r.complete, true);
  assert.deepEqual(r.candidates.map((x) => x.tx), [h(1)]);
  const sizes = calls.filter((x) => x.body.method === "eth_getLogs").map((x) => parseInt(x.body.params[0].toBlock, 16) - parseInt(x.body.params[0].fromBlock, 16) + 1);
  assert.ok(sizes[0]! > 9000, "first the whole half hour (9,000 blocks and a margin) in one request");
  assert.ok(sizes.length > 5 && sizes.slice(1).every((n) => n <= 2000), "then chunks of the 2,000 the node named");

  // three hours of Base (54,000 blocks) against a node that takes 5,000 at a time
  const wide = baseChain({ maxRange: 5000 });
  wide.logs = [{ n: wide.head - 52_000, tx: h(3), from: BEN, to: ANA, raw: units("131.20") }];
  const wideCalls: Call[] = [];
  const w = await findTransfer({ network: "base", token: "USDC", to: ANA, amount: "131.20", after: (wide.headTime - 10_800) * 1000 }, options(evmNode(wide), wideCalls, { now: () => wide.headTime * 1000 }));
  assert.equal(w.complete, true);
  assert.deepEqual(w.candidates.map((x) => x.tx), [h(3)]);
  const wideSizes = wideCalls.filter((x) => x.body.method === "eth_getLogs").map((x) => parseInt(x.body.params[0].toBlock, 16) - parseInt(x.body.params[0].fromBlock, 16) + 1);
  assert.equal(wideSizes[0], 50_000, "first the default endpoint's cap");
  assert.ok(wideSizes.slice(1).every((n) => n <= 5000), "then the cap the node named, not its error code");

  // Ethereum's public node serves logs for the newest ~10,000 blocks only
  const e = ethChain({ depth: 10_000 });
  e.logs = [{ n: e.head - 500, tx: h(2), from: BEN, to: ANA, raw: units("131.20") }];
  const deep = await findTransfer({ network: "ethereum", token: "USDC", to: ANA, amount: "131.20", after: (e.headTime - 48 * 3600) * 1000 }, options(evmNode(e), [], { now: () => e.headTime * 1000 }));
  assert.equal(deep.complete, false);
  assert.deepEqual(deep.candidates.map((x) => x.tx), [h(2)]);
  assert.match(deep.note!, /^searched only the last 33\.3 hours of the window: the public Ethereum node keeps no older logs$/);
  assert.equal(deep.error, undefined);
});

test("EVM findTransfer: a node without blockTimestamp on logs gets the block's own time", async () => {
  const c = ethChain({ noTimestamps: true });
  c.logs = [{ n: c.head - 10, tx: h(1), from: BEN, to: ANA, raw: units("131.20") }];
  const calls: Call[] = [];
  const r = await findTransfer({ network: "ethereum", token: "USDC", to: ANA, amount: "131.20", after: (c.headTime - 3600) * 1000 }, options(evmNode(c), calls, { now: () => c.headTime * 1000 }));
  assert.equal(r.candidates[0]!.at, iso(c.headTime - 120));
  assert.equal(r.candidates[0]!.state, "seen");
  assert.ok(calls.some((x) => x.body.method === "eth_getBlockByNumber" && x.body.params[0] === hex(c.head - 10)));
});

// --------------------------------------------------------------------------------------------------- Solana fixtures

// Made up, but valid base58 of the right length: 32-byte keys (43 characters), 64-byte signatures (87 characters).
const ANA_SOL = "AnaWa11et1111111111111111111111111111111111";
const BEN_SOL = "BenWa11et1111111111111111111111111111111111";
const CY_SOL = "CyWa11et11111111111111111111111111111111111";
const ANA_ACCT1 = "AnaUSDCacct11111111111111111111111111111111";
const ANA_ACCT2 = "AnaUSDCacct21111111111111111111111111111111";
const MINT = NETWORKS.solana.tokens.USDC!.contract!;
const OTHER_MINT = "FakeUSDCmint1111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const sig = (tag: string): string => `5ig${tag}${"1".repeat(84 - tag.length)}`;

interface Move {
  owner: string;
  pre?: string;
  post?: string;
  mint?: string;
}

/** getTransaction's jsonParsed shape: the token balances carry owner and mint. */
function solTx(o: { sig: string; t: number; moves: Move[]; err?: unknown; version?: number | "legacy" }): Record<string, unknown> {
  const bal = (m: Move, i: number, amount: string) => ({
    accountIndex: i + 1,
    mint: m.mint ?? MINT,
    owner: m.owner,
    programId: TOKEN_PROGRAM,
    uiTokenAmount: { amount: String(units(amount)), decimals: 6, uiAmount: Number(amount), uiAmountString: amount },
  });
  return {
    blockTime: o.t,
    meta: {
      computeUnitsConsumed: 6200,
      costUnits: 1800,
      err: o.err ?? null,
      fee: 5000,
      innerInstructions: [],
      logMessages: [],
      postBalances: [],
      postTokenBalances: o.moves.flatMap((m, i) => (m.post === undefined ? [] : [bal(m, i, m.post)])),
      preBalances: [],
      preTokenBalances: o.moves.flatMap((m, i) => (m.pre === undefined ? [] : [bal(m, i, m.pre)])),
      rewards: [],
      status: o.err ? { Err: o.err } : { Ok: null },
    },
    slot: 482_391_420,
    transaction: {
      message: { accountKeys: [{ pubkey: BEN_SOL, signer: true, source: "transaction", writable: true }], instructions: [], recentBlockhash: "Bh11111111111111111111111111111111111111111" },
      signatures: [o.sig],
    },
    transactionIndex: 7,
    version: o.version ?? 0,
  };
}

/** A USDC payment between two wallets. */
const pay = (s: string, t: number, from: string, to: string, amount: string, extra: Partial<Parameters<typeof solTx>[0]> = {}) =>
  solTx({ sig: s, t, moves: [{ owner: from, pre: "1000", post: formatUnits(units("1000") - units(amount), 6) }, { owner: to, pre: "0", post: amount }], ...extra });

interface SolFake {
  statuses?: Record<string, unknown>;
  txs?: Record<string, Record<string, unknown> | null>;
  accounts?: Record<string, string[]>;
  /** signatures per token account, newest first */
  sigs?: Record<string, Array<{ sig: string; t: number; err?: unknown; final?: boolean }>>;
}

function solNode(f: SolFake): Answer {
  return jsonRpc((method, params) => {
    const context = { apiVersion: "4.5.0", slot: 482_391_500 };
    switch (method) {
      case "getSignatureStatuses":
        return { context, value: (params[0] as string[]).map((s) => f.statuses?.[s] ?? null) };
      case "getTransaction": {
        const t = f.txs?.[params[0]] ?? null;
        const max = params[1].maxSupportedTransactionVersion;
        if (t && typeof t.version === "number" && t.version > max) {
          return new RpcFail(-32015, `Transaction version (${t.version}) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": ${t.version}`);
        }
        return t;
      }
      case "getTokenAccountsByOwner": {
        const [owner, filter] = params;
        assert.equal(filter.mint, MINT);
        return {
          context,
          value: (f.accounts?.[owner] ?? []).map((pubkey) => ({
            pubkey,
            account: {
              lamports: 2_039_280,
              data: { program: "spl-token", parsed: { info: { isNative: false, mint: MINT, owner, state: "initialized", tokenAmount: { amount: "0", decimals: 6, uiAmount: 0, uiAmountString: "0" } }, type: "account" }, space: 165 },
              owner: TOKEN_PROGRAM,
              executable: false,
              rentEpoch: 18_446_744_073_709_552_000,
              space: 165,
            },
          })),
        };
      }
      case "getSignaturesForAddress": {
        const [acct, cfg] = params;
        let list = f.sigs?.[acct] ?? [];
        if (cfg.before) list = list.slice(list.findIndex((x) => x.sig === cfg.before) + 1);
        return list.slice(0, cfg.limit).map((x, i) => ({
          blockTime: x.t,
          confirmationStatus: x.final === false ? "confirmed" : "finalized",
          err: x.err ?? null,
          memo: null,
          signature: x.sig,
          slot: 482_391_000 + i,
          transactionIndex: i,
        }));
      }
    }
    throw new Error(`unexpected ${method}`);
  });
}

const status = (level: string, confirmations: number | null, err: unknown = null) => ({ confirmationStatus: level, confirmations, err, slot: 482_391_420, status: err ? { Err: err } : { Ok: null } });

test("the made-up Solana keys and signatures pass the format checks", () => {
  for (const k of [ANA_SOL, BEN_SOL, CY_SOL, ANA_ACCT1, ANA_ACCT2, OTHER_MINT]) assert.ok(isSolanaKey(k), k);
  assert.equal(base58Decode(sig("Pay1"))!.length, 64);
  assert.equal(parseTxRef("solana", sig("Pay1")), sig("Pay1"));
});

// --------------------------------------------------------------------------------------------------- Solana checkTx

test("Solana checkTx: processed is pending, confirmed is seen, finalized is final, err is failed, unknown is not found", async () => {
  const T = 1_797_464_400;
  const f: SolFake = {
    statuses: {
      [sig("P")]: status("processed", 0),
      [sig("C")]: status("confirmed", 5),
      [sig("F")]: status("finalized", null),
      [sig("E")]: status("confirmed", 3, { InstructionError: [0, { Custom: 1 }] }),
    },
    txs: {
      [sig("C")]: pay(sig("C"), T, BEN_SOL, ANA_SOL, "131.20"),
      [sig("F")]: pay(sig("F"), T, BEN_SOL, ANA_SOL, "131.20", { version: 1 }),
      [sig("E")]: solTx({ sig: sig("E"), t: T, moves: [], err: { InstructionError: [0, { Custom: 1 }] } }),
    },
  };
  const calls: Call[] = [];
  const o = options(solNode(f), calls);
  const q = (tx: string) => checkTx({ network: "solana", token: "USDC", to: ANA_SOL, tx }, o);
  const p = await q(sig("P"));
  assert.equal(p.state, "pending");
  assert.match(p.note!, /not yet confirmed by the cluster/);
  const c = await q(`https://solscan.io/tx/${sig("C")}`);
  assert.deepEqual(c, { tx: sig("C"), url: `https://solscan.io/tx/${sig("C")}`, state: "seen", amount: "131.20", from: BEN_SOL, to: ANA_SOL, at: iso(T), confirmations: 5 });
  const fin = await q(sig("F"));
  assert.equal(fin.state, "final");
  assert.equal(fin.amount, "131.20");
  assert.equal(fin.confirmations, undefined, "a rooted transaction has no count, only final");
  const e = await q(sig("E"));
  assert.equal(e.state, "failed");
  const nf = await q(sig("N"));
  assert.equal(nf.state, "not_found");
  assert.ok(calls.filter((x) => x.body.method === "getTransaction").every((x) => x.body.params[1].maxSupportedTransactionVersion >= 1), "version 1 transactions are asked for");
});

test("Solana checkTx: a wrong transfer says where the USDC went; another mint is not USDC; a newer version is asked for again", async () => {
  const T = 1_797_464_400;
  const f: SolFake = {
    statuses: { [sig("W")]: status("finalized", null), [sig("M")]: status("finalized", null), [sig("V")]: status("confirmed", 2) },
    txs: {
      [sig("W")]: pay(sig("W"), T, BEN_SOL, CY_SOL, "131.20"),
      [sig("M")]: solTx({ sig: sig("M"), t: T, moves: [{ owner: BEN_SOL, pre: "500", post: "368.80", mint: OTHER_MINT }, { owner: ANA_SOL, post: "131.20", mint: OTHER_MINT }] }),
      [sig("V")]: pay(sig("V"), T, BEN_SOL, ANA_SOL, "20", { version: 2 }),
    },
  };
  const calls: Call[] = [];
  const o = options(solNode(f), calls);
  const w = await checkTx({ network: "solana", token: "USDC", to: ANA_SOL, tx: sig("W") }, o);
  assert.equal(w.state, "wrong_transfer");
  assert.equal(w.note, "moved 131.20 USDC to CyWa…1111, none to this address");
  const m = await checkTx({ network: "solana", token: "USDC", to: ANA_SOL, tx: sig("M") }, o);
  assert.equal(m.state, "wrong_transfer");
  assert.equal(m.note, "moved no USDC to this address");
  const v = await checkTx({ network: "solana", token: "USDC", to: ANA_SOL, tx: sig("V") }, o);
  assert.equal(v.state, "seen");
  assert.equal(v.amount, "20.00");
  const versions = calls.filter((x) => x.body.method === "getTransaction" && x.body.params[0] === sig("V")).map((x) => x.body.params[1].maxSupportedTransactionVersion);
  assert.deepEqual(versions, [1, 2]);
});

// ---------------------------------------------------------------------------------------------- Solana findTransfer

test("Solana findTransfer: every token account of the payee; exact, close, none; outgoing and failed ones left out", async () => {
  const T = 1_797_464_400;
  const f: SolFake = {
    accounts: { [ANA_SOL]: [ANA_ACCT1, ANA_ACCT2] },
    sigs: {
      [ANA_ACCT1]: [
        { sig: sig("A1"), t: T - 60, final: false }, // exact, not final yet
        { sig: sig("A2"), t: T - 120 }, // Ana pays Cy: outgoing
        { sig: sig("A3"), t: T - 180, err: { InstructionError: [0, "Custom"] } }, // failed: never fetched
        { sig: sig("A4"), t: T - 7200 }, // before the window
      ],
      [ANA_ACCT2]: [
        { sig: sig("B1"), t: T - 300 }, // close (a fresh account: no balance before)
        { sig: sig("B2"), t: T - 400 }, // none: 50
      ],
    },
    txs: {
      [sig("A1")]: pay(sig("A1"), T - 60, BEN_SOL, ANA_SOL, "131.20"),
      [sig("A2")]: pay(sig("A2"), T - 120, ANA_SOL, CY_SOL, "131.20"),
      [sig("A4")]: pay(sig("A4"), T - 7200, BEN_SOL, ANA_SOL, "131.20"),
      [sig("B1")]: solTx({ sig: sig("B1"), t: T - 300, moves: [{ owner: CY_SOL, pre: "200", post: "70" }, { owner: ANA_SOL, post: "130" }] }),
      [sig("B2")]: pay(sig("B2"), T - 400, BEN_SOL, ANA_SOL, "50"),
    },
    statuses: { [sig("A1")]: status("confirmed", 12) },
  };
  const calls: Call[] = [];
  const r = await findTransfer({ network: "solana", token: "USDC", to: ANA_SOL, amount: "131.20", after: (T - 3600) * 1000, before: T * 1000 }, options(solNode(f), calls, { now: () => T * 1000 }));
  assert.equal(r.complete, true);
  assert.deepEqual(
    r.candidates.map((x) => [x.tx, x.match, x.amount, x.state, x.confirmations]),
    [
      [sig("A1"), "exact", "131.20", "seen", 12],
      [sig("B1"), "close", "130.00", "final", undefined],
    ],
  );
  assert.equal(r.candidates[1]!.from, CY_SOL);
  const fetched = calls.filter((x) => x.body.method === "getTransaction").map((x) => x.body.params[0]);
  assert.ok(!fetched.includes(sig("A3")), "a failed transaction is not fetched");
  assert.ok(!fetched.includes(sig("A4")), "nor one before the window");
  const listed = calls.filter((x) => x.body.method === "getSignaturesForAddress").map((x) => x.body.params[0]);
  assert.deepEqual(listed, [ANA_ACCT1, ANA_ACCT2]);
  assert.ok(calls.filter((x) => x.body.method === "getSignaturesForAddress").every((x) => x.body.params[1].commitment === "confirmed"));
});

test("Solana findTransfer: no USDC account at all, a long history paged, and the request cap", async () => {
  const T = 1_797_464_400;
  const none = await findTransfer({ network: "solana", token: "USDC", to: CY_SOL, amount: "10", after: (T - 3600) * 1000, before: T * 1000 }, options(solNode({ accounts: {} }), [], { now: () => T * 1000 }));
  assert.equal(none.complete, true);
  assert.deepEqual(none.candidates, []);
  assert.equal(none.note, "this address has no USDC account, so it has received no USDC");

  // 1,500 failed transactions in the newest half hour (a spam bot), then the payment: two pages, one fetch
  const spam = Array.from({ length: 1500 }, (_, i) => ({ sig: sig(`S${base58Encode(Uint8Array.from([i >> 8, i & 255]))}`), t: T - 1 - Math.floor(i / 1000), err: { InstructionError: [0, "Custom"] } }));
  const f: SolFake = {
    accounts: { [ANA_SOL]: [ANA_ACCT1] },
    sigs: { [ANA_ACCT1]: [...spam, { sig: sig("Pay"), t: T - 2400 }] },
    txs: { [sig("Pay")]: pay(sig("Pay"), T - 2400, BEN_SOL, ANA_SOL, "131.20") },
  };
  const calls: Call[] = [];
  const paged = await findTransfer({ network: "solana", token: "USDC", to: ANA_SOL, amount: "131.20", after: (T - 3600) * 1000, before: T * 1000 }, options(solNode(f), calls, { now: () => T * 1000 }));
  assert.equal(paged.complete, true);
  assert.deepEqual(paged.candidates.map((x) => x.tx), [sig("Pay")]);
  assert.equal(calls.filter((x) => x.body.method === "getSignaturesForAddress").length, 2);
  assert.equal(calls.filter((x) => x.body.method === "getSignaturesForAddress")[1]!.body.params[1].before, spam[999]!.sig);

  // ten incoming transactions, a cap of 5 requests: accounts, signatures, three transactions
  const many: SolFake = { accounts: { [ANA_SOL]: [ANA_ACCT1] }, sigs: { [ANA_ACCT1]: [] }, txs: {} };
  for (let i = 0; i < 10; i++) {
    const s = sig(`M${i}`);
    many.sigs![ANA_ACCT1]!.push({ sig: s, t: T - 300 * (i + 1) });
    many.txs![s] = pay(s, T - 300 * (i + 1), BEN_SOL, ANA_SOL, i === 1 ? "131.20" : "1");
  }
  const capped: Call[] = [];
  const r = await findTransfer({ network: "solana", token: "USDC", to: ANA_SOL, amount: "131.20", after: (T - 3600) * 1000, before: T * 1000 }, options(solNode(many), capped, { now: () => T * 1000, maxRequests: 5 }));
  assert.equal(capped.length, 5);
  assert.equal(r.complete, false);
  assert.deepEqual(r.candidates.map((x) => x.tx), [sig("M1")]);
  assert.equal(r.note, "searched only the last 20 minutes of the window: the cap of 5 requests was reached", "the three newest checked; the fourth, 20 minutes ago, was not");
});

// ---------------------------------------------------------------------------------------------------- parseTxRef

test("parseTxRef: raw hashes and every explorer's links, per network; other networks and test networks give null", () => {
  const e = h(0xabc);
  const upper = `0x${e.slice(2).toUpperCase()}`;
  for (const t of [e, upper, e.slice(2), `https://etherscan.io/tx/${e}`, `etherscan.io/tx/${e}`, `https://www.etherscan.io/tx/${e}#eventlog`, `https://eth.blockscout.com/tx/${e}?tab=logs`, ` ${e} \n`]) {
    assert.equal(parseTxRef("ethereum", t), e, t);
  }
  for (const t of [`https://basescan.org/tx/${e}`, `http://basescan.org/tx/${upper}/`, `https://base.blockscout.com/tx/${e}/token-transfers`]) assert.equal(parseTxRef("base", t), e, t);
  assert.equal(parseTxRef("base", `https://etherscan.io/tx/${e}`), null, "an Ethereum link is not a Base transaction");
  assert.equal(parseTxRef("ethereum", `https://sepolia.etherscan.io/tx/${e}`), null, "a testnet");
  assert.equal(parseTxRef("ethereum", `https://etherscan.io/address/${ANA}`), null);
  assert.equal(parseTxRef("ethereum", `https://evil.example/tx/${e}`), null);
  assert.equal(parseTxRef("ethereum", `javascript:alert('${e}')`), null);
  assert.equal(parseTxRef("ethereum", e.slice(0, 60)), null);

  const s = sig("Ref");
  for (const t of [s, `https://solscan.io/tx/${s}`, `https://explorer.solana.com/tx/${s}`, `https://explorer.solana.com/tx/${s}?cluster=mainnet-beta`, `https://solana.fm/tx/${s}?cluster=mainnet-alpha`, `www.solscan.io/tx/${s}`]) {
    assert.equal(parseTxRef("solana", t), s, t);
  }
  assert.equal(parseTxRef("solana", `https://explorer.solana.com/tx/${s}?cluster=devnet`), null);
  assert.equal(parseTxRef("solana", `https://solscan.io/tx/${s}?cluster=testnet`), null);
  assert.equal(parseTxRef("solana", ANA_SOL), null, "an address is not a signature");
  assert.equal(parseTxRef("solana", `${s}0`), null, "0 is not base58");

  assert.equal(parseTxRef("bitcoin", e), null);
});

// ---------------------------------------------------------------------------------------------------- robustness

test("a node that never answers times out with a plain message", async () => {
  await rejects(checkTx({ network: "base", token: "USDC", to: ANA, tx: h(1) }, options(() => "hang", [], { timeoutMs: 30 })), "timeout", /^Base: the public node did not answer within 30 ms; try again later$/);
});

test("a 429 or a 5xx is retried once; twice is a plain error; Base's -32011 counts as a rate limit", async () => {
  const c = baseChain();
  minedTransfer(c, h(1), c.head - 1, "131.20");
  const node = evmNode(c);
  let n = 0;
  const calls: Call[] = [];
  const once = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(1) }, options((u, b) => (n++ === 0 ? { status: 429, json: { jsonrpc: "2.0", id: 1, error: { code: -32011, message: "request limit reached" } } } : node(u, b)), calls));
  assert.equal(once.state, "seen");
  assert.equal(calls.length, 5, "the refused request was sent again, once");
  await rejects(checkTx({ network: "base", token: "USDC", to: ANA, tx: h(1) }, options(() => ({ status: 429, text: "Too Many Requests", headers: { "retry-after": "60" } }))), "rate_limit", /^Base: the public node refused \(rate limit\); try again in a minute$/);
  await rejects(checkTx({ network: "base", token: "USDC", to: ANA, tx: h(1) }, options(() => ({ status: 200, json: { jsonrpc: "2.0", id: 1, error: { code: -32011, message: "request limit reached" } } }))), "rate_limit", /rate limit/);
  let m = 0;
  const flaky = await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(1) }, options((u, b) => (m++ === 0 ? { status: 503, text: "upstream down" } : node(u, b))));
  assert.equal(flaky.state, "seen");
  await rejects(checkTx({ network: "solana", token: "USDC", to: ANA_SOL, tx: sig("X") }, options(() => ({ status: 502, text: "bad gateway" }))), "refused", /^Solana: the public node is failing \(HTTP 502\)/);
  const offline = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  await rejects(checkTx({ network: "ethereum", token: "USDC", to: ANA, tx: h(1) }, { fetch: offline, retryDelayMs: 0 }), "unreachable", /^Ethereum: the public node could not be reached/);
});

test("a refusal halfway through a search keeps what was found and says why it stopped", async () => {
  const c = baseChain();
  c.logs = [{ n: c.head - 100, tx: h(1), from: BEN, to: ANA, raw: units("131.20") }];
  const node = evmNode(c);
  let logs = 0;
  const r = await findTransfer(
    { network: "base", token: "USDC", to: ANA, amount: "131.20", after: (c.headTime - 3600) * 1000 },
    options((u, b) => (b.method === "eth_getLogs" && ++logs > 1 ? { status: 429, text: "slow down" } : node(u, b)), [], { now: () => c.headTime * 1000, logRange: 5000 }),
  );
  assert.equal(r.complete, false);
  assert.deepEqual(r.candidates.map((x) => x.tx), [h(1)]);
  assert.match(r.note!, /^searched only the last 17 minutes of the window: Base: the public node refused \(rate limit\)/);
  assert.match(r.error!, /rate limit/);
});

test("questions that make no sense are refused before any request", async () => {
  const calls: Call[] = [];
  const o = options(() => {
    throw new Error("no request expected");
  }, calls);
  await rejects(checkTx({ network: "bitcoin", token: "BTC", to: ANA, tx: h(1) }, o), "input", /knows ethereum, base, solana$/);
  await rejects(checkTx({ network: "base", token: "DAI", to: ANA, tx: h(1) }, o), "input", /^Base: Chit looks up USDC only$/);
  await rejects(checkTx({ network: "base", token: "USDC", to: "0x123", tx: h(1) }, o), "input", /^Base: the payee's address is not a Base address \(0x and 40 hex digits\)$/);
  await rejects(checkTx({ network: "solana", token: "USDC", to: ANA, tx: sig("A") }, o), "input", /not a Solana address/);
  await rejects(checkTx({ network: "base", token: "USDC", to: ANA, tx: "hello" }, o), "input", /^Base: that is not a Base transaction hash or explorer link$/);
  const q = { network: "base", token: "USDC", to: ANA, after: Date.now() - 3600_000 };
  await rejects(findTransfer({ ...q, amount: "131.2034567" }, o), "input", /at most 6 decimals/);
  await rejects(findTransfer({ ...q, amount: "-5" }, o), "input", /positive decimal/);
  await rejects(findTransfer({ ...q, amount: "0" }, o), "input", /positive decimal/);
  await rejects(findTransfer({ ...q, amount: "1e3" }, o), "input", /positive decimal/);
  await rejects(findTransfer({ ...q, amount: "5", before: q.after - 1 }, o), "input", /search window/);
  await rejects(findTransfer({ ...q, amount: "5", after: "yesterday" }, o), "input", /search window/);
  await rejects(findTransfer({ ...q, amount: "5", from: "nobody" }, o), "input", /payer's address/);
  await rejects(findTransfer({ ...q, amount: "5" }, { ...o, tolerance: 1.5 }), "input", /tolerance/);
  assert.equal(calls.length, 0);
});

// --------------------------------------------------------------------------------------- amounts, env, small codecs

test("amounts are exact: parsed and printed through bigint, never a float", () => {
  assert.equal(parseUnits("131.20", 6)!.raw, 131_200_000n);
  assert.equal(parseUnits("0.000001", 6)!.raw, 1n);
  assert.equal(parseUnits("0.0000001", 6), null);
  assert.equal(parseUnits("1,5", 6), null);
  assert.equal(parseUnits("123456789012345678901234.5", 6)!.raw, 123_456_789_012_345_678_901_234_500_000n);
  assert.equal(formatUnits(131_200_000n, 6), "131.20");
  assert.equal(formatUnits(131_203_400n, 6), "131.2034");
  assert.equal(formatUnits(1n, 6), "0.000001");
  assert.equal(formatUnits(5_000_000n, 6), "5.00");
  assert.equal(formatUnits(30_000_000_000_000_000n, 18), "0.03");
  assert.equal(formatUnits(parseUnits("0.1", 6)!.raw + parseUnits("0.2", 6)!.raw, 6), "0.30");
});

test("exact compares at Chit's precision: cents for USDC", async () => {
  const c = baseChain();
  c.logs = [
    { n: c.head - 10, tx: h(1), from: BEN, to: ANA, raw: 131_200_400n }, // 131.2004: rounds to 131.20
    { n: c.head - 20, tx: h(2), from: BEN, to: ANA, raw: 131_206_000n }, // 131.206: rounds to 131.21
  ];
  const r = await findTransfer({ network: "base", token: "USDC", to: ANA, amount: "131.20", after: (c.headTime - 600) * 1000 }, options(evmNode(c), [], { now: () => c.headTime * 1000 }));
  assert.deepEqual(r.candidates.map((x) => [x.tx, x.match]), [[h(1), "exact"], [h(2), "close"]]);
  const finer = await findTransfer({ network: "base", token: "USDC", to: ANA, amount: "131.2004", after: (c.headTime - 600) * 1000 }, options(evmNode(c), [], { now: () => c.headTime * 1000 }));
  assert.deepEqual(finer.candidates.map((x) => [x.tx, x.match]), [[h(1), "exact"], [h(2), "close"]], "an amount asked more finely is compared that finely");
});

test("endpointsFromEnv: the three variables, empty ones skipped, a bad URL named", () => {
  assert.deepEqual(endpointsFromEnv({}), {});
  assert.deepEqual(
    endpointsFromEnv({ CHAIN_RPC_ETHEREUM: "https://eth.example/rpc/", CHAIN_RPC_BASE: "", CHAIN_RPC_SOLANA: " https://sol.example ", OTHER: "x" }),
    { ethereum: "https://eth.example/rpc", solana: "https://sol.example" },
  );
  assert.throws(() => endpointsFromEnv({ CHAIN_RPC_BASE: "base-rpc.example" }), /CHAIN_RPC_BASE must be an http\(s\) URL/);
  assert.throws(() => endpointsFromEnv({ CHAIN_RPC_SOLANA: "ftp://sol.example" }), /CHAIN_RPC_SOLANA/);
});

test("an endpoint override is where the requests go", async () => {
  const calls: Call[] = [];
  const c = baseChain();
  minedTransfer(c, h(1), c.head - 1, "1");
  await checkTx({ network: "base", token: "USDC", to: ANA, tx: h(1) }, { ...options(evmNode(c), calls), endpoints: { base: "https://my-node.example/rpc/" } });
  assert.ok(calls.every((x) => x.url === "https://my-node.example/rpc"));
});

test("codecs: base58 round trips; addresses are shortened", () => {
  const bytes = Uint8Array.from([0, 0, 1, 2, 3, 250]);
  assert.deepEqual(base58Decode(base58Encode(bytes)), bytes);
  assert.equal(base58Encode(bytes).slice(0, 2), "11", "leading zero bytes are leading 1s");
  assert.equal(shortAddress(ANA), "0x0000…11ce");
  assert.equal(shortAddress(ANA_SOL), "AnaW…1111");
});
