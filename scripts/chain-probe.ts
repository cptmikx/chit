// Live, read-only check of the payment lookups (src/server/chainscan) against the real public endpoints. Public data
// only; no key, no account, nothing written anywhere.
//
//   node scripts/chain-probe.ts <network> tx <hash or explorer link> [payee address]
//   node scripts/chain-probe.ts <network> find <address> <amount> <hoursBack>
//   node scripts/chain-probe.ts <network> sample [hoursBack]   a recent transfer off the chain, then tx + find on it
//   node scripts/chain-probe.ts constants             USDC decimals from both contracts and the Solana mint
//
// <network>: ethereum, base, solana. Without a payee, `tx` uses the transaction's own main recipient.
// Endpoints: the module's defaults, or CHAIN_RPC_ETHEREUM / CHAIN_RPC_BASE / CHAIN_RPC_SOLANA.
// Every request is counted and timed; addresses are printed shortened.

import { checkTx, endpointsFromEnv, findTransfer, formatUnits, NETWORKS, parseTxRef, shortAddress, type NetworkName } from "../src/server/chainscan/index.ts";
import { TRANSFER_TOPIC } from "../src/server/chainscan/evm.ts";

const endpoints = endpointsFromEnv(process.env);
let requests = 0;
let waited = 0;
const statuses = new Map<string, number>();
const counted: typeof fetch = async (input, init) => {
  requests++;
  const t0 = performance.now();
  try {
    const res = await fetch(input, init);
    const key = res.status === 429 ? `429 (retry-after ${res.headers.get("retry-after") ?? "none"})` : String(res.status);
    statuses.set(key, (statuses.get(key) ?? 0) + 1);
    return res;
  } catch (e) {
    statuses.set("failed", (statuses.get("failed") ?? 0) + 1);
    throw e;
  } finally {
    waited += performance.now() - t0;
  }
};
const opts = { fetch: counted, endpoints };

async function timed<T>(what: string, fn: () => Promise<T>): Promise<T> {
  const r0 = requests;
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    console.log(`  ${what}: ${Math.round(performance.now() - t0)} ms, ${requests - r0} request(s)`);
  }
}

const endpointOf = (n: NetworkName): string => endpoints[n] ?? NETWORKS[n].endpoint;

