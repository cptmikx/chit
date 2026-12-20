// A fake Base node for the chain lookup tests (test/onchain.test.ts, server.test.ts, push.test.ts) and the browser flow
// (scripts/e2e.ts serves `answer` over node:http): the JSON-RPC calls src/server/chainscan/evm.ts makes, answered from
// a few USDC transfers, blocks 2 s apart with the head at the clock's time. Nothing here reaches a network.
import { NETWORKS } from "../src/server/chainscan/index.ts";
import { TRANSFER_TOPIC } from "../src/server/chainscan/evm.ts";

export const USDC_BASE = NETWORKS.base.tokens.USDC!.contract!;
export const h = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
export const hex = (n: number | bigint): string => `0x${n.toString(16)}`;
export const word = (v: bigint): string => `0x${v.toString(16).padStart(64, "0")}`;
export const topic = (a: string): string => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
/** "30.00" -> 30_000_000n (USDC has 6 decimals) */
export const usdc = (s: string): bigint => BigInt(Math.round(Number(s) * 1e6));

interface Log {
  n: number;
  tx: string;
  from: string;
  to: string;
  raw: bigint;
}

export class FakeBase {
  head = 1_000_000;
  finalized = 999_000;
  logs: Log[] = [];
  txs: Record<string, { from: string; to: string; input: string; n: number | null }> = {};
  receipts: Record<string, { status: string; logs: Log[] }> = {};
  /** the methods asked, in order */
  calls: string[] = [];
  /** never answer (a node that is down): only the caller's timeout ends a request */
  hang = false;
  private readonly clock: { readonly t: number };
  constructor(clock: { readonly t: number }) {
    this.clock = clock;
  }
  /** a block's time (unix seconds) */
  time(n: number): number {
    return Math.floor(this.clock.t / 1000) - (this.head - n) * 2;
  }
  /** the block of a moment (ms) */
  at(ms: number): number {
    return this.head - Math.round((this.clock.t - ms) / 2000);
  }
  private log(l: Log): Record<string, unknown> {
    return { address: USDC_BASE, topics: [TRANSFER_TOPIC, topic(l.from), topic(l.to)], data: word(l.raw), blockNumber: hex(l.n), transactionHash: l.tx, logIndex: "0x0", removed: false, blockTimestamp: hex(this.time(l.n)) };
  }
  /** One JSON-RPC call's result. */
  answer(method: string, params: any[]): unknown {
    this.calls.push(method);
    const block = (n: number) => ({ number: hex(n), timestamp: hex(this.time(n)), hash: h(5_000_000 + n) });
    switch (method) {
      case "eth_blockNumber":
        return hex(this.head);
      case "eth_getBlockByNumber":
        return block(params[0] === "latest" ? this.head : params[0] === "finalized" ? this.finalized : parseInt(params[0], 16));
      case "eth_getLogs": {
        const f = params[0];
        const lo = parseInt(f.fromBlock, 16);
        const hi = parseInt(f.toBlock, 16);
        if (f.address !== USDC_BASE || f.topics[0] !== TRANSFER_TOPIC) throw new Error("logs are asked of the USDC contract's transfers only");
        return this.logs.filter((l) => l.n >= lo && l.n <= hi && topic(l.to) === f.topics[2]).map((l) => this.log(l));
      }
      case "eth_getTransactionByHash": {
        const t = this.txs[params[0]];
        return t ? { hash: params[0], from: t.from, to: t.to, input: t.input, value: "0x0", blockNumber: t.n === null ? null : hex(t.n), blockTimestamp: t.n === null ? undefined : hex(this.time(t.n)) } : null;
      }
      case "eth_getTransactionReceipt": {
        const r = this.receipts[params[0]];
        return r ? { status: r.status, logs: r.logs.map((l) => this.log(l)), blockNumber: hex(r.logs[0]?.n ?? 0) } : null;
      }
    }
    throw new Error(`unexpected ${method}`);
  }
  /** A USDC transfer mined at block n (a log, a transaction and a receipt). */
  mined(tx: string, n: number, amount: string, to: string, from: string): void {
    const l = { n, tx, from, to, raw: usdc(amount) };
    this.logs.push(l);
    this.txs[tx] = { from, to: USDC_BASE, input: `0xa9059cbb${topic(to).slice(2)}${word(usdc(amount)).slice(2)}`, n };
    this.receipts[tx] = { status: "0x1", logs: [l] };
  }
  /** The node as a fetch (one JSON-RPC request per call). */
  fetch: typeof fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (this.hang) {
      this.calls.push(body.method);
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: this.answer(body.method, body.params) }), { status: 200 });
  }) as typeof fetch;
}
