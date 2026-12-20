// Ways to pay (src/core/payto.ts): the shapes, the IBAN check digits, the address and transaction formats, and what
// the page and the assistant turn typed text into. Fixtures: Ana, Ben; the published example IBANs; fake addresses.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PAY_PAIRS,
  VIA_IDS,
  base58Decode,
  checkVia,
  checkWays,
  ibanCompact,
  ibanGrouped,
  ibanProblem,
  pairOf,
  payNote,
  revolutHandle,
  shortRef,
  txFromInput,
  viaIsWay,
  viaOf,
  wayId,
  wayLabel,
  wayProblem,
  wayText,
} from "../src/core/payto.ts";
import { ChainError } from "../src/core/errors.ts";
import { validatePayment } from "../src/core/money.ts";
import type { PayWay } from "../src/core/types.ts";

const DE = "DE89370400440532013000";
const GB = "GB82WEST12345698765432";
const EVM = `0x4b1e${"0".repeat(32)}a07d`;
// fakes that pass the real checks, made by the encoders below (the round trip is a test of its own)
const SOL = "iVWAoaSDeo5PF4XEWXbKfLroKXZRHgyEQJwiexjEJGG"; // base58 of 32 bytes 0a a1 0a a1 …
const EVM_TX = `0x${"ab".repeat(32)}`;
const SOL_TX = "4JmHzQFiw62y5tCgXBst7onjvPbWowmyhEXoHwvWyYRKYW1CUvR5y9BCnuqMCCZsG5mW3jrVaNuxeZAEsgeY5VcH"; // 64 bytes a5 5e …
const BARE_HEX = "cd".repeat(32); // 64 hex characters without 0x

// ---- encoders for the fixtures (written apart from the decoders in src/core/payto.ts, so the two check each other)
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes: number[]): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}
const fill = (n: number, b: number) => Array<number>(n).fill(b);

function bad(fn: () => unknown, message: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof ChainError, String(err));
    assert.equal(err.code, "bad_shape");
    assert.match(err.message, message);
    return true;
  });
}

test("pay_to ways: the three kinds, strict shapes, strings only, at most six, no way twice", () => {
  const ways: PayWay[] = [
    { kind: "revolut", handle: "ana.example" },
    { kind: "iban", iban: DE, name: "Ana Example" },
    { kind: "iban", iban: GB, name: "Ana Example", bic: "COBADEFFXXX" },
    { kind: "crypto", network: "ethereum", token: "USDC", address: EVM },
    { kind: "crypto", network: "base", token: "USDC", address: EVM },
    { kind: "crypto", network: "solana", token: "USDC", address: SOL },
  ];
  assert.deepEqual(checkWays(ways), ways);
  assert.deepEqual(checkWays([]), []);
  bad(() => checkWays([...ways, { kind: "revolut", handle: "ben" }]), /at most 6/);
  bad(() => checkWays([{ kind: "revolut", handle: "ana" }, { kind: "revolut", handle: "ANA" }]), /the same way twice/);
  bad(() => checkWays([{ kind: "iban", iban: DE, name: "Ana" }, { kind: "iban", iban: DE, name: "Ana Example" }]), /the same way twice/);
  bad(() => checkWays("revolut"), /must be a list/);
  bad(() => checkWays([{ kind: "paypal", handle: "ana" }]), /kind must be/);
  bad(() => checkWays([{ kind: "revolut", handle: "ana", note: "x" }]), /unknown key "note"/);
  bad(() => checkWays([{ kind: "revolut" }]), /missing handle/);
  bad(() => checkWays([{ kind: "iban", iban: DE, name: "Ana", bic: 12345678 }]), /bic must be text/);
  bad(() => checkWays([{ kind: "crypto", network: "base", token: "USDC", address: EVM, primary: "yes" }]), /unknown key/);
  // an EVM address in another letter case is the same address
  bad(() => checkWays([{ kind: "crypto", network: "base", token: "USDC", address: EVM }, { kind: "crypto", network: "base", token: "USDC", address: EVM.replace("b1e", "B1E") }]), /the same way twice/);
});

