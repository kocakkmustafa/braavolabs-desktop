import { computerLocation } from "./computerLocation";
// The schedule endpoint describes dispatch capability, never an observed run.
export function serverSchedule(row: unknown): boolean {
  if (!row || typeof row !== "object") return false;
  const r = row as Record<string, unknown>;
  const info = r.scheduleExecution;
  if (r.enabled !== true || typeof r.nextRunAt !== "string" ||
      !Number.isFinite(Date.parse(r.nextRunAt)) || !info || typeof info !== "object") return false;
  const policy = info as Record<string, unknown>;
  return policy.dispatchHost === "server" &&
    policy.serverOnlyRunsWithoutClients === true &&
    policy.computerStepsRequireConnection === true &&
    policy.assignedComputer === null;
}

const copy: Record<string, string> = {
  en: "The server starts the job. Server-only steps can run with apps closed. Computer steps need a connected computer. Assignment unknown.",
  tr: "İşi sunucu başlatır. Sunucu adımları uygulamalar kapalıyken çalışabilir. Bilgisayar gerektiren adımlar için bağlantı gerekir. Hangi bilgisayarın atandığı bilinmiyor.",
  "es-419": "El servidor inicia la tarea y puede ejecutar sus pasos con las apps cerradas. Los pasos locales requieren una computadora conectada. Asignación desconocida.",
  "pt-BR": "O servidor inicia a tarefa e pode executar suas etapas com os apps fechados. Etapas locais exigem um computador conectado. Atribuição desconhecida.",
  de: "Der Server startet den Auftrag. Serverschritte können bei geschlossenen Apps laufen. Lokale Schritte brauchen einen verbundenen Computer. Zuordnung unbekannt.",
  fr: "Le serveur lance la tâche. Les étapes serveur peuvent fonctionner avec les applis fermées. Les étapes locales exigent un ordinateur connecté. Affectation inconnue.",
  ja: "サーバーがジョブを開始します。アプリを閉じてもサーバー処理は可能です。ローカル処理には接続中のパソコンが必要です。割り当ては不明です。",
  ar: "يبدأ الخادم المهمة ويمكنه تنفيذ خطواته عند إغلاق التطبيقات. تحتاج الخطوات المحلية إلى حاسوب متصل. الحاسوب المعيّن غير معروف.",
  it: "Il server avvia il lavoro e può eseguire i suoi passaggi con le app chiuse. I passaggi locali richiedono un computer connesso. Assegnazione sconosciuta.",
  ko: "서버가 작업을 시작합니다. 앱을 닫아도 서버 단계는 실행될 수 있습니다. 로컬 단계에는 연결된 컴퓨터가 필요합니다. 할당된 컴퓨터는 알 수 없습니다.",
  id: "Server memulai tugas. Langkah server bisa berjalan saat aplikasi ditutup. Langkah lokal memerlukan komputer terhubung. Penugasan belum diketahui.",
  pl: "Serwer rozpoczyna zadanie. Kroki serwera mogą działać po zamknięciu aplikacji. Kroki lokalne wymagają połączonego komputera. Przydział nieznany.",
  hi: "सर्वर काम शुरू करता है। ऐप बंद होने पर भी सर्वर के चरण चल सकते हैं। स्थानीय चरणों के लिए जुड़ा कंप्यूटर चाहिए। कौन सा कंप्यूटर सौंपा गया है, यह अज्ञात है।",
  "zh-Hans": "服务器启动任务。关闭应用后，服务器步骤仍可运行。本地步骤需要已连接的电脑。分配的电脑未知。",
};

export function scheduleDisclosure(locale: string): string {
  const next = locale === "tr" ? "Sonraki zamanlama · " : "Next scheduled start · ";
  return (SCHEDULE_LOCATION ? next : "") + (copy[locale] ?? copy.en);
}

// Separate opt-in until the trusted executor is deployed.
export const SCHEDULE_LOCATION = false;
type Job = { id: string; companyId: string | null };
type Observation = { host: "computer" | "server"; runId: string; suffix?: string; until: number };
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function matches(row: unknown, job: Job): row is Record<string, unknown> {
  return object(row) && row.status === "RUNNING" && row.trigger === "scheduled" &&
    row.pipelineId === job.id && object(row.pipeline) && row.pipeline.id === job.id &&
    object(row.pipeline.company) && row.pipeline.company.id === job.companyId;
}

// The inbox is discovery only. Never project a previous run onto a future tick.
export async function inspectSchedule(job: Job, read: (path: string) => Promise<unknown>,
  current: () => boolean, now = Date.now): Promise<Observation | null> {
  if (!job.id || !job.companyId || !current()) return null;
  try {
    const page = await read("/runs?bucket=working&limit=100&companyId=" + encodeURIComponent(job.companyId));
    if (!current() || !object(page) || !Array.isArray(page.runs) || page.nextCursor !== null) return null;
    const rows = page.runs.filter(row => matches(row, job));
    const id = rows[0]?.id;
    if (rows.length !== 1 || typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return null;
    const start = now();
    const run = await read("/runs/" + id);
    if (!current() || !matches(run, job) || run.id !== id || !Array.isArray(run.steps) ||
        !run.steps.some(step => object(step) && step.status === "RUNNING")) return null;
    const elapsed = now() - start;
    if (!Number.isFinite(elapsed) || elapsed < 0) return null;
    if (run.executionHost === "server" && run.executionAssignment == null && elapsed < 15000)
      return { host: "server", runId: id, until: start + 15000 };
    if (run.steps.some(step => !object(step) || typeof step.id !== "string")) return null;
    const location = computerLocation(run);
    return location && elapsed < location.ttlMs
      ? { host: "computer", runId: id, suffix: location.computer, until: start + location.ttlMs }
      : null;
  } catch { return null; }
}

export function locationLabel(locale: string, result: Observation | null, offline: boolean) {
  const tr = locale === "tr";
  if (offline) return tr ? "Bu cihaz çevrimdışı · Çalışma yeri bilinmiyor" : "This device is offline · Run location unknown";
  if (!result || result.until <= Date.now()) return tr ? "Çalışma yeri bilinmiyor" : "Run location unknown";
  const host = result.host === "server" ? (tr ? "Sunucu" : "Server")
    : (tr ? "Bilgisayar " : "Computer ") + result.suffix;
  return (tr ? "Son kontrolde " : "Last checked ") + "…" + result.runId.slice(-6) + " · " + host;
}
