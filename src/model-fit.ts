import { boundedJson, withinRequestBudget } from "./request-budget";

type Fit = "estimated" | "insufficient" | "unknown" | "no-completion";
type Tools = "declared" | "not-declared" | "unknown";
export type ModelCheck = { model: string; fit: Fit; tools: Tools; requiredBytes?: number };

export function estimate(model: string, size: unknown, free: unknown, caps?: Set<string>): ModelCheck {
  const tools = !caps ? "unknown" : caps.has("tools") ? "declared" : "not-declared";
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 ||
      typeof free !== "number" || !Number.isSafeInteger(free) || free < 0) {
    return { model, fit: "unknown", tools };
  }
  const requiredBytes = size + Math.max(2 ** 30, Math.ceil(size / 2));
  const fit = requiredBytes > free ? "insufficient" : !caps ? "unknown" :
    caps.has("completion") ? "estimated" : "no-completion";
  return { model, requiredBytes, fit, tools };
}

type Request = (url: string, init: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

// Same advisory rules as CLI model-fit. One shared deadline, no prompt or execution.
export async function checkModels(host: string, sizes: Map<string, unknown>, memory: () => Promise<unknown>,
  signal: AbortSignal, current: () => boolean, request: Request = fetch) {
  const caps = new Map<string, Set<string>>();
  let free: number | undefined;
  if ((host === "http://localhost:11434" || host === "http://127.0.0.1:11434") && current()) {
    await withinRequestBudget(async budget => {
      try {
        const value = await memory();
        if (!budget.aborted && current() && typeof value === "number" && Number.isSafeInteger(value) && value >= 0) free = value;
      } catch { /* tool metadata can still be checked */ }
      // Prioritize text candidates so a large, slow model cannot consume
      // their shared deadline. Preserve inventory order in the returned rows.
      const priority = (name: string) => {
        const row = estimate(name, sizes.get(name), free);
        return row.requiredBytes && row.fit !== "insufficient" ? 0 : 1;
      };
      for (const model of [...sizes.keys()].sort((a, b) => priority(a) - priority(b))) {
        if (budget.aborted || !current()) break;
        try {
          const response = await request(host + "/api/show", {
            method: "POST", credentials: "omit", redirect: "error", signal: budget,
            headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }),
          });
          if (!response.ok || budget.aborted || !current()) continue;
          const body = await boundedJson(response, budget);
          const list = body?.capabilities;
          if (body?.error == null && !body?.remote_host && !body?.remote_model && Array.isArray(list) &&
              list.length && list.every(c => typeof c === "string" && c.trim())) caps.set(model, new Set(list));
        } catch { /* missing evidence stays unknown */ }
      }
    }, { signal, timeoutMs: 2500 }).catch(() => {});
  }
  signal.throwIfAborted();
  const rows = Array.from(sizes, ([model, size]) => estimate(model, size, free, caps.get(model)));
  const recommended = rows.filter(r => r.fit === "estimated")
    .sort((a, b) => a.requiredBytes! - b.requiredBytes! || a.model.localeCompare(b.model))[0]?.model;
  return { rows, recommended, freeBytes: free, verified: false as const };
}
