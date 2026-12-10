// A "Start your own group" link for a friend: mints one create code on a Chit server and prints the link
// <origin>/new#code=<code>. The friend opens it on their phone and makes one group; the code then stops working.
// They never see the server's create key.
//
//   printf %s "$CREATE_KEY" | node scripts/create-code.ts https://your-host --label "for Dana"
//   printf %s "$CREATE_KEY" | node scripts/create-code.ts https://your-host --list
//
// The create key is read from stdin only (typed at a prompt, it is not echoed) and is never printed or passed as an
// argument. The code is shown once, here; the server keeps only its SHA-256. --list shows labels and whether each
// code was used, never a code.
import { normaliseOrigin } from "../src/server/links.ts";

const USAGE = 'usage: printf %s "$CREATE_KEY" | node scripts/create-code.ts https://host [--label "for Dana"] [--list]';

function fail(text: string, code = 2): never {
  process.stderr.write(`${text}\n`);
  process.exit(code);
}

function parseArgs(argv: string[]): { origin: string; label?: string; list: boolean } {
  let origin = "";
  let label: string | undefined;
  let list = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--list") list = true;
    else if (a === "--label") {
      label = argv[++i];
      if (label === undefined) fail(USAGE);
    } else if (a.startsWith("--label=")) label = a.slice("--label=".length);
    else if (a === "-h" || a === "--help") fail(USAGE, 0);
    else if (!origin) origin = a;
    else fail(USAGE);
  }
  if (!origin) fail(USAGE);
  try {
    const o = normaliseOrigin(origin);
    const u = new URL(o);
    // the create key goes in a header: only over https, or to this machine
    if (u.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) throw new Error("the origin must be https:// (plain http only for localhost)");
    return { origin: o, ...(label !== undefined ? { label } : {}), list };
  } catch (err) {
    fail(`${err instanceof Error ? err.message : "bad origin"}\n${USAGE}`);
  }
}

/** The key from piped stdin, or typed at a prompt without echo. */
async function readKey(): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    let s = "";
    for await (const chunk of input) s += chunk;
    return s.trim();
  }
  process.stderr.write("Create key (not shown): ");
  input.setRawMode(true);
  input.setEncoding("utf8");
  return new Promise((resolve) => {
    let s = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          input.setRawMode(false);
          input.off("data", onData);
          input.pause();
          process.stderr.write("\n");
          resolve(s.trim());
          return;
        }
        if (ch === "\u0003") {
          input.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1);
        else s += ch;
      }
    };
    input.on("data", onData);
    input.resume();
  });
}

async function call(url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    // the request carries the create key: never follow a redirect with it
    res = await fetch(url, { ...init, redirect: "error" });
  } catch (err) {
    fail(`could not reach ${new URL(url).origin}: ${err instanceof Error ? err.message : String(err)}`, 1);
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

function explain(status: number, body: Record<string, unknown>): never {
  if (status === 401) fail("the server refused the create key (wrong key?)", 1);
  if (status === 403) fail("this server has no CREATE_KEY set: making groups is turned off", 1);
  fail(`the server answered ${status}${typeof body.error === "string" ? `: ${body.error}` : ""}`, 1);
}

const args = parseArgs(process.argv.slice(2));
const key = await readKey();
if (key.length < 32) fail("no create key on stdin (it is at least 32 characters)");
const headers = { "x-create-key": key, "content-type": "application/json" };

if (args.list) {
  const r = await call(`${args.origin}/api/create-codes`, { method: "GET", headers });
  if (r.status !== 200) explain(r.status, r.body);
  const codes = (r.body.codes ?? []) as Array<{ label: string | null; created: string; used: string | null }>;
  if (!codes.length) process.stdout.write("no create codes yet\n");
  else process.stdout.write("made (UTC)        used (UTC)             label\n");
  for (const c of codes) {
    process.stdout.write(`${c.created.slice(0, 16).replace("T", " ")}  ${c.used ? `used ${c.used.slice(0, 16).replace("T", " ")}` : "unused".padEnd(21)}  ${c.label ?? "(no label)"}\n`);
  }
} else {
  const r = await call(`${args.origin}/api/create-codes`, { method: "POST", headers, body: JSON.stringify(args.label !== undefined ? { label: args.label } : {}) });
  if (r.status !== 201) explain(r.status, r.body);
  const link = typeof r.body.link === "string" ? r.body.link : `${args.origin}/new#code=${String(r.body.code)}`;
  process.stderr.write("Send this link to one friend. It starts one group, once. It is shown only now.\n");
  process.stdout.write(`${link}\n`);
}
