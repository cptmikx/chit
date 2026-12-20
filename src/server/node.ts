/** Runs a web-standard handler (Request in, Response out) on node:http. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { BODY_DEADLINE_MS, MAX_BODY_BYTES, MCP_MAX_BODY_BYTES, UNREAD_BYTES, UNREAD_MS } from "./limits.ts";

export type Handler = (request: Request) => Promise<Response>;

/** Methods handed to the app. Anything else gets 405 here: `new Request()` throws on odd tokens. */
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

const BASE_HEADERS = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function refuse(res: ServerResponse, status: number, error: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...BASE_HEADERS, ...extra });
  res.end(JSON.stringify({ error }));
}

export function toWebRequest(req: IncomingMessage, signal: AbortSignal): Request {
  // Routing uses only the path. The Host header is never trusted for anything.
  const url = new URL(req.url ?? "/", "http://localhost");
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(url, {
    method,
    headers,
    signal,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
  } as RequestInit);
}

/** Answers being sent go out in pieces of this size, so a slow reader that still takes some is told from one that
 * takes nothing. */
const PIECE = 64 * 1024;

/** Answers whose reader is behind, and what each still holds in memory, the one waiting longest first. */
const unread = new Map<ServerResponse, number>();

/** Resolves on drain, or as soon as the socket closes (a client that left never drains). `held`: what waits with it. A
 * reader that takes nothing for UNREAD_MS is cut off, and when all that waits is more than UNREAD_BYTES, those waiting
 * longest are: connections that are opened and never read must not fill the memory. */
function drained(res: ServerResponse, held: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => res.destroy(), UNREAD_MS);
    timer.unref();
    unread.set(res, held);
    let sum = 0;
    for (const n of unread.values()) sum += n;
    for (const [slow, n] of unread) {
      if (sum <= UNREAD_BYTES) break;
      sum -= n;
      slow.destroy();
    }
    const done = () => {
      clearTimeout(timer);
      unread.delete(res);
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

export async function sendWebResponse(response: Response, res: ServerResponse, method: string): Promise<void> {
  if (res.destroyed) {
    await response.body?.cancel().catch(() => {});
    return;
  }
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body || method === "HEAD") {
    await response.body?.cancel().catch(() => {});
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    while (!res.destroyed) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let at = 0; at < value.byteLength && !res.destroyed; at += PIECE) {
        if (!res.write(value.subarray(at, at + PIECE))) await drained(res, value.byteLength); // all of it: the rest of the piece stays in memory too
      }
    }
  } finally {
    reader.cancel().catch(() => {});
    if (!res.destroyed) res.end();
  }
}

/** 512 KB on the MCP route (an import), 64 KB everywhere else. */
export function bodyLimitOf(target: string): number {
  const path = target.split("?", 1)[0]!;
  return path === "/mcp" || path.startsWith("/mcp/") ? MCP_MAX_BODY_BYTES : MAX_BODY_BYTES;
}

export function nodeListener(handler: Handler) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const method = req.method ?? "GET";
    if (!METHODS.has(method)) {
      req.resume();
      return refuse(res, 405, "method not allowed", { allow: "GET, HEAD, POST" });
    }
    const target = req.url ?? "/";
    if (!target.startsWith("/") || target.startsWith("//")) {
      req.resume();
      return refuse(res, 400, "bad request");
    }
    const declared = Number(req.headers["content-length"] ?? 0);
    const limit = bodyLimitOf(target);
    if (declared > limit) {
      req.resume();
      return refuse(res, 413, `request too large (${limit / 1024} KB at most)`, { connection: "close" });
    }
    // A body trickled in slowly would otherwise hold a connection slot.
    const timer = setTimeout(() => {
      if (!req.complete) req.destroy();
    }, BODY_DEADLINE_MS);
    timer.unref();
    req.once("close", () => clearTimeout(timer));
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    // Building the Request stays inside the chain: whatever it throws becomes a 500, never an uncaught exception.
    Promise.resolve()
      .then(() => handler(toWebRequest(req, controller.signal)))
      .then((response) => sendWebResponse(response, res, method))
      .catch(() => {
        if (res.destroyed) return;
        if (!res.headersSent) res.writeHead(500, BASE_HEADERS);
        res.end('{"error":"internal error"}');
      });
  };
}

export function listen(handler: Handler, port: number, host: string): Promise<Server> {
  const server = createServer(nodeListener(handler));
  // Keep-alive outlasts a fronting proxy's idle timeout (Fly), so the proxy never reuses a socket node just closed.
  server.requestTimeout = 5 * 60_000;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
