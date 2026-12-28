/**
 * `node src/server/main.ts`: the Chit server.
 *
 * Environment:
 *   PORT            listen port (8080)
 *   HOST            listen address (127.0.0.1; containers set 0.0.0.0)
 *   DB_PATH         SQLite file (./data/chit.sqlite; on Fly /data/chit.sqlite on the volume)
 *   PUBLIC_ORIGIN   the public https origin, e.g. https://<app>.fly.dev (default http://localhost:<PORT>)
 *   CREATE_KEY      secret needed to create a group (x-create-key); unset = no group by key or create code (a member
 *                   may still start a group with MEMBER_GROUPS, or a tab with MEMBER_TABS). The key's holder
 *                   can also mint one-time create codes (POST /api/create-codes, scripts/create-code.ts) and send a
 *                   friend the link /new#code=<code> to start one group of their own without the key.
 *   SAID_BY_WRITES  "on": the MCP tools take said_by (who is typing on a shared assistant account). Off (default): the
 *                   tools don't offer it; entries that already carry said_by are read and shown either way. Turn it on
 *                   only once every phone runs an app that reads said_by, and don't roll back past this version after.
 *   LINK_REUSE      "on": a person may add the connector link they already use to another of their groups (the
 *                   dashboard's "Use my existing link here too"). Off (default): no link is added to another group;
 *                   links added already keep working, and a tab may still take its own person's link (TAB_WRITES),
 *                   as may a group the person starts or joins through Claude (MEMBER_GROUPS).
 *   MAIN_CURRENCY_WRITES "on": a note may set the group's main currency (chit_note main_currency, the dashboard's
 *                   Group tab). Off (default): no route writes one; notes that already carry it are read and followed
 *                   either way. Turn it on only once every phone runs an app that reads it, and don't roll back past
 *                   this version after.
 *   ARCHIVE_WRITES  "on": a note may archive or reopen the group (chit_note archive, the dashboard's "Archive"). Off
 *                   (default): no route writes one; groups archived already are read and shown either way. Turn it on
 *                   only once every phone runs an app that reads it, and don't roll back past this version after.
 *   REQUEST_WRITES  "on": a member may ask someone to pay them back (a note with `request`: chit_request_payment,
 *                   the dashboard's "Ask to pay"); the asked side is told by phone and by their assistant. Off
 *                   (default): no route writes one; requests already made are read and shown either way. Turn it on
 *                   only once every phone runs an app that reads it, and don't roll back past this version after.
 *   TICK_SYNC       "on": a member may link a device with their passkey (one signature per device) and their History
 *                   ticks are kept for each linked device (src/server/ticks.ts, its own file beside the record).
 *                   Off (default): ticks live in one browser, as before. Nothing in the record depends on it, so it
 *                   can be turned off again at any time (linked devices then keep their own copy).
 *   PAY_TO_WRITES   "on": a member may list their ways to be paid (Revolut, IBAN, a crypto address; the dashboard's
 *                   Group tab, with their passkey only) and a payment may say how it was made (`via`). Off (default):
 *                   no route writes either; lists and payments that already carry them are read and shown either way.
 *                   Turn it on only once every phone runs an app that reads them, and don't roll back past this
 *                   version after.
 *   CHAIN_LOOKUP    "on": a payment recorded as made in crypto (a `via` with a network) is looked up on that network's
 *                   public node (src/server/onchain.ts, src/server/chainscan): found, pending, final, with its explorer
 *                   link, shown on the payment and told to the payee once. What leaves the server: the payee's
 *                   address, the transaction hash and block or page numbers; no amount, no name, nothing about the group.
 *                   Off (default): no lookup and no network call at all. CHAIN_RPC_ETHEREUM, CHAIN_RPC_BASE,
 *                   CHAIN_RPC_SOLANA: another node to ask instead of the keyless public one.
 *   TAB_WRITES      "on": a tab (two people, no group) may be started (with the create key or a code, or with
 *                   MEMBER_TABS by a person in a group here) and closed, and may take its person's own connector link
 *                   by passkey. Off (default): no route writes a tab's start or close; tabs already stored are read and
 *                   keep working. Turn it on only once every phone runs an app that reads tabs (that build is the
 *                   rollback floor), and don't roll back past it after.
 *   MEMBER_TABS     "on" (with TAB_WRITES): a person in a group here starts a tab with their own passkey, no key or
 *                   code; at most 3 a day and 30 in all per person, 50 a day on the server. Off (default): only with a
 *                   key or code.
 *   MEMBER_GROUPS   "on": a person in a group here starts a new group with their own passkey, no key or code
 *                   (chit_start_group, the page /new#name=…&with=…): one signature makes the group, invites the people
 *                   it names (a genesis with `invites`) and may bring in the connector link that asked. At most 3 a day
 *                   and 20 in all per person, 30 a day on the server, each one of the GROUPS_PER_HOUR too. Needs no
 *                   other switch. Off (default): only with a key or code, and no genesis with `invites` is written.
 *                   Turn it on only once every phone runs an app that reads such a genesis (that build is the rollback
 *                   floor), and don't roll back past it after.
 *   MARKET_RATES    "off": the server asks nobody for market rates (no view at a market rate, no automatic rate, no
 *                   fetch at all). Default: on (public tables, src/server/rates.ts; each request carries only a day).
 *   AUTO_RATE       "off": a new entry in another currency than the group's main currency is saved with no rate, as
 *                   before. Default: on (it records the market rate of its day into the main currency, marked
 *                   automatic). A preference, not a rollout gate: an automatic rate is an ordinary fx item.
 *   VAPID_PRIVATE_KEY  phone notifications (Web Push, src/server/push.ts): the base64url P-256 private key from
 *                   scripts/vapid-keys.ts. Unset: notifications are off everywhere (no route, no file, the page shows
 *                   nothing about them). On: they keep a second file beside DB_PATH (chit.sqlite -> chit-push.sqlite).
 *                   The contact claim pushes carry is PUBLIC_ORIGIN, never an email. Never logged; changing it makes
 *                   every phone turn notifications on again.
 *   STATS_KEY       usage counts (src/server/usage.ts): a secret of 32+ characters, not the CREATE_KEY, that reads
 *                   GET /api/stats (x-stats-key) and the page /stats#<key>, and nothing else. Set, the server counts
 *                   page opens per UTC day (one integer per day and kind: no IP, no device, no group but the
 *                   showcase ones, no time of day) in a table of its own (stat_days); the rest is worked out from
 *                   what it stores anyway.
 *                   Unset (default): both routes are 404 and nothing is counted.
 *   STATS_SHOWCASE  comma-separated group ids (a public sample group) whose page opens are counted on their own line
 *                   too, all of them together, with those on a device that had no copy of the group yet. Only with
 *                   STATS_KEY.
 *   STATS_LANDING   the web address of your own landing page (https://you.github.io): its visits are counted too, one
 *                   number a day (POST /api/landing, only from a page on that origin). Unset (default): that route is
 *                   404. Only with STATS_KEY.
 */