async function rpc(n: NetworkName, method: string, params: unknown[]): Promise<any> {
  requests++;
  const res = await fetch(endpointOf(n), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
  const j = (await res.json()) as any;
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 200)}`);
  return j.result;
}

const shown = (v: unknown): string =>
  JSON.stringify(v, (k, x) => (typeof x === "string" && ["from", "to"].includes(k) ? shortAddress(x) : x), 2)
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");

// ------------------------------------------------------------------------------- a recent transfer, per network

interface Sample {
  tx: string;
  to: string;
  amount: string;
  at: number;
}

async function sampleEvm(n: "ethereum" | "base"): Promise<{ sample: Sample; pending?: { tx: string; to: string } }> {
  const usdc = NETWORKS[n].tokens.USDC!;
  const head = Number(BigInt(await rpc(n, "eth_blockNumber", [])));
  const back = n === "base" ? 150 : 5; // ~30 s on Base (200 ms blocks), ~1 minute on Ethereum
  const logs = (await rpc(n, "eth_getLogs", [{ address: usdc.contract, topics: [TRANSFER_TOPIC], fromBlock: `0x${(head - back).toString(16)}`, toBlock: `0x${(head - 2).toString(16)}` }])) as any[];
  // a payment-sized transfer (1 to 5,000 USDC) to an address that is not a contract
  const sized = logs.filter((l) => {
    const v = BigInt(l.data);
    return v >= 1_000_000n && v <= 5_000_000_000n && l.topics.length === 3;
  });
  let pick: any;
  for (const l of sized.reverse()) {
    const to = `0x${l.topics[2].slice(26)}`;
    const code = await rpc(n, "eth_getCode", [to, "latest"]);
    if (code === "0x") {
      pick = l;
      break;
    }
  }
  if (!pick) throw new Error("no payment-sized USDC transfer to a plain address in the last blocks; try again");
  const block = await rpc(n, "eth_getBlockByNumber", [pick.blockNumber, false]);
  const sample = { tx: pick.transactionHash, to: `0x${pick.topics[2].slice(26)}`, amount: formatUnits(BigInt(pick.data), 6), at: Number(BigInt(block.timestamp)) };
  // a USDC transfer sitting in the node's pending block, if it shows one
  let pending: { tx: string; to: string } | undefined;
  try {
    const pb = await rpc(n, "eth_getBlockByNumber", ["pending", true]);
    const t = (pb?.transactions ?? []).find((x: any) => typeof x === "object" && x.to?.toLowerCase() === usdc.contract && x.input?.startsWith("0xa9059cbb"));
    if (t) pending = { tx: t.hash, to: `0x${t.input.slice(34, 74)}` };
  } catch {
    // no pending block on this node
  }
  return { sample, ...(pending ? { pending } : {}) };
}

async function sampleSolana(): Promise<{ sample: Sample }> {
  const mint = NETWORKS.solana.tokens.USDC!.contract!;
  const sigs = (await rpc("solana", "getSignaturesForAddress", [mint, { limit: 200, commitment: "confirmed" }])) as any[];
  for (const s of sigs.filter((x) => x.err === null).slice(0, 60)) {
    const t = await rpc("solana", "getTransaction", [s.signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
    if (!t?.meta) continue;
    const d = new Map<string, bigint>();
    for (const b of t.meta.preTokenBalances) if (b.mint === mint) d.set(b.owner, (d.get(b.owner) ?? 0n) - BigInt(b.uiTokenAmount.amount));
    for (const b of t.meta.postTokenBalances) if (b.mint === mint) d.set(b.owner, (d.get(b.owner) ?? 0n) + BigInt(b.uiTokenAmount.amount));
    const gainers = [...d].filter(([, v]) => v >= 1_000_000n && v <= 5_000_000_000n);
    // a plain wallet-to-wallet payment (one gainer, one loser, two owners in all) to a wallet that is not busy: a
    // payee whose USDC account has many transactions an hour can't be searched within 30 requests
    if (gainers.length === 1 && d.size === 2) {
      const owner = gainers[0]![0];
      const accts = await rpc("solana", "getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed" }]);
      const acct = accts?.value?.[0]?.pubkey;
      const recent = acct ? ((await rpc("solana", "getSignaturesForAddress", [acct, { limit: 25 }])) as any[]) : [];
      const busy = recent.length === 25 && recent[24].blockTime > Date.now() / 1000 - 3600;
      if (!busy) return { sample: { tx: s.signature, to: owner, amount: formatUnits(gainers[0]![1], 6), at: t.blockTime } };
    }
    await new Promise((r) => setTimeout(r, 1100)); // 10 getTransaction per 10 s
  }
  throw new Error("no plain USDC payment among the last transactions touching the mint; try again");
}

// ------------------------------------------------------------------------------------------------------- commands

/** The transaction's main recipient of the token, read straight from the node, for `tx` without a payee. */
async function payeeOf(n: NetworkName, ref: string): Promise<string> {
  const hash = parseTxRef(n, ref);
  if (!hash) throw new Error("not a transaction hash or explorer link of that network");
  const top = (m: Map<string, bigint>): string => {
    const best = [...m].sort((a, b) => (b[1] > a[1] ? 1 : -1))[0];
    if (!best) throw new Error("the transaction moved none of the token: give a payee address to see how checkTx says so");
    return best[0];
  };
  const m = new Map<string, bigint>();
  if (n === "solana") {
    const mint = NETWORKS.solana.tokens.USDC!.contract!;
    const t = await rpc(n, "getTransaction", [hash, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
    for (const b of t?.meta?.preTokenBalances ?? []) if (b.mint === mint) m.set(b.owner, (m.get(b.owner) ?? 0n) - BigInt(b.uiTokenAmount.amount));
    for (const b of t?.meta?.postTokenBalances ?? []) if (b.mint === mint) m.set(b.owner, (m.get(b.owner) ?? 0n) + BigInt(b.uiTokenAmount.amount));
    for (const [k, v] of m) if (v <= 0n) m.delete(k);
  } else {
    const usdc = NETWORKS[n].tokens.USDC!.contract!;
    const r = await rpc(n, "eth_getTransactionReceipt", [hash]);
    for (const l of r?.logs ?? []) {
      if (l.address.toLowerCase() === usdc && l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3) m.set(`0x${l.topics[2].slice(26)}`, (m.get(`0x${l.topics[2].slice(26)}`) ?? 0n) + BigInt(l.data));
    }
  }
  return top(m);
}

async function tx(n: NetworkName, ref: string, payee?: string): Promise<void> {
  const token = Object.keys(NETWORKS[n].tokens)[0]!;
  const to = payee ?? (await payeeOf(n, ref));
  const r = await timed("checkTx", () => checkTx({ network: n, token, to, tx: ref }, opts));
  console.log(shown(r));
}

async function find(n: NetworkName, address: string, amount: string, hoursBack: number, around?: number): Promise<void> {
  const token = Object.keys(NETWORKS[n].tokens)[0]!;
  const now = Date.now();
  const after = around ? (around - hoursBack * 1800) * 1000 : now - hoursBack * 3_600_000;
  const before = around ? Math.min(now, (around + hoursBack * 1800) * 1000) : now;
  const r = await timed(`findTransfer (${hoursBack} h window)`, () => findTransfer({ network: n, token, to: address, amount, after, before }, opts));
  console.log(shown({ ...r, candidates: r.candidates.slice(0, 5), more: Math.max(0, r.candidates.length - 5) }));
}

async function sample(n: NetworkName, hoursBack: number): Promise<void> {
  console.log(`${NETWORKS[n].label}, via ${new URL(endpointOf(n)).host}`);
  const s0 = performance.now();
  const r0 = requests;
  const got: { sample: Sample; pending?: { tx: string; to: string } } = n === "solana" ? await sampleSolana() : await sampleEvm(n);
  if (n === "solana") await new Promise((r) => setTimeout(r, 10_500)); // the public RPC allows 10 getTransaction per 10 s; start the module on a fresh window
  console.log(`  picked a recent transfer: ${got.sample.amount} ${Object.keys(NETWORKS[n].tokens)[0]} to ${shortAddress(got.sample.to)}, ${Math.round(Date.now() / 1000 - got.sample.at)} s ago (${Math.round(performance.now() - s0)} ms, ${requests - r0} requests)`);
  await tx(n, got.sample.tx, got.sample.to);
  await find(n, got.sample.to, got.sample.amount, hoursBack);
  if (got.pending) {
    console.log("  a USDC transfer from the node's pending block:");
    await tx(n, got.pending.tx, got.pending.to);
  } else if (n === "ethereum" || n === "base") {
    console.log("  no USDC transfer in the node's pending block right now");
  }
}

async function constants(): Promise<void> {
  for (const n of ["ethereum", "base"] as const) {
    const d = await rpc(n, "eth_call", [{ to: NETWORKS[n].tokens.USDC!.contract, data: "0x313ce567" }, "latest"]); // decimals()
    const sym = await rpc(n, "eth_call", [{ to: NETWORKS[n].tokens.USDC!.contract, data: "0x95d89b41" }, "latest"]); // symbol()
    const text = Buffer.from(sym.slice(130), "hex").toString("utf8").replace(/\0+$/, "");
    console.log(`${NETWORKS[n].label} USDC ${NETWORKS[n].tokens.USDC!.contract}: decimals() = ${Number(BigInt(d))}, symbol() = ${text}`);
  }
  const s = await rpc("solana", "getTokenSupply", [NETWORKS.solana.tokens.USDC!.contract]);
  console.log(`Solana USDC mint ${NETWORKS.solana.tokens.USDC!.contract}: decimals = ${s.value.decimals}`);
}

const [network, cmd, ...args] = process.argv.slice(2);
const t0 = performance.now();
try {
  if (network === "constants") await constants();
  else {
    if (!network || !Object.hasOwn(NETWORKS, network)) throw new Error("usage: node scripts/chain-probe.ts <ethereum|base|solana> <tx|find|sample> ... | constants");
    const n = network as NetworkName;
    if (cmd === "tx" && args[0]) await tx(n, args[0], args[1]);
    else if (cmd === "find" && args.length >= 3) await find(n, args[0]!, args[1]!, Number(args[2]));
    else if (cmd === "sample") await sample(n, Number(args[0] ?? 1));
    else throw new Error("usage: tx <hash> <address> | find <address> <amount> <hoursBack> | sample");
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  const st = [...statuses].map(([k, v]) => `${v}x ${k}`).join(", ");
  console.log(`total ${Math.round(performance.now() - t0)} ms, ${requests} requests (the module's: ${Math.round(waited)} ms, HTTP ${st || "none"})`);
}
