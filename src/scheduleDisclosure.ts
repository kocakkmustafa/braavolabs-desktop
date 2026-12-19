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
  return copy[locale] ?? copy.en;
}
