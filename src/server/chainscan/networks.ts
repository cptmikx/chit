// The networks Chit looks crypto payments up on, in one table: the token and its contract or mint, decimals, the
// explorers whose links we accept, the keyless public endpoint and its limits, and when a transfer counts as final.
// Every constant says where it was read (all on Dec 16 2026). To add a network: a row here; a new family also needs
// a reader next to evm.ts and solana.ts.

import { base58Decode } from "./codecs.ts";

export type NetworkName = "ethereum" | "base" | "solana";
export type Family = "evm" | "solana";

export interface TokenInfo {
  symbol: string;
  /** EVM: the ERC-20 contract (lower case); Solana: the SPL mint; unset: the chain's own coin */
  contract?: string;
  decimals: number;
  /** "exact" compares at this many decimals: Chit keeps USDC debts to the cent */
  exactDecimals: number;
}

/** An explorer whose transaction links we read (never fetch). */
export interface Explorer {
  hosts: string[];
  /** the path of a transaction page; group 1 is the hash or signature */
  path: RegExp;
  /** false for a link to a test network on a mainnet host (Solana explorers take ?cluster=devnet) */
  mainnet?: (url: URL) => boolean;
}

interface NetworkBase {
  name: NetworkName;
  /** as shown to people: "Base" */
  label: string;
  family: Family;
  tokens: Record<string, TokenInfo>;
  /** the keyless public endpoint used when the caller gives none */
  endpoint: string;
  /** per request */
  timeoutMs: number;
  txUrl: (tx: string) => string;
  explorers: Explorer[];
  /** requests per 10 s per IP the default endpoint allows for some methods; kept to unless ChainOptions.pace is off */
  perTenSeconds?: Record<string, number>;
  /** a valid address on this network (format and checksum only) */
  isAddress: (s: string) => boolean;
  addressHint: string;
}

export interface EvmNetwork extends NetworkBase {
  family: "evm";
  chainId: number;
  nativeSymbol: string;
  /** the nominal seconds per block: the block-range estimate never assumes slower blocks than this */
  blockSeconds: number;
  /** blocks per eth_getLogs request on the default endpoint (an override endpoint's own cap is learned from its
   * "range too large" answers) */
  logRange: number;
}

export interface SolanaNetwork extends NetworkBase {
  family: "solana";
}

export type Network = EvmNetwork | SolanaNetwork;

const isEvmAddress = (s: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(s);
/** A Solana account address is a base58 32-byte public key. */
export const isSolanaKey = (s: string): boolean => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) && base58Decode(s)?.length === 32;

/** A Solana explorer link without ?cluster=, or with a mainnet one ("mainnet-beta", solana.fm's "mainnet-alpha"). */
const solanaMainnet = (url: URL): boolean => {
  const c = url.searchParams.get("cluster");
  return c === null || c === "" || /^mainnet/i.test(c);
};

// USDC: Circle's list of USDC contract addresses, https://developers.circle.com/stablecoins/usdc-contract-addresses
// (Ethereum 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48, Base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913, Solana
// EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v). Circle's docs do not print the decimals; read from the chain
// instead: decimals() = 6 on both contracts and getTokenSupply.decimals = 6 for the mint (scripts/chain-probe.ts
// `constants` checks all three).
//
// Explorer links: each explorer's own transaction page, as linked from its search (etherscan.io/tx/<hash>,
// basescan.org/tx/<hash>, {eth,base}.blockscout.com/tx/<hash>, solscan.io/tx/<sig>, explorer.solana.com/tx/<sig>,
// solana.fm/tx/<sig>).
// Testnet explorers live on other hosts (sepolia.etherscan.io, ...), so they never match.