import { existsSync, realpathSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { createApp, type AppOptions } from "./http.ts";
import { GROUPS_PER_HOUR, IMPORTS_PER_HOUR, REST_WRITES_PER_HOUR, WriteLimiter } from "./limits.ts";
import { normaliseOrigin } from "./links.ts";
import { listen } from "./node.ts";
import { TickSync, ticksDbPath } from "./ticks.ts";
import { Pusher, pushDbPath } from "./push.ts";
import { endpointsFromEnv, type ChainOptions } from "./chainscan/index.ts";
import { ChainLookups, foundMessage } from "./onchain.ts";
import { vapidKeys } from "./webpush.ts";
import { Store } from "./store.ts";
import { statsSettings, Usage } from "./usage.ts";

import { DAYS_PER_CALL, latestOnly, market, type Market, type RateTable } from "./rates.ts";
import { mainCurrencyOf } from "../core/ledger.ts";
import { marketDays } from "../core/convert.ts";
import { owedNow } from "../core/requests.ts";
export interface StartOptions {
  port: number;
  host: string;
  dbPath: string;
  publicOrigin?: string;
  createKey?: string;
  webRoot?: string;
  now?: () => number;
  writesPerHour?: number;
  importsPerHour?: number;
  /** accepted passkey-signed REST writes per group + actor per hour */
  restWritesPerHour?: number;
  /** group creations per hour, server-wide */
  groupsPerHour?: number;
  log?: AppOptions["log"];
  /** the fetch the market-rate tables use (src/server/rates.ts market: dated tables kept in the database, the latest
   * table); unset, and no `rates`: no market rates at all (MARKET_RATES=off) */
  marketFetch?: typeof fetch;
  /** one fixed "latest" table instead (it stands for today only); used when marketFetch is unset */
  rates?: () => Promise<RateTable | null>;
  /** a market of its own (tests, or another source of day tables); wins over marketFetch and rates */
  market?: Market;
  /** AUTO_RATE (default off here; main() turns it on unless AUTO_RATE=off) */
  autoRate?: boolean;
  /** how long a write waits for the automatic rate's table (default 2.5 s) */
  rateBudgetMs?: number;
  /** SAID_BY_WRITES (default off) */
  saidByWrites?: boolean;
  /** LINK_REUSE (default off) */
  linkReuse?: boolean;
  /** MAIN_CURRENCY_WRITES (default off) */
  mainCurrencyWrites?: boolean;
  /** ARCHIVE_WRITES (default off) */
  archiveWrites?: boolean;
  /** REQUEST_WRITES (default off) */
  requestWrites?: boolean;
  /** PAY_TO_WRITES (default off) */
  payToWrites?: boolean;
  /** TICK_SYNC (default off) */
  tickSync?: boolean;
  /** VAPID_PRIVATE_KEY: phone notifications on (unset: off everywhere) */
  vapidPrivateKey?: string;
  /** tests only: notification tuning and a fake push service. `testOrigins` are origins taken as push endpoints
   * besides the real push services (an e2e's server on localhost); there is no environment variable for it. */
  push?: { testOrigins?: string[]; fetch?: typeof fetch; quietMs?: number; maxWaitMs?: number; sendTimeoutMs?: number; retryMs?: number[]; maxAgeMs?: number };
  /** CHAIN_LOOKUP (default off): crypto payments looked up on public nodes */
  chainLookup?: boolean;
  /** the lookups' options: CHAIN_RPC_* endpoints (endpointsFromEnv); tests pass a fake fetch, short timeouts and a
   * faster schedule (there is no environment variable for those) */
  chain?: ChainOptions & { firstChecksMs?: number[]; seenFastMs?: number };
  /** TAB_WRITES (default off) */
  tabWrites?: boolean;
  /** MEMBER_TABS (default off; needs tabWrites) */
  memberTabs?: boolean;
  /** MEMBER_GROUPS (default off) */
  memberGroups?: boolean;
  /** the caps on groups people start themselves (default limits.GROUP_CAPS) */
  groupCaps?: AppOptions["groupCaps"];
  /** the caps on tabs people start themselves (default limits.TAB_CAPS) */
  tabCaps?: AppOptions["tabCaps"];
  /** STATS_KEY: usage counts on, read with this key (unset: off, nothing counted) */
  statsKey?: string;
  /** STATS_SHOWCASE: the groups whose page opens are counted on their own line too */
  statsShowcase?: string[];
  /** STATS_LANDING: the origin of the landing page whose visits are counted (unset: none are) */
  statsLanding?: string;
}

/** An on/off switch from the environment: "on", "1", "true" or "yes" (any case) is on; anything else is off. */
export function envSwitch(value: string | undefined): boolean {
  return ["on", "1", "true", "yes"].includes((value ?? "").trim().toLowerCase());
}

export interface Running {
  server: Server;
  store: Store;
  /** phone notifications, when a VAPID key is set */
  pusher?: Pusher;
  /** CHAIN_LOOKUP: the chain lookups */
  chain?: ChainLookups;
  /** STATS_KEY: the usage counts */
  usage?: Usage;
  /** http://host:port the server listens on */
  url: string;
  close(): Promise<void>;
}

export async function startServer(options: StartOptions): Promise<Running> {
  // a VAPID key that cannot be read stops the start here, before anything listens
  if (options.vapidPrivateKey) vapidKeys(options.vapidPrivateKey);
  const store = Store.open(options.dbPath, {
    memberTabs: options.tabWrites === true && options.memberTabs === true,
    memberGroups: options.memberGroups === true,
    onchain: options.chainLookup === true,
    stats: !!options.statsKey,
  });
  try {
    // A port of 0 is only known after listen; links need the origin, so resolve the app lazily.
    let handler: ((request: Request) => Promise<Response>) | undefined;
    const server = await listen((request) => handler!(request), options.port, options.host);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : options.port;
    const url = `http://${options.host === "0.0.0.0" ? "127.0.0.1" : options.host}:${port}`;
    const publicOrigin = normaliseOrigin(options.publicOrigin?.trim() || `http://localhost:${port}`);
    const now = options.now ?? Date.now;
    const rates: Market | undefined = options.market
      ? options.market
      : options.marketFetch
      ? market({
          fetchImpl: options.marketFetch,
          now,
          store,
          ...(options.rates ? { latest: options.rates } : {}),
          log: (msg) => (options.log ?? ((l) => process.stdout.write(`${JSON.stringify(l)}\n`)))({ t: new Date(now()).toISOString(), route: "rates", msg }),
        })
      : options.rates
        ? latestOnly(options.rates, now)
        : undefined;
    // phone notifications: only with a VAPID key; the contact claim is the public origin
    const log = options.log ?? ((l) => process.stdout.write(`${JSON.stringify({ t: new Date(now()).toISOString(), ...l })}\n`));
    let pusher: Pusher | undefined;
    if (options.vapidPrivateKey) {
      try {
        pusher = new Pusher({
          store,
          // its own file beside the record: a push write never takes the record's lock
          path: pushDbPath(options.dbPath),
          privateKey: options.vapidPrivateKey,
          publicOrigin,
          now,
          log,
          ...(options.push?.fetch ? { fetchImpl: options.push.fetch } : {}),
          ...(options.push?.testOrigins ? { testOrigins: options.push.testOrigins } : {}),
          ...(options.push?.quietMs !== undefined ? { quietMs: options.push.quietMs } : {}),
          ...(options.push?.maxWaitMs !== undefined ? { maxWaitMs: options.push.maxWaitMs } : {}),
          ...(options.push?.sendTimeoutMs !== undefined ? { sendTimeoutMs: options.push.sendTimeoutMs } : {}),
          ...(options.push?.retryMs ? { retryMs: options.push.retryMs } : {}),
          ...(options.push?.maxAgeMs !== undefined ? { maxAgeMs: options.push.maxAgeMs } : {}),
        });
      } catch (error) {
        // its file is damaged, read-only or held: no notifications until a restart; the record is served as ever
        log({ route: "push", msg: `off: the push file can't be opened (${error instanceof Error ? error.message : "unknown error"})` });
      }
    }
    // a payment request's figure at send time: Settle up in the main currency, at the same rates as the views
    if (pusher) {
      pusher.owedOn = async (state, from, to) => {
        const main = mainCurrencyOf(state)?.currency;
        if (!main || !rates) return owedNow(state, from, to);
        const days = marketDays(state.entries, main);
        let got = new Map<string, RateTable | null>();
        try {
          if (days.length) got = await rates.days(days, DAYS_PER_CALL);
        } catch {
          // a rate source that is down: the entries without a rate stay out ("about")
        }
        return owedNow(state, from, to, (d) => got.get(d));
      };
    }
    // TICK_SYNC: a member's ticks for their linked devices, in a file of its own (a damaged one: off, the record served)
    let ticks: TickSync | undefined;
    if (options.tickSync === true) {
      try {
        ticks = new TickSync({ path: ticksDbPath(options.dbPath), state: (g) => store.state(g), publicOrigin, now });
      } catch (error) {
        log({ route: "ticks", msg: `off: the ticks file can't be opened (${error instanceof Error ? error.message : "unknown error"})` });
      }
    }
    // CHAIN_LOOKUP: only with the switch on is anything looked up (or the engine reached at all)
    let chain: ChainLookups | undefined;
    if (options.chainLookup === true) {
      const { firstChecksMs, seenFastMs, ...engine } = options.chain ?? {};
      chain = new ChainLookups({
        store,
        ...(rates ? { market: rates } : {}),
        chain: engine,
        now,
        log,
        ...(firstChecksMs ? { firstChecksMs } : {}),
        ...(seenFastMs !== undefined ? { seenFastMs } : {}),
      });
      if (pusher) {
        const p = pusher;
        chain.onFound = (group, seq, payee) => {
          p.chainFound(group, seq, payee);
        };
        p.chainText = (group, seq, state) => {
          const row = store.onchainRow(group, seq);
          return row ? foundMessage(row, state) : null;
        };
      }
    }
    // STATS_KEY: page opens counted per day, in memory and written once a minute (and at the stop below)
    const usage = options.statsKey
      ? new Usage({ store, showcase: options.statsShowcase ?? [], landing: !!options.statsLanding, now, log })
      : undefined;
    handler = createApp({
      store,
      publicOrigin,
      ...(options.createKey ? { createKey: options.createKey } : {}),
      ...(options.webRoot ? { webRoot: options.webRoot } : {}),
      now,
      limiter: new WriteLimiter(options.writesPerHour, now),
      importLimiter: new WriteLimiter(options.importsPerHour ?? IMPORTS_PER_HOUR, now),
      restLimiter: new WriteLimiter(options.restWritesPerHour ?? REST_WRITES_PER_HOUR, now),
      groupLimiter: new WriteLimiter(options.groupsPerHour ?? GROUPS_PER_HOUR, now),
      ...(options.log ? { log: options.log } : {}),
      ...(rates ? { market: rates } : {}),
      autoRate: options.autoRate === true,
      ...(options.rateBudgetMs !== undefined ? { rateBudgetMs: options.rateBudgetMs } : {}),
      saidByWrites: options.saidByWrites === true,
      linkReuse: options.linkReuse === true,
      mainCurrencyWrites: options.mainCurrencyWrites === true,
      archiveWrites: options.archiveWrites === true,
      requestWrites: options.requestWrites === true,
      payToWrites: options.payToWrites === true,
      ...(pusher ? { pusher } : {}),
      ...(chain ? { chain } : {}),
      ...(ticks ? { ticks } : {}),
      tabWrites: options.tabWrites === true,
      memberTabs: options.memberTabs === true,
      ...(options.tabCaps ? { tabCaps: options.tabCaps } : {}),
      memberGroups: options.memberGroups === true,
      ...(options.groupCaps ? { groupCaps: options.groupCaps } : {}),
      ...(usage ? { stats: { key: options.statsKey!, usage, ...(options.statsLanding ? { landing: options.statsLanding } : {}) } } : {}),
    });
    // what a stopped machine left: handed over from each group's cursor and sent now (older than a day: dropped)
    pusher?.start();
    chain?.start();
    return {
      server,
      store,
      ...(pusher ? { pusher } : {}),
      ...(chain ? { chain } : {}),
      ...(usage ? { usage } : {}),
      url,
      close: async () => {
        // before the stop, within 3 s: open windows handed over, every waiting message tried once; the rest waits
        await chain?.close(2000).catch(() => {});
        await pusher?.close(3000).catch(() => {});
        await new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            ticks?.close();
            usage?.close();
            store.close();
            resolve();
          });
        });
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

async function main(): Promise<void> {
  const env = process.env;
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be a port number");
  const createKey = env.CREATE_KEY?.trim() || undefined;
  const marketOn = env.MARKET_RATES?.trim().toLowerCase() !== "off";
  // on unless switched off: an entry with no rate of its own takes its day's market rate
  const autoRate = env.AUTO_RATE?.trim().toLowerCase() !== "off";
  if (createKey && createKey.length < 32) throw new Error("CREATE_KEY must be at least 32 characters (openssl rand -hex 32)");
  // STATS_KEY: a key that only reads counts (a short one, or the create key, stops the start here)
  const stats = statsSettings(env.STATS_KEY, env.STATS_SHOWCASE, createKey, env.STATS_LANDING);
  // CHAIN_LOOKUP: another node per network, read (and a typo refused) only with the switch on
  const chainLookup = envSwitch(env.CHAIN_LOOKUP);
  const endpoints = chainLookup ? endpointsFromEnv(env) : {};
  const running = await startServer({
    port,
    host: env.HOST?.trim() || "127.0.0.1",
    dbPath: env.DB_PATH?.trim() || "./data/chit.sqlite",
    ...(env.PUBLIC_ORIGIN?.trim() ? { publicOrigin: env.PUBLIC_ORIGIN.trim() } : {}),
    ...(createKey ? { createKey } : {}),
    // MARKET_RATES=off: the server asks nobody for rates
    ...(marketOn ? { marketFetch: fetch } : {}),
    autoRate,
    saidByWrites: envSwitch(env.SAID_BY_WRITES),
    linkReuse: envSwitch(env.LINK_REUSE),
    mainCurrencyWrites: envSwitch(env.MAIN_CURRENCY_WRITES),
    archiveWrites: envSwitch(env.ARCHIVE_WRITES),
    requestWrites: envSwitch(env.REQUEST_WRITES),
    payToWrites: envSwitch(env.PAY_TO_WRITES),
    tickSync: envSwitch(env.TICK_SYNC),
    ...(env.VAPID_PRIVATE_KEY?.trim() ? { vapidPrivateKey: env.VAPID_PRIVATE_KEY.trim() } : {}),
    tabWrites: envSwitch(env.TAB_WRITES),
    memberTabs: envSwitch(env.MEMBER_TABS),
    memberGroups: envSwitch(env.MEMBER_GROUPS),
    chainLookup,
    ...(chainLookup ? { chain: { endpoints } } : {}),
    ...(stats ? { statsKey: stats.key, statsShowcase: stats.showcase, ...(stats.landing ? { statsLanding: stats.landing } : {}) } : {}),
  });
  process.stdout.write(
    `${JSON.stringify({
      t: new Date().toISOString(),
      msg: "chit started",
      port,
      create: createKey ? "on" : "off (no CREATE_KEY)",
      public_origin: env.PUBLIC_ORIGIN?.trim() ? "set" : "default localhost",
      said_by_writes: envSwitch(env.SAID_BY_WRITES) ? "on" : "off",
      link_reuse: envSwitch(env.LINK_REUSE) ? "on" : "off",
      main_currency_writes: envSwitch(env.MAIN_CURRENCY_WRITES) ? "on" : "off",
      archive_writes: envSwitch(env.ARCHIVE_WRITES) ? "on" : "off",
      request_writes: envSwitch(env.REQUEST_WRITES) ? "on" : "off",
      pay_to_writes: envSwitch(env.PAY_TO_WRITES) ? "on" : "off",
      tick_sync: envSwitch(env.TICK_SYNC) ? "on" : "off",
      tab_writes: envSwitch(env.TAB_WRITES) ? "on" : "off",
      member_tabs: envSwitch(env.TAB_WRITES) && envSwitch(env.MEMBER_TABS) ? "on" : "off",
      member_groups: envSwitch(env.MEMBER_GROUPS) ? "on" : "off",
      market_rates: marketOn ? "on" : "off",
      auto_rate: autoRate && marketOn ? "on" : "off",
      notifications: running.pusher ? "on" : "off (no VAPID_PRIVATE_KEY)",
      chain_lookup: chainLookup ? `on${Object.keys(endpoints).length ? ` (own node: ${Object.keys(endpoints).join(", ")})` : ""}` : "off",
      stats: stats ? `on${stats.showcase.length ? ` (showcase: ${stats.showcase.length})` : ""}${stats.landing ? " (landing page)" : ""}` : "off (no STATS_KEY)",
    })}\n`,
  );
  // a fresh checkout started without the build: the pages would stay on "Loading…" with nothing said anywhere
  if (!existsSync(fileURLToPath(new URL("../../web/dist/app.js", import.meta.url)))) {
    process.stderr.write("web/dist/app.js is missing, so no page can open: run `npm run build:web`.\n");
  }
  const stop = () => {
    running.close().then(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

// started as the program, not imported by a test. Not import.meta.main: Node 24.2 says false there for a .ts file, and
// the server would end at once without a word.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`chit failed to start: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exit(1);
  });
}
