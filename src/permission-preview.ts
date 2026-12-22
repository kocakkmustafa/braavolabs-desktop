import type { Config } from "./config";
import { policySummary, policyTarget, readBundlePolicy, unavailablePolicy } from "./bundle-policy";
import { permissionReport, permissionSummary } from "./permission-contract";

async function read(file: File) {
  if (!file.size || file.size > 256 * 1024) throw new Error("Invalid file");
  return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
}

// EK3-02: `policy` (signed-in session) adds an explicit, person-triggered read of
// the platform's shared policy for the package's connector tools. Never automatic.
export function permissionPreview(tr: boolean, policy?: { cfg: Config; current: () => boolean }) {
  const panel = document.createElement("details");
  const heading = document.createElement("summary");
  heading.textContent = tr ? "Kurulum öncesi izinler · Yalnızca yerel önizleme" : "Pre-install permissions · Local preview only";
  const result = document.createElement("div");
  result.setAttribute("role", "status");
  result.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;max-height:18rem;overflow:auto";
  result.tabIndex = 0;
  panel.append(heading);
  const picker = (title: string) => {
    const label = document.createElement("label");
    label.style.display = "block";
    label.textContent = title;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    input.style.maxWidth = "100%";
    label.append(input);
    panel.append(label);
    return input;
  };
  const manifest = picker("manifest.json ");
  const review = picker(tr ? "İsteğe bağlı yerel karşılaştırma · review.json " : "Optional local comparison · review.json ");
  review.disabled = true;
  let generation = 0;
  let base = "";
  async function update() {
    const current = ++generation;
    result.textContent = base = "";
    const file = manifest.files?.[0];
    const local = review.files?.[0];
    if (!file) return;
    try {
      const report = permissionReport(await read(file), local ? await read(local) : undefined);
      if (current === generation) result.textContent = base = permissionSummary(report, tr);
    } catch {
      if (current === generation) result.textContent = tr
        ? "Dosyalar okunamadı. Biçimi ve izin alanlarını kontrol edin."
        : "Cannot preview files. Check format and permission fields.";
    }
  }
  manifest.onchange = () => { review.value = ""; review.disabled = !manifest.files?.length; void update(); };
  review.onchange = update;
  panel.append(result);
  if (policy) {
    let asked = 0;
    const field = (title: string) => {
      const label = document.createElement("label");
      label.style.display = "block";
      label.textContent = title;
      const input = document.createElement("input");
      input.type = "text";
      input.maxLength = 200;
      // An answer belongs to the ids it was read for: another id drops it, also while it is still on its way.
      input.oninput = () => { asked++; if (base) result.textContent = base; };
      label.append(input);
      panel.append(label);
      return input;
    };
    const company = field(tr ? "Şirket kimliği " : "Company id ");
    const agent = field(tr ? "Ajan kimliği " : "Agent id ");
    const installation = field(tr ? "Kurulum kimliği " : "Installation id ");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = tr ? "Ortak politikayı oku" : "Read shared policy";
    let busy = false;
    // The revision the person last saw for each package and target. A later read must match it or say it changed.
    const seen = new Map<string, string>();
    button.onclick = async () => {
      if (busy) return;
      const file = manifest.files?.[0];
      const target = policyTarget.safeParse({ companyId: company.value, agentId: agent.value, installationId: installation.value });
      if (!file || !target.success) {
        result.textContent = base + (base ? "\n" : "") + policySummary(unavailablePolicy(), tr);
        return;
      }
      busy = true;
      button.disabled = true;
      const current = generation;
      const mine = asked;
      const fresh = () => current === generation && mine === asked;
      let shared = unavailablePolicy();
      try {
        const text = await read(file);
        const report = permissionReport(text, review.files?.[0] ? await read(review.files[0]) : undefined);
        if (report.schemaVersion === "2" && policy.current()) {
          const key = JSON.stringify([target.data, text]);
          shared = await readBundlePolicy(policy.cfg, text, target.data,
            report.connectorRequests.map(row => ({ provider: row.provider, scopes: row.scopes })),
            { expected: seen.get(key) }).catch(() => unavailablePolicy());
          // Only what is really shown counts as seen; after a change the next read shows the new restrictions.
          if (fresh() && shared.status !== "unavailable") seen.set(key, shared.revision);
        }
      } catch { /* shared stays unavailable */ }
      // A new or changed manifest or target drops this answer.
      if (fresh()) result.textContent = base + (base ? "\n" : "") + policySummary(shared, tr);
      busy = false;
      button.disabled = false;
    };
    panel.append(button);
  }
  return panel;
}
