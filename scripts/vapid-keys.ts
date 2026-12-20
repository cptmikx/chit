// The key pair for phone notifications (Web Push, VAPID: RFC 8292). The server signs every push with the private key
// (VAPID_PRIVATE_KEY); browsers get the public key from GET /api/config. Without the variable notifications are off.
//
//   node scripts/vapid-keys.ts new | fly secrets import -a <name> --stage      mint one, straight into Fly's secrets
//   node scripts/vapid-keys.ts new >> .env                                     or into your .env (chmod 600 .env)
//   printf %s "$VAPID_PRIVATE_KEY" | node scripts/vapid-keys.ts public         the public key for a private key
//
// `new` writes the line VAPID_PRIVATE_KEY=<key> to stdout only when stdout is a pipe or a file, never to a terminal;
// the public key goes to stderr. `public` reads the private key from stdin only (typed at a prompt, it is not echoed),
// never from an argument. Changing the key later makes every phone turn notifications on again.
import { newVapidPair, vapidKeys } from "../src/server/webpush.ts";

const USAGE = "usage: node scripts/vapid-keys.ts new | fly secrets import -a <name> --stage\n       node scripts/vapid-keys.ts new >> .env\n       printf %s \"$VAPID_PRIVATE_KEY\" | node scripts/vapid-keys.ts public";

function fail(text: string, code = 2): never {
  process.stderr.write(`${text}\n`);
  process.exit(code);
}

/** The key from piped stdin, or typed at a prompt without echo. Takes "VAPID_PRIVATE_KEY=<key>" too. */
async function readKey(): Promise<string> {
  const input = process.stdin;
  let s = "";
  if (!input.isTTY) {
    for await (const chunk of input) s += chunk;
  } else {
    process.stderr.write("VAPID private key (not shown): ");
    input.setRawMode(true);
    input.setEncoding("utf8");
    s = await new Promise<string>((resolve) => {
      let typed = "";
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (ch === "\r" || ch === "\n" || ch === "\u0004") {
            input.setRawMode(false);
            input.off("data", onData);
            input.pause();
            process.stderr.write("\n");
            resolve(typed);
            return;
          }
          if (ch === "\u0003") {
            input.setRawMode(false);
            process.stderr.write("\n");
            process.exit(130);
          }
          if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
          else typed += ch;
        }
      };
      input.on("data", onData);
      input.resume();
    });
  }
  return s.trim().replace(/^VAPID_PRIVATE_KEY=/, "").trim();
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (rest.length || !cmd || cmd === "-h" || cmd === "--help") fail(USAGE, cmd === "-h" || cmd === "--help" ? 0 : 2);
  if (cmd === "new") {
    if (process.stdout.isTTY) fail(`The private key is printed only into a pipe or a file, not onto the screen.\n${USAGE}`);
    const pair = newVapidPair();
    process.stdout.write(`VAPID_PRIVATE_KEY=${pair.privateKey}\n`);
    process.stderr.write(`Public key (browsers get it from /api/config): ${pair.publicKey}\n`);
    return;
  }
  if (cmd === "public") {
    const key = await readKey();
    if (!key) fail("No key on stdin.");
    try {
      process.stdout.write(`${vapidKeys(key).publicKey}\n`);
    } catch (err) {
      fail(err instanceof Error ? err.message : "That is not a VAPID private key.");
    }
    return;
  }
  fail(USAGE);
}

void main();