export const NETWORKS: Record<NetworkName, Network> = {
  ethereum: {
    name: "ethereum",
    label: "Ethereum",
    family: "evm",
    chainId: 1,
    nativeSymbol: "ETH",
    tokens: { USDC: { symbol: "USDC", contract: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, exactDecimals: 2 } },
    // Keyless. Measured Dec 16 2026: eth_getLogs answers only for the newest ~10,000 blocks (~33 hours; older ones
    // get HTTP 403 "Archive requests require a personal token"), receipts are kept for somewhere between 20,000 and
    // 50,000 blocks (3 to 7 days), transactions longer. Other keyless nodes are worse for logs (cloudflare-eth: 800
    // blocks, drpc: 100, 1rpc and nodies: 50).
    endpoint: "https://ethereum-rpc.publicnode.com",
    timeoutMs: 8000,
    // 12-second slots since the Merge (https://ethereum.org/en/developers/docs/blocks/); a missed slot only makes
    // blocks rarer, so 12 s never underestimates how many blocks a time span holds.
    blockSeconds: 12,
    logRange: 10_000,
    txUrl: (tx) => `https://etherscan.io/tx/${tx}`,
    explorers: [{ hosts: ["etherscan.io", "eth.blockscout.com"], path: /^\/tx\/([^/]+)(?:\/.*)?$/ }],
    isAddress: isEvmAddress,
    addressHint: "0x and 40 hex digits",
  },
  base: {
    name: "base",
    label: "Base",
    family: "evm",
    chainId: 8453,
    nativeSymbol: "ETH",
    tokens: { USDC: { symbol: "USDC", contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6, exactDecimals: 2 } },
    // Keyless. Measured Dec 16 2026: eth_getLogs up to 50,000 blocks per request ("exceed maximum block range:
    // 50000"), history at least 10M blocks deep (~23 days); an unknown transaction hash gets HTTP 403 "Archive
    // requests require a personal token" rather than null. https://mainnet.base.org answers eth_getLogs with HTTP 429
    // "request limit reached" every time, so it is no use for finding transfers.
    endpoint: "https://base-rpc.publicnode.com",
    timeoutMs: 8000,
    // "Base produces a native block every 200ms" (https://docs.base.org/base-chain/network-information/transaction-finality),
    // and the chain agrees: 6,821 blocks in 1,365 s on Dec 16 2026. Block time is measured on every search anyway.
    blockSeconds: 0.2,
    logRange: 50_000,
    txUrl: (tx) => `https://basescan.org/tx/${tx}`,
    explorers: [{ hosts: ["basescan.org", "base.blockscout.com"], path: /^\/tx\/([^/]+)(?:\/.*)?$/ }],
    isAddress: isEvmAddress,
    addressHint: "0x and 40 hex digits",
  },
  solana: {
    name: "solana",
    label: "Solana",
    family: "solana",
    tokens: { USDC: { symbol: "USDC", contract: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, exactDecimals: 2 } },
    // Keyless. Solana's published limits for its public mainnet RPC (https://solana.com/docs/references/clusters):
    // 100 requests per 10 s per IP, 40 per 10 s per IP for a single method, 40 concurrent connections, 100 MB per
    // 30 s; not meant for production. Measured Dec 16 2026, stricter for getTransaction: the 11th call within 10 s
    // got HTTP 429 with "retry-after: 10" and "x-ratelimit-method-limit: 10". Each getTransaction took 200-250 ms.
    // About half of recent transactions are version 1, which maxSupportedTransactionVersion 0 refuses (-32015).
    endpoint: "https://api.mainnet-beta.solana.com",
    timeoutMs: 8000,
    perTenSeconds: { getTransaction: 9 },
    txUrl: (tx) => `https://solscan.io/tx/${tx}`,
    explorers: [
      { hosts: ["solscan.io"], path: /^\/tx\/([^/]+)\/?$/, mainnet: solanaMainnet },
      { hosts: ["explorer.solana.com"], path: /^\/tx\/([^/]+)(?:\/.*)?$/, mainnet: solanaMainnet },
      { hosts: ["solana.fm"], path: /^\/tx\/([^/]+)\/?$/, mainnet: solanaMainnet },
    ],
    isAddress: isSolanaKey,
    addressHint: "a base58 wallet address",
  },
};

export function networkOf(name: string): Network | undefined {
  return Object.hasOwn(NETWORKS, name) ? NETWORKS[name as NetworkName] : undefined;
}
