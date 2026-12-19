import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it, vi, afterEach } from "vitest";
import { ChatEditor, chatLabels, runChat } from "../run-chat";
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("uses authenticated run chat HTTP, preserves a stale draft and only replaces on explicit reconciliation", async () => {
  const row = { id: "mine", role: "USER", mine: true, revision: 1, content: "before" };
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push([req.method, req.url, req.headers.authorization, raw && JSON.parse(raw)]);
    res.setHeader("Content-Type", "application/json");
    if (req.method === "PATCH") {
      if (JSON.parse(raw).revision === 1) {
        row.revision = 2;
        row.content = "concurrent";
        res.statusCode = 409;
        res.end(JSON.stringify({ error: "private failure" }));
      } else res.end(JSON.stringify({ messageId: "mine", revision: 3 }));
    } else res.end(JSON.stringify({ messages: [row, { ...row, mine: false }, { ...row, role: "SYSTEM" }, { ...row, revision: 0 }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const apiUrl = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/v1";
    const { desktopRunChat } = await import("../run-chat-ui");
    const chat = desktopRunChat("job", { apiUrl, token: "test" }, new AbortController());
    const editor = new ChatEditor(chat, chatLabels("en"));
    await editor.act("page");
    expect(editor.rows).toEqual([row]);
    editor.select(editor.rows[0]);
    editor.draft = "password=" + "x".repeat(12);
    await editor.act("save");
    expect(calls).toHaveLength(1);
    editor.draft = "draft";
    await Promise.all([editor.act("save"), editor.act("save")]);
    expect(editor.draft).toBe("draft");
    expect(editor.conflict?.content).toBe("concurrent");
    await editor.act("save");
    expect(calls).toHaveLength(3);
    await editor.act("replace", editor.conflict);
    const path = "/api/v1/runs/job/chat";
    expect(calls).toEqual([
      ["GET", path, "Bearer test", ""],
      ["PATCH", path + "/mine", "Bearer test", { revision: 1, content: "draft" }],
      ["GET", path, "Bearer test", ""],
      ["PATCH", path + "/mine", "Bearer test", { revision: 2, content: "draft" }]
    ]);
    expect(editor.rows[0].revision).toBe(3);
    expect(editor.draft).toBe("");
  } finally { server.close(); server.closeAllConnections(); }
});

it("blocks blind retries when refresh fails and follows cursors to recover", async () => {
  const row = { id: "mine", role: "USER", mine: true, revision: 1, content: "before" };
  const request = vi.fn().mockResolvedValueOnce({ messages: [row] }).mockRejectedValueOnce({ status: 409 })
    .mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({ messages: [], nextCursor: "older" })
    .mockResolvedValueOnce({ messages: [{ ...row, revision: 4 }] });
  const editor = new ChatEditor(runChat("job", request), chatLabels("en"));
  await editor.act("page");
  editor.select(editor.rows[0]);
  editor.draft = "keep";
  await editor.act("save");
  expect(editor.status).not.toContain("private");
  await editor.act("replace", editor.conflict);
  expect(request).toHaveBeenCalledTimes(3);
  await editor.act("reload");
  expect(editor.conflict?.revision).toBe(4);
  expect(editor.draft).toBe("keep");
});

it("binds replacement to the latest revision actually shown", async () => {
  const row = { id: "mine", role: "USER", mine: true, revision: 1, content: "before" };
  const request = vi.fn().mockResolvedValueOnce({ messages: [row] });
  for (const revision of [2, 3]) {
    request.mockRejectedValueOnce({ status: 409 }).mockResolvedValueOnce({ messages: [{ ...row, revision }] });
  }
  const editor = new ChatEditor(runChat("job", request), chatLabels("en"));
  await editor.act("page");
  editor.select(editor.rows[0]);
  editor.draft = "keep";
  await editor.act("save");
  const seen = editor.conflict;
  await editor.act("replace", seen);
  await editor.act("replace", seen);
  expect(request).toHaveBeenCalledTimes(5);
  expect(editor.conflict?.revision).toBe(3);
  expect(editor.draft).toBe("keep");
  editor.select();
  expect(editor.rows[0].revision).toBe(3);
});
