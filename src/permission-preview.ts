import { permissionReport, permissionSummary } from "./permission-contract";

async function read(file: File) {
  if (!file.size || file.size > 256 * 1024) throw new Error("Invalid file");
  return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
}

export function permissionPreview(tr: boolean) {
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
  async function update() {
    const current = ++generation;
    result.textContent = "";
    const file = manifest.files?.[0];
    const local = review.files?.[0];
    if (!file) return;
    try {
      const report = permissionReport(await read(file), local ? await read(local) : undefined);
      if (current === generation) result.textContent = permissionSummary(report, tr);
    } catch {
      if (current === generation) result.textContent = tr
        ? "Dosyalar okunamadı. Biçimi ve izin alanlarını kontrol edin."
        : "Cannot preview files. Check format and permission fields.";
    }
  }
  manifest.onchange = () => { review.value = ""; review.disabled = !manifest.files?.length; void update(); };
  review.onchange = update;
  panel.append(result);
  return panel;
}
