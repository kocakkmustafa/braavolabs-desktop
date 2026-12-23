#!/usr/bin/env node
// BIL-11: a small example of a program that asks this Mac for computer control over the local
// connection (docs/external-computer-control.md). Copy `ask` into an SDK tool or an MCP server.
//
// Set BRAAVO_COMPUTER_SOCKET and BRAAVO_COMPUTER_KEY, both from the computer pane, then:
//   node scripts/external-computer-client.mjs session
//   node scripts/external-computer-client.mjs screenshot com.apple.Notes shot.png
//   node scripts/external-computer-client.mjs click com.apple.Notes 120 80 REVISION
//   node scripts/external-computer-client.mjs type com.apple.Notes "Hello" REVISION
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { pathToFileURL } from "node:url";

/** One request, one answer. The connection stays open until then: closing it takes the request back. */
export function ask({ socket, key, sessionId, app, action, signal, now = Date.now, requestId = randomUUID() }) {
  return new Promise((resolve, reject) => {
    const connection = connect(socket);
    let answer = "";
    connection.setEncoding("utf8");
    connection.on("connect", () => connection.write(`${JSON.stringify({
      version: "external-computer.v1", token: key, requestId, issuedAtMs: now(),
      ...(sessionId ? { sessionId } : {}), ...(app ? { app: { bundleId: app } } : {}), action,
    })}\n`));
    connection.on("data", part => { answer += part; });
    connection.on("end", () => { try { resolve(JSON.parse(answer)); } catch { reject(new Error("no answer")); } });
    connection.on("error", reject);
    signal?.addEventListener("abort", () => connection.destroy(new Error("taken back")), { once: true });
  });
}

async function main([op, app, ...rest]) {
  const access = { socket: process.env.BRAAVO_COMPUTER_SOCKET, key: process.env.BRAAVO_COMPUTER_KEY };
  if (!access.socket || !access.key || !op) throw new Error("set BRAAVO_COMPUTER_SOCKET and BRAAVO_COMPUTER_KEY, then name an action");
  const session = await ask({ ...access, action: { op: "session" } });
  if (op === "session" || !session.ok) return session;
  const [x, y, revision] = rest.map(Number);
  const action = {
    screenshot: () => ({ op }),
    click: () => ({ op, x, y, revision }),
    type: () => ({ op, text: rest[0], revision: Number(rest[1]) }),
    key: () => ({ op, keys: rest[0], revision: Number(rest[1]) }),
  }[op]?.();
  if (!action) throw new Error(`this example does not know ${op}`);
  const out = await ask({ ...access, sessionId: session.session.id, app, action });
  if (out.ok && out.result?.png) {
    await writeFile(rest[0] ?? "screenshot.png", Buffer.from(out.result.png, "base64"));
    out.result.png = "(saved)";
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    out => { console.log(JSON.stringify(out, null, 2)); process.exitCode = out.ok ? 0 : 1; },
    e => { console.error(String(e.message ?? e)); process.exitCode = 1; },
  );
}
