// Which 3-letter codes are currencies. Asked before something new is written (a typo like "ERU" would split the
// group's totals for good), never when a record is read: money.ts exponentOf takes any 3-letter code, so an entry
// already in a record always folds the same, whatever this list says.
import type { Currency } from "./types.ts";

/** The currencies in use today (ISO 4217), what a list to pick from offers. */
export const CURRENCIES: readonly Currency[] = (
  "AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY " +
  "COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS " +
  "INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP " +
  "MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR " +
  "SDG SEK SGD SHP SLE SOS SRD SSP STN SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST " +
  "XAF XCD XCG XOF XPF YER ZAR ZMW ZWG"
).split(" ");

let known: Set<string> | null = null;

/** A currency of today, or one the platform still knows from before (an imported history may be in HRK or DEM). */
export function isCurrency(code: string): boolean {
  if (!known) {
    known = new Set(CURRENCIES);
    try {
      for (const c of Intl.supportedValuesOf("currency")) known.add(c);
    } catch {
      /* an older browser: today's currencies only */
    }
  }
  return known.has(code);
}
