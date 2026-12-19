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
