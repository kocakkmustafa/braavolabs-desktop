import { z } from "zod";

type Request = (path: string, body?: object) => Promise<unknown>;
const key = z.string().regex(/^[a-f0-9]{64}$/);
const installation = z.object({
  id: z.string().uuid(), teamId: z.string().regex(/^T[A-Z0-9]+$/), teamName: z.string(),
  scopes: z.array(z.string()), revoking: z.boolean(),
});

export async function connectSlack(request: Request, current: () => boolean,
  launch: (ticket: string) => Promise<void>, wait = () => new Promise(resolve => setTimeout(resolve, 2000))) {
  if (!current()) return;
  const { ticket, handle } = z.object({ ticket: key, handle: key }).parse(await request("/slack/start", {}));
  if (!current()) return;
  await launch(ticket);
  const deadline = Date.now() + 300000;
  while (current() && Date.now() < deadline) {
    await wait();
    if (!current() || Date.now() >= deadline) return;
    const { status } = z.object({ status: z.enum(["waiting", "denied", "connected"]) })
      .parse(await request("/slack/finish", { handle }));
    if (status !== "waiting") return status;
  }
}

export async function renderSlack(root: HTMLElement, request: Request, current: () => boolean, tr: boolean) {
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const action = document.createElement("button");
  action.type = "button";
  const failure = tr ? "Slack durumu doğrulanamadı. Hesapları yeniden açın." : "Slack status unknown. Reopen accounts.";
  async function refresh(note = "") {
    const row = z.object({ installation: installation.nullable() }).parse(await request("/slack")).installation;
    if (!current()) return;
    status.textContent = row ? [row.teamName, row.teamId, row.scopes.join(", ")].join(" · ") : note;
    action.textContent = !row ? (tr ? "Slack’e bağlan" : "Connect to Slack")
      : row.revoking ? (tr ? "Bağlantıyı kesmeyi yeniden dene" : "Retry Slack disconnect")
      : (tr ? "Slack bağlantısını kes" : "Disconnect Slack");
    action.disabled = false;
    action.onclick = async () => {
      if (!current() || action.disabled) return;
      action.disabled = true;
      try {
        if (row) {
          await request("/slack/disconnect", { id: row.id });
          if (current()) await refresh();
        } else {
          status.textContent = tr ? "Tarayıcıda çalışma alanını seçin." : "Select your workspace in the browser.";
          const result = await connectSlack(request, current, ticket =>
            (globalThis as any).__TAURI__.core.invoke("open_slack_consent", { ticket }));
          if (current()) await refresh(result === "denied" ? (tr ? "İzin verilmedi." : "Consent denied.") : failure);
        }
      } catch {
        if (current()) {
          status.textContent = failure;
          try { await refresh(failure); } catch { /* Require a fresh read before acting again. */ }
        }
      }
    };
    root.replaceChildren(status, action);
  }
  // Older and disabled servers do not advertise this optional control.
  try { await refresh(); } catch { /* No verified capability. */ }
}