test("base58 decodes as its encoder wrote; a Solana address is 32 bytes, a signature 64", () => {
  const pattern = Array.from({ length: 32 }, (_, i) => (i % 2 ? 0xa1 : 0x0a));
  assert.equal(b58(pattern), SOL);
  assert.deepEqual([...base58Decode(SOL)!], pattern);
  assert.deepEqual([...base58Decode(b58([0, 0, 7]))!], [0, 0, 7], "leading zero bytes are leading 1s");
  assert.equal(base58Decode("0OIl"), null);
  assert.equal(b58(Array.from({ length: 64 }, (_, i) => (i % 2 ? 0x5e : 0xa5))), SOL_TX);

  const sol = (a: string) => wayProblem({ kind: "crypto", network: "solana", token: "USDC", address: a });
  assert.equal(sol(SOL), null);
  assert.equal(sol(b58(fill(32, 0x42))), null);
  // 31 bytes, or a character dropped: in the format, but no Solana address
  assert.equal(sol(b58(fill(31, 0x42))), "USDC on Solana: that address has a typo (it isn't 32 bytes); copy it again from the wallet");
  assert.match(sol(SOL.slice(1)) ?? "", /it isn't 32 bytes/);
  assert.match(sol(b58(fill(33, 0x42))) ?? "", /that is not an address/, "too long for the format already");
  // a Solana signature is 64 bytes
  const s = pairOf("solana", "USDC")!;
  assert.equal(txFromInput(SOL_TX, s), SOL_TX);
  assert.equal(txFromInput(b58(fill(63, 0x5e)), s), null);
  assert.throws(() => checkVia({ kind: "crypto", network: "solana", token: "USDC", to: SOL, tx: b58(fill(65, 0x5e)) }), /not a transaction on Solana/);
});

test("a via is one of the payee's ways: same kind, network and token, same value as the ways compare it", () => {
  const ways: PayWay[] = [
    { kind: "revolut", handle: "ana.example" },
    { kind: "iban", iban: DE, name: "Ana Example" },
    { kind: "crypto", network: "base", token: "USDC", address: EVM },
    { kind: "crypto", network: "solana", token: "USDC", address: SOL },
  ];
  const listed = (v: Parameters<typeof viaIsWay>[0]) => ways.some((w) => viaIsWay(v, w));
  assert.ok(listed({ kind: "revolut", to: "Ana.Example" }), "a Revolut tag in any letter case");
  assert.ok(listed({ kind: "iban", to: DE }));
  assert.ok(listed({ kind: "crypto", network: "base", token: "USDC", to: EVM.toUpperCase().replace("0X", "0x"), tx: EVM_TX }), "an EVM address in any letter case, with a tx");
  assert.ok(listed({ kind: "crypto", network: "solana", token: "USDC", to: SOL }));
  assert.ok(!listed({ kind: "iban", to: GB }));
  assert.ok(!listed({ kind: "revolut", to: "ana" }));
  assert.ok(!listed({ kind: "crypto", network: "ethereum", token: "USDC", to: EVM }), "the same address on another network is another way");
  assert.ok(!listed({ kind: "crypto", network: "solana", token: "USDC", to: SOL.toLowerCase() }), "base58 has letter case");
});

test("revolut: a tag without @, 3 to 32 of letters, digits, dots, dashes, underscores; typed forms are cleaned", () => {
  for (const ok of ["ana", "ana.example", "Ana_E-1", "a".repeat(32)]) assert.equal(wayProblem({ kind: "revolut", handle: ok }), null, ok);
  for (const no of ["@ana", "an", "a".repeat(33), "ana example", "revolut.me/ana", "anä"]) assert.match(wayProblem({ kind: "revolut", handle: no }) ?? "", /^revolut: /, no);
  assert.equal(revolutHandle(" @ana "), "ana");
  assert.equal(revolutHandle("https://revolut.me/ana.example/"), "ana.example");
  assert.equal(revolutHandle("revolut.me/ana"), "ana");
});

test("iban: ISO 13616 format and the mod-97 check digits; typed with spaces and lower case it is compacted", () => {
  assert.equal(ibanProblem(DE), null);
  assert.equal(ibanProblem(GB), null);
  assert.equal(ibanProblem("DE89370400440532013001"), "iban: the check digits don't match");
  assert.equal(ibanProblem("DE88370400440532013000"), "iban: the check digits don't match");
  // 01 and 98 leave the same remainder: 01 never comes out of the computation, so it is refused
  assert.equal(ibanProblem("GB01WEST12345698765432"), "iban: the check digits don't match");
  assert.match(ibanProblem("DE89 3704 0044 0532 0130 00") ?? "", /^iban: 2 letters, 2 check digits/);
  assert.match(ibanProblem("de89370400440532013000") ?? "", /^iban: 2 letters/);
  assert.match(ibanProblem("DE8937040044") ?? "", /15 to 34/);
  assert.match(ibanProblem(`DE89${"1".repeat(31)}`) ?? "", /15 to 34/);
  assert.equal(ibanCompact(" de89 3704-0044.0532 0130 00 "), DE);
  assert.equal(ibanGrouped(DE), "DE89 3704 0044 0532 0130 00");
  assert.equal(ibanGrouped(GB), "GB82 WEST 1234 5698 7654 32");
  // the holder's name and the BIC
  assert.match(wayProblem({ kind: "iban", iban: DE, name: "" }) ?? "", /^name: /);
  assert.match(wayProblem({ kind: "iban", iban: DE, name: "x".repeat(71) }) ?? "", /^name: /);
  assert.match(wayProblem({ kind: "iban", iban: DE, name: " Ana" }) ?? "", /^name must not start or end with a space/);
  assert.match(wayProblem({ kind: "iban", iban: DE, name: "Ana\u200bExample" }) ?? "", /^name must not contain/);
  assert.equal(wayProblem({ kind: "iban", iban: DE, name: "Ana Example", bic: "COBADEFF" }), null);
  assert.match(wayProblem({ kind: "iban", iban: DE, name: "Ana Example", bic: "COBADEF" }) ?? "", /^bic: /);
  assert.match(wayProblem({ kind: "iban", iban: DE, name: "Ana Example", bic: "cobadeffxxx" }) ?? "", /^bic: /);
});

test("crypto: only the listed pairs, each with its own address format", () => {
  assert.deepEqual(
    PAY_PAIRS.map((p) => p.label),
    ["USDC on Ethereum", "USDC on Base", "USDC on Solana"],
  );
  const ok = (network: string, token: string, address: string) => wayProblem({ kind: "crypto", network, token, address });
  assert.equal(ok("ethereum", "USDC", EVM), null);
  assert.equal(ok("base", "USDC", EVM.toUpperCase().replace("0X", "0x")), null);
  assert.equal(ok("solana", "USDC", SOL), null);
  assert.match(ok("base", "USDC", EVM.slice(0, -1)) ?? "", /^USDC on Base: that is not an address \(0x and 40 hex/);
  assert.match(ok("base", "USDC", `${EVM.slice(0, -1)}g`) ?? "", /not an address/);
  assert.match(ok("solana", "USDC", `${SOL.slice(0, -1)}0`) ?? "", /^USDC on Solana: that is not an address/);
  assert.match(ok("solana", "USDC", EVM) ?? "", /not an address/);
  assert.match(ok("base", "ETH", EVM) ?? "", /ETH on base is not one Chit takes/);
  assert.match(ok("bitcoin", "BTC", EVM) ?? "", /not one Chit takes/);
  assert.equal(pairOf("base", "USDC")?.id, "usdc-base");
  assert.deepEqual(VIA_IDS, ["revolut", "iban", "usdc-ethereum", "usdc-base", "usdc-solana"]);
});

test("the words: labels, one-line text (nothing shortened), the neutral payment note, the via of a way", () => {
  const rev: PayWay = { kind: "revolut", handle: "ana" };
  const iban: PayWay = { kind: "iban", iban: DE, name: "Ana Example" };
  const base: PayWay = { kind: "crypto", network: "base", token: "USDC", address: EVM };
  assert.deepEqual([rev, iban, base].map(wayLabel), ["Revolut", "IBAN", "USDC on Base"]);
  assert.deepEqual([rev, iban, base].map(wayId), ["revolut", "iban", "usdc-base"]);
  assert.equal(wayText(rev), "Revolut @ana");
  assert.equal(wayText(iban), "IBAN DE89 3704 0044 0532 0130 00 (Ana Example)");
  assert.equal(wayText({ ...iban, bic: "COBADEFFXXX" } as PayWay), "IBAN DE89 3704 0044 0532 0130 00 (Ana Example, BIC COBADEFFXXX)");
  assert.equal(wayText(base), `USDC on Base ${EVM}`);
  assert.deepEqual([rev, iban, base].map(payNote), ["Paid by Revolut", "Paid by bank transfer", "Paid in USDC on Base"]);
  assert.deepEqual(viaOf(rev), { kind: "revolut", to: "ana" });
  assert.deepEqual(viaOf(iban), { kind: "iban", to: DE });
  assert.deepEqual(viaOf(base, EVM_TX), { kind: "crypto", network: "base", token: "USDC", to: EVM, tx: EVM_TX });
  assert.equal(shortRef(EVM), "0x4b1e…a07d");
});

test("via on a payment: strict, the formats of its kind, never checked against the payee's list; absent: as before", () => {
  const pay = { from: "m2", to: "m1", currency: "EUR", amount: 2000, date: "2026-12-16" };
  validatePayment(pay);
  for (const via of [
    { kind: "revolut", to: "ana" },
    { kind: "iban", to: DE },
    { kind: "crypto", network: "base", token: "USDC", to: EVM },
    { kind: "crypto", network: "ethereum", token: "USDC", to: EVM, tx: EVM_TX },
    { kind: "crypto", network: "solana", token: "USDC", to: SOL, tx: SOL_TX },
  ]) {
    assert.deepEqual(checkVia(via), via);
    validatePayment({ ...pay, via } as never);
  }
  bad(() => checkVia({ kind: "iban", to: "DE89370400440532013001" }), /^via iban: the check digits don't match$/);
  bad(() => checkVia({ kind: "revolut", to: "@ana" }), /^via revolut: /);
  bad(() => checkVia({ kind: "crypto", network: "base", token: "USDC", to: SOL }), /^via USDC on Base: that is not an address/);
  bad(() => checkVia({ kind: "crypto", network: "base", token: "USDC", to: EVM, tx: BARE_HEX }), /^via USDC on Base: that is not a transaction on Base$/);
  bad(() => checkVia({ kind: "crypto", network: "solana", token: "USDC", to: SOL, tx: "" }), /not a transaction on Solana/);
  bad(() => checkVia({ kind: "revolut", to: "ana", tx: EVM_TX }), /unknown key "tx"/);
  bad(() => checkVia({ kind: "crypto", network: "base", token: "USDC" }), /missing to/);
  bad(() => checkVia({ kind: "cash", to: "Ana" }), /kind must be/);
  bad(() => validatePayment({ ...pay, via: "revolut" } as never), /via must be an object/);
});

test("a transaction typed or pasted: the hash itself, or a link to it on an explorer", () => {
  const base = pairOf("base", "USDC")!;
  const eth = pairOf("ethereum", "USDC")!;
  const sol = pairOf("solana", "USDC")!;
  assert.equal(txFromInput("", base), "");
  assert.equal(txFromInput("  ", base), "");
  assert.equal(txFromInput(EVM_TX, base), EVM_TX);
  assert.equal(txFromInput(EVM_TX.slice(2), base), EVM_TX, "an EVM hash typed without 0x");
  assert.equal(txFromInput(`https://basescan.org/tx/${EVM_TX}`, base), EVM_TX);
  assert.equal(txFromInput(`etherscan.io/tx/${EVM_TX}#eventlog`, eth), EVM_TX);
  assert.equal(txFromInput(`https://solscan.io/tx/${SOL_TX}?cluster=mainnet`, sol), SOL_TX);
  assert.equal(txFromInput(`https://explorer.solana.com/tx/${SOL_TX}`, sol), SOL_TX);
  assert.equal(txFromInput("not a hash", base), null);
  assert.equal(txFromInput(`https://basescan.org/address/${EVM}`, base), null);
  assert.equal(txFromInput(`https://solscan.io/tx/${SOL_TX}`, base), null, "a Solana signature is no Base transaction");
});
