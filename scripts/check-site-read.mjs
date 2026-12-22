// BIL-03 b: runs the shipped READ_JS (src-tauri/src/site_read.rs) in a real headless Chrome with its own
// empty profile. Every request is answered here through CDP Fetch; nothing reaches the network. Not in CI.
// node scripts/check-site-read.mjs   (CHROME=<path> for another browser)
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
const rs = readFileSync(new URL("../src-tauri/src/site_read.rs", import.meta.url), "utf8");
const JS = rs.match(/const READ_JS: &str = r#"([\s\S]*?)"#;/)[1];
const dir = mkdtempSync(tmpdir() + "/bil03b-");
const chrome = spawn(process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", "--remote-debugging-port=0", "--no-first-run", "--host-resolver-rules=MAP * ~NOTFOUND", `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const is = (name, ok, got) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", name, ok ? "" : JSON.stringify(got)); };
try {
  for (let i = 0; i < 100 && !existsSync(dir + "/DevToolsActivePort"); i++) await sleep(200);
  const port = readFileSync(dir + "/DevToolsActivePort", "utf8").split("\n")[0];
  const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const wait = new Map(); const requested = []; let loaded = () => {};
  const send = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  const O = "https://app.example.com";
  const TT = "require-trusted-types-for 'script'; trusted-types none";
  const pages = {
    "/": [`<!doctype html><html><head><title>t</title></head><body><p>TOP-TEXT</p>
      <img name="documentElement"><form name="implementation"></form><img name="contentType">
      <iframe srcdoc="<p>CHILD-SRCDOC</p>"></iframe><iframe src="https://other.example.net/child"></iframe><iframe src="/child"></iframe><object data="/obj"></object><embed src="/emb">
      <template><p>TPL-TEXT</p><iframe srcdoc="CHILD-TPL"></iframe></template><x-a></x-a><img src="/once.png">
      <script>window.ran=0;customElements.define("x-a",class extends HTMLElement{constructor(){super();window.ran++}});
      Document.prototype.importNode=()=>{throw 1};Object.defineProperty(Element.prototype,"outerHTML",{get(){return "FAKED"}});</script></body></html>`, "text/html", ""],
    "/child": ["<!doctype html><p>CHILD-SAME</p>", "text/html", ""],
    "/tt": ["<!doctype html><p>TT-TEXT</p>", "text/html", TT],
    "/sandbox": ["<!doctype html><p>S</p>", "text/html", "sandbox allow-scripts"],
    "/x": ["<html xmlns='http://www.w3.org/1999/xhtml'><body/></html>", "application/xhtml+xml", ""],
    "/svg": ["<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml", ""],
    "/big": ["<!doctype html><p>" + "x".repeat(5000), "text/html", ""],
    "/surrogate": ["<!doctype html><p id=p>CUT</p><script>p.append('\\ud83d')</script>", "text/html", ""],
  };
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { wait.get(m.id)?.(m); return; }
    if (m.method === "Page.loadEventFired") loaded();
    if (m.method === "Fetch.requestPaused") {
      const u = new URL(m.params.request.url); requested.push(u.href);
      const [body, type, csp] = (u.origin === O && pages[u.pathname]) || ["<p>CHILD-REMOTE</p>", "text/html", ""];
      send("Fetch.fulfillRequest", { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: type }, ...(csp ? [{ name: "content-security-policy", value: csp }] : [])], body: Buffer.from(body).toString("base64") });
    }
  };
  await send("Page.enable"); await send("Runtime.enable"); await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  const go = async (u) => { const l = new Promise((r) => (loaded = r)); await send("Page.navigate", { url: u }); await Promise.race([l, sleep(8000)]); await sleep(300); };
  const tree = async () => (await send("Page.getFrameTree")).result.frameTree;
  const world = async (frameId) => (await send("Page.createIsolatedWorld", { frameId, worldName: "braavo-site-read" })).result?.executionContextId;
  const read = async (contextId, what = "dom", max = 4194304, origin = O) => { const r = await send("Runtime.evaluate", { expression: `${JS}(${JSON.stringify(origin)}, ${JSON.stringify(what)}, ${max})`, contextId, returnByValue: true }); return r.error ?? r.result.exceptionDetails ?? r.result.result.value ?? null; };
  const top = async () => { const f = (await tree()).frame; return [f, await world(f.id)]; };

  await go(O + "/");
  const t = await tree(); is("top frame has loaderId and no parentId", t.frame.loaderId && !t.frame.parentId, t.frame);
  is("child frames carry parentId", t.childFrames?.length >= 1 && t.childFrames.every((c) => c.frame.parentId), t.childFrames);
  const before = requested.length;
  const w = await world(t.frame.id); const html = await read(w);
  is("top text and template text read", typeof html === "string" && html.includes("TOP-TEXT") && html.includes("TPL-TEXT"), html);
  is("no child frame content or element", typeof html === "string" && !/CHILD-|<iframe|<object|<embed/.test(html), html);
  await sleep(300);
  is("copy loads nothing", requested.length === before, requested.slice(before));
  const ran = (await send("Runtime.evaluate", { expression: "[window.ran, document.querySelectorAll('iframe').length].join()", returnByValue: true })).result.result.value;
  is("copy runs no page code and leaves the page as it was", ran === "1,3", ran);
  is("address read", (await read(w, "url")) === O + "/", null);
  is("other origin refused", (await read(w, "dom", 4194304, "https://other.example.net")) === null, null);
  let same = 0;
  for (const c of t.childFrames) { const cw = await world(c.frame.id); if (cw) { const v = await read(cw); is("read inside a child frame refused", v === null, v); if (c.frame.url === O + "/child") same++; } }
  is("a child frame on the permitted origin was tried", same === 1, same);
  await go(O + "/");
  const again = await tree(); is("same address loaded again has a new loaderId", again.frame.loaderId !== t.frame.loaderId, again.frame);
  const stale = await read(w); is("old script world is gone", stale?.code !== undefined, stale);
  await go(O + "/tt"); is("trusted-types page read", String(await read((await top())[1])).includes("TT-TEXT"), await read((await top())[1]));
  for (const p of ["/sandbox", "/x", "/svg"]) { await go(O + p); const v = await read((await top())[1]); is(p + " refused", v === null, v); }
  await go(O + "/big"); const bw = (await top())[1]; is("over the limit refused", (await read(bw, "dom", 4096)) === null && String(await read(bw)).length > 5000, null);
  await go(O + "/surrogate"); const cut = await read((await top())[1]); is("half an emoji arrives as valid text", String(cut).includes("CUT\ufffd"), cut);
  ws.close();
} finally { chrome.kill(); await sleep(800); rmSync(dir, { recursive: true, force: true }); }
process.exit(bad ? 1 : 0);
