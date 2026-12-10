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
 */
import type { Server } from "node:http";
import { createApp, type AppOptions } from "./http.ts";
import { GROUPS_PER_HOUR, IMPORTS_PER_HOUR, REST_WRITES_PER_HOUR, WriteLimiter } from "./limits.ts";
import { normaliseOrigin } from "./links.ts";
import { listen } from "./node.ts";
import { Store } from "./store.ts";

import { marketRates } from "./rates.ts";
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
  /** today's market rates for views; unset = the dashboard shows currencies with no recorded rate on their own */
  rates?: AppOptions["rates"];
  /** SAID_BY_WRITES (default off) */
  saidByWrites?: boolean;
  /** LINK_REUSE (default off) */
  linkReuse?: boolean;
  /** MAIN_CURRENCY_WRITES (default off) */
  mainCurrencyWrites?: boolean;
}

/** An on/off switch from the environment: "on", "1", "true" or "yes" (any case) is on; anything else is off. */
export function envSwitch(value: string | undefined): boolean {
  return ["on", "1", "true", "yes"].includes((value ?? "").trim().toLowerCase());
}

export interface Running {
  server: Server;
  store: Store;
  /** http://host:port the server listens on */
  url: string;
  close(): Promise<void>;
}

export async function startServer(options: StartOptions): Promise<Running> {
  const store = Store.open(options.dbPath);
  try {
    // A port of 0 is only known after listen; links need the origin, so resolve the app lazily.
    let handler: ((request: Request) => Promise<Response>) | undefined;
    const server = await listen((request) => handler!(request), options.port, options.host);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : options.port;
    const url = `http://${options.host === "0.0.0.0" ? "127.0.0.1" : options.host}:${port}`;
    const publicOrigin = normaliseOrigin(options.publicOrigin?.trim() || `http://localhost:${port}`);
    const now = options.now ?? Date.now;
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
      ...(options.rates ? { rates: options.rates } : {}),
      saidByWrites: options.saidByWrites === true,
      linkReuse: options.linkReuse === true,
      mainCurrencyWrites: options.mainCurrencyWrites === true,
    });
    return {
      server,
      store,
      url,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            store.close();
            resolve();
          });
        }),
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
  if (createKey && createKey.length < 32) throw new Error("CREATE_KEY must be at least 32 characters (openssl rand -hex 32)");
  const running = await startServer({
    port,
    host: env.HOST?.trim() || "127.0.0.1",
    dbPath: env.DB_PATH?.trim() || "./data/chit.sqlite",
    ...(env.PUBLIC_ORIGIN?.trim() ? { publicOrigin: env.PUBLIC_ORIGIN.trim() } : {}),
    ...(createKey ? { createKey } : {}),
    // MARKET_RATES=off: the server asks nobody for rates
    ...(env.MARKET_RATES?.trim() === "off" ? {} : { rates: marketRates() }),
    saidByWrites: envSwitch(env.SAID_BY_WRITES),
    linkReuse: envSwitch(env.LINK_REUSE),
    mainCurrencyWrites: envSwitch(env.MAIN_CURRENCY_WRITES),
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
