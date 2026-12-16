/**
 * `node src/server/main.ts`: the Chit server.
 *
 * Environment:
 *   PORT            listen port (8080)
 *   HOST            listen address (127.0.0.1; containers set 0.0.0.0)
 *   DB_PATH         SQLite file (./data/chit.sqlite; on Fly /data/chit.sqlite on the volume)
 *   PUBLIC_ORIGIN   the public https origin, e.g. https://<app>.fly.dev (default http://localhost:<PORT>)
 *   CREATE_KEY      secret needed to create a group (x-create-key); unset = group creation refused. The key's holder
 *                   can also mint one-time create codes (POST /api/create-codes, scripts/create-code.ts) and send a
 *                   friend the link /new#code=<code> to start one group of their own without the key.
 *   SAID_BY_WRITES  "on": the MCP tools take said_by (who is typing on a shared assistant account). Off (default): the
 *                   tools don't offer it; entries that already carry said_by are read and shown either way. Turn it on
 *                   only once every phone runs an app that reads said_by, and don't roll back past this version after.
 *   LINK_REUSE      "on": a person may add the connector link they already use to another of their groups (the
 *                   dashboard's "Use my existing link here too"). Off (default): a key stays in one group, as before.
 *   MAIN_CURRENCY_WRITES "on": a note may set the group's main currency (chit_note main_currency, the dashboard's
 *                   Group tab). Off (default): no route writes one; notes that already carry it are read and followed
 *                   either way. Turn it on only once every phone runs an app that reads it, and don't roll back past
 *                   this version after.
 *   TAB_WRITES      "on": a tab (two people, no group) may be started (with the create key or a code, or with
 *                   MEMBER_TABS by a person in a group here) and closed, and may take its person's own connector link
 *                   by passkey. Off (default): no route writes a tab's start or close; tabs already stored are read and
 *                   keep working. Turn it on only once every phone runs an app that reads tabs (that build is the
 *                   rollback floor), and don't roll back past it after.
 *   MEMBER_TABS     "on" (with TAB_WRITES): a person in a group here starts a tab with their own passkey, no key or
 *                   code; at most 3 a day and 30 in all per person, 50 a day on the server. Off (default): only with a
 *                   key or code.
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
 */
import type { Server } from "node:http";
import { createApp, type AppOptions } from "./http.ts";
import { GROUPS_PER_HOUR, IMPORTS_PER_HOUR, REST_WRITES_PER_HOUR, WriteLimiter } from "./limits.ts";
import { normaliseOrigin } from "./links.ts";
import { listen } from "./node.ts";
import { Pusher, pushDbPath } from "./push.ts";
import { vapidKeys } from "./webpush.ts";
import { Store } from "./store.ts";

import { latestOnly, market, type Market, type RateTable } from "./rates.ts";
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
  /** VAPID_PRIVATE_KEY: phone notifications on (unset: off everywhere) */
  vapidPrivateKey?: string;
  /** tests only: notification tuning and a fake push service. `testOrigins` are origins taken as push endpoints
   * besides the real push services (an e2e's server on localhost); there is no environment variable for it. */
  push?: { testOrigins?: string[]; fetch?: typeof fetch; quietMs?: number; maxWaitMs?: number; sendTimeoutMs?: number; retryMs?: number[]; maxAgeMs?: number };
  /** TAB_WRITES (default off) */
  tabWrites?: boolean;
  /** MEMBER_TABS (default off; needs tabWrites) */
  memberTabs?: boolean;
  /** the caps on tabs people start themselves (default limits.TAB_CAPS) */
  tabCaps?: AppOptions["tabCaps"];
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
  /** http://host:port the server listens on */
  url: string;
  close(): Promise<void>;
}

export async function startServer(options: StartOptions): Promise<Running> {
  // a VAPID key that cannot be read stops the start here, before anything listens
  if (options.vapidPrivateKey) vapidKeys(options.vapidPrivateKey);
  const store = Store.open(options.dbPath, { memberTabs: options.tabWrites === true && options.memberTabs === true });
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
      ...(pusher ? { pusher } : {}),
      tabWrites: options.tabWrites === true,
      memberTabs: options.memberTabs === true,
      ...(options.tabCaps ? { tabCaps: options.tabCaps } : {}),
    });
    // what a stopped machine left: handed over from each group's cursor and sent now (older than a day: dropped)
    pusher?.start();
    return {
      server,
      store,
      ...(pusher ? { pusher } : {}),
      url,
      close: async () => {
        // before the stop, within 3 s: open windows handed over, every waiting message tried once; the rest waits
        await pusher?.close(3000).catch(() => {});
        await new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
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
  // on unless switched off: the owner's default ("convert at that day's rate by default")
  const autoRate = env.AUTO_RATE?.trim().toLowerCase() !== "off";
  if (createKey && createKey.length < 32) throw new Error("CREATE_KEY must be at least 32 characters (openssl rand -hex 32)");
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
    ...(env.VAPID_PRIVATE_KEY?.trim() ? { vapidPrivateKey: env.VAPID_PRIVATE_KEY.trim() } : {}),
    tabWrites: envSwitch(env.TAB_WRITES),
    memberTabs: envSwitch(env.MEMBER_TABS),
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
      tab_writes: envSwitch(env.TAB_WRITES) ? "on" : "off",
      member_tabs: envSwitch(env.TAB_WRITES) && envSwitch(env.MEMBER_TABS) ? "on" : "off",
      market_rates: marketOn ? "on" : "off",
      auto_rate: autoRate && marketOn ? "on" : "off",
      notifications: running.pusher ? "on" : "off (no VAPID_PRIVATE_KEY)",
    })}\n`,
  );
  const stop = () => {
    running.close().then(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`chit failed to start: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exit(1);
  });
}
