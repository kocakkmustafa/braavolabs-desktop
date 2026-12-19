import { afterEach, expect, it, vi } from "vitest";
import { mountAuditDownload } from "../audit-download";
import { makeT } from "../i18n";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("pins the native account, rechecks on retry and drops late or contaminated files", async () => {
  vi.useFakeTimers();
  const click = vi.fn();
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const children: any[] = [];
  vi.stubGlobal("document", { createElement: () => ({
    isConnected: true, setAttribute() {}, append(...nodes: unknown[]) { children.push(...nodes); }, click,
  }) });
  const data = { protocol: "braavo.decision-download", version: 1,
    receiptRef: "a".repeat(32), decision: "REJECTED", decidedAtMs: 1800000001000 };
  const cfg = { apiUrl: "https://example.invalid/api/v1", token: "host" };
  const requests: any[] = [];
  let respond = () => ({ status: 200, body: JSON.stringify(data) });
  vi.stubGlobal("__TAURI__", { core: { invoke: async (name: string, args: any) => {
    if (name === "library_epoch") return "33";
    if (name === "api_cancel") return;
    requests.push(args.req);
    return { ...respond(), headers: {} };
  } } });
  const ui = mountAuditDownload(makeT("en"), cfg, () => true);
  const [input, button, status] = children;
  const approvalId = "p16_" + "a".repeat(36);
  const download = async (isTrusted = true) => {
    input.value = approvalId;
    await button.onclick({ isTrusted });
  };
  await download(false);
  expect(requests).toHaveLength(0);
  await download();
  expect(requests[0]).toMatchObject({ path: "/dashboard/audit/download", method: "POST",
    auth: true, libraryEpoch: "33", body: { approvalId } });
  expect(JSON.parse(await (create.mock.calls[0][0] as Blob).text())).toEqual(data);
  await vi.advanceTimersByTimeAsync(1000);
  expect(revoke).toHaveBeenCalledWith("blob:test");
  respond = () => ({ status: 404, body: '{"error":"secret"}' });
  await download();
  expect(status.textContent).toBe("Receipt unavailable");
  respond = () => ({ status: 200, body: JSON.stringify({ ...data, token: "secret" }) });
  await download();
  respond = () => { ui.abort(); return { status: 200, body: JSON.stringify(data) }; };
  await download();
  respond = () => { cfg.token = "other"; return { status: 200, body: JSON.stringify(data) }; };
  await download();
  expect(requests).toHaveLength(5);
  expect(create).toHaveBeenCalledTimes(1);
  expect(click).toHaveBeenCalledTimes(1);
});
