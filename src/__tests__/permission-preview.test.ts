import { expect, it, vi } from "vitest";
import { permissionPreview } from "../permission-preview";

class ElementStub {
  children: ElementStub[] = [];
  files: unknown[] = [];
  disabled = false;
  textContent = "";
  style = {};
  append(child: ElementStub) { this.children.push(child); }
  setAttribute() {}
  onchange = () => {};
}

it("renders a local manifest, clears failures and ignores late reads", async () => {
  vi.stubGlobal("document", { createElement: () => new ElementStub() });
  try {
    const panel = permissionPreview(false) as unknown as ElementStub;
    const input = panel.children[1].children[0];
    const review = panel.children[2].children[0];
    const output = panel.children[3];
    expect(review.disabled).toBe(true);
    const file = (permissions: string[]) => new Blob([JSON.stringify({
      schemaVersion: "2", name: "Hidden", version: "1.0.0", description: null, syntheticDataRef: null,
      skillRequests: [{ name: "demo", version: "1.0.0", permissions }],
      pluginRequests: [], connectorRequests: [], agents: [], pipelines: [],
    })]);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    input.files = [{ size: 1, arrayBuffer: async () => { await wait; return file(["old"]).arrayBuffer(); } }];
    input.onchange();
    input.files = [file(["mail:read"])];
    input.onchange();
    await vi.waitFor(() => expect(output.textContent).toContain("mail:read"));
    expect(review.disabled).toBe(false);
    review.files = [new Blob(['{"mode":"allow"}'])];
    review.onchange();
    expect(output.textContent).toBe("");
    await vi.waitFor(() => expect(output.textContent).toContain("Cannot preview"));
    release();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(output.textContent).toContain("Cannot preview");
  } finally {
    vi.unstubAllGlobals();
  }
});

// EK3-02: the shared-policy read is shown only to a signed-in session and only on a click.
it("reads the shared policy only on request and keeps it a restriction", async () => {
  class Field extends ElementStub { value = ""; onclick: () => Promise<void> = async () => {}; }
  vi.stubGlobal("document", { createElement: () => new Field() });
  const send = vi.fn(async (_url: string, init: any) => new Response(JSON.stringify(
    { toolName: JSON.parse(init.body).toolName, effective: "deny", previewOnly: true }),
  { headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" } }));
  vi.stubGlobal("fetch", send);
  try {
    const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "synthetic" } as any;
    const without = permissionPreview(false) as unknown as ElementStub;
    expect(without.children).toHaveLength(4);
    const panel = permissionPreview(false, { cfg, current: () => true }) as unknown as ElementStub;
    const [, picker, , output, company, agent, installation, button] = panel.children as any[];
    picker.children[0].files = [new Blob([JSON.stringify({
      schemaVersion: "2", name: "Hidden", version: "1.0.0", description: null, syntheticDataRef: null,
      skillRequests: [], pluginRequests: [], connectorRequests: [{ provider: "demo", scopes: ["read"] }], agents: [], pipelines: [],
    })])];
    picker.children[0].onchange();
    await vi.waitFor(() => expect(output.textContent).toContain("demo"));
    expect(send).not.toHaveBeenCalled();
    await button.onclick();
    expect(send).not.toHaveBeenCalled(); // ids missing
    company.children[0].value = "c_demo"; agent.children[0].value = "a_demo"; installation.children[0].value = "i_demo";
    await button.onclick();
    expect(output.textContent).toContain("demo · read · Blocked");
    expect(output.textContent).toContain("Grants nothing");
  } finally {
    vi.unstubAllGlobals();
  }
});
