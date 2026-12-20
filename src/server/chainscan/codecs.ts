// The address codec the lookups need: base58 (Solana keys and signatures). Decoding is src/core/payto.ts's, the same
// code the fold checks a listed address with, so the lookups and the record never disagree on what is well formed (only
// format checks: an address that decodes is well formed, nothing more). The encoder here is the inverse, for building
// test fixtures.
export { base58Decode } from "../../core/payto.ts";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
