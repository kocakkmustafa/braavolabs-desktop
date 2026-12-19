import qrcode from "qrcode-generator";
import { getLocale, type Locale, type Translator } from "./i18n";

type Invoke = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
type View = { runId?: string; approvalId?: string; expiresAtMs?: number; qrText?: string; link?: string; deviceId?: string; keyId?: string; devices?: {deviceId: string; keyId: string}[] };

const linkLabels: Record<Locale, [string, string]> = {
  en: ["Show one-time link", "Review after entering the link"],
  tr: ["Tek kullanımlık bağlantıyı göster", "Bağlantıyı girdikten sonra incele"],
  "es-419": ["Mostrar enlace de un solo uso", "Revisar tras ingresar el enlace"],
  "pt-BR": ["Mostrar link de uso único", "Revisar após inserir o link"],
  de: ["Einmallink anzeigen", "Nach Linkeingabe prüfen"],
  fr: ["Afficher le lien à usage unique", "Vérifier après la saisie du lien"],
  ja: ["ワンタイムリンクを表示", "リンク入力後に確認"],
  ar: ["عرض رابط للاستخدام مرة واحدة", "مراجعة بعد إدخال الرابط"],
  it: ["Mostra link monouso", "Verifica dopo aver inserito il link"],
  ko: ["일회용 링크 표시", "링크 입력 후 검토"],
  id: ["Tampilkan tautan sekali pakai", "Tinjau setelah memasukkan tautan"],
  pl: ["Pokaż jednorazowy link", "Sprawdź po wpisaniu linku"],
  hi: ["एक बार इस्तेमाल होने वाला लिंक दिखाएँ", "लिंक डालने के बाद जाँचें"],
  "zh-Hans": ["显示一次性链接", "输入链接后审核"],
};

export function mountOwnerEnrollment(t: Translator, invoke: Invoke, current: () => string | null) {
  const element = document.createElement("div");
  element.className = "owner-enrollment";
  let session: { relay: string; flow: string } | undefined;
  let bound = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let monitor: ReturnType<typeof setTimeout> | undefined;
  let ceiling = 0;
  let deadline = 0;
  let busy = false;
  let requesting = false;
  let conceal: (() => void) | undefined;
  const clear = () => {
    conceal?.();
    conceal = undefined;
    for (const field of element.querySelectorAll("input")) field.value = "";
    element.querySelector("img")?.removeAttribute("src");
    element.replaceChildren();
  };
  const note = (text: string) => {
    const p = document.createElement("div");
    p.className = "set-sub";
    p.textContent = text;
    element.append(p);
  };
  const input = (label: string, secret = false) => {
    const field = document.createElement("input");
    field.type = secret ? "password" : "text";
    field.autocomplete = "off";
    field.autocapitalize = "off";
    field.spellcheck = false;
    field.dir = "ltr";
    field.maxLength = secret ? 72 : 64;
    field.placeholder = t(label);
    field.setAttribute("aria-label", t(label));
    field.className = "key-input";
    element.append(field);
    return field;
  };
  const labeledButton = (label: string, action: () => void) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "set-btn";
    btn.textContent = label;
    btn.onclick = () => { if (element.contains(btn)) action(); };
    element.append(btn);
  };
  const button = (key: string, action: () => void) => labeledButton(t(key), action);
  const cancel = () => button("panel.cancel", () => reset());
  const reset = (message?: string) => {
    if (requesting) message = getLocale() === "tr"
      ? "İstek doğrulanamadı. Yeniden göndermeden önce telefondaki talepleri kontrol edin."
      : "Request unconfirmed. Check the phone inbox before sending again.";
    requesting = false;
    const old = session;
    session = undefined;
    busy = bound = false;
    clearTimeout(monitor);
    deadline = ceiling = 0;
    clearTimeout(timer);
    clear();
    if (old) void invoke("owner_pairing", { request: { ...old, op: "cancel" } }).catch(() => {});
    if (current()) {
      if (message) note(t(message));
      button("pair.start", start);
    }
    element.hidden = !current();
  };
  // This observes native memory only. Never renew or poll the service.
  const watch = (owner: NonNullable<typeof session>) => {
    monitor = setTimeout(async () => {
      if (owner !== session || !bound) return;
      const local = await invoke("owner_pairing", { request: { ...owner, op: "local" } })
        .catch(() => null) as {active?: boolean} | null;
      if (owner !== session || !bound) return;
      if (local?.active !== true || owner.relay !== current()) reset("pair.failed");
      else watch(owner);
    }, 1000);
  };
  const submit = async (op: string, data: Record<string, unknown>, show: (v: View) => void) => {
    const owner = session;
    if (!owner || busy) return;
    if (owner.relay !== current() || (deadline && deadline <= Date.now())) return reset("pair.failed");
    clearTimeout(monitor);
    requesting = op === "requestReview";
    busy = true;
    bound = false;
    clear();
    cancel();
    try {
      const pending = invoke("owner_pairing", { request: { ...owner, op, ...data } });
      delete data.password;
      const v = await pending as View;
      if (owner !== session) return;
      if (owner.relay !== current() || (deadline && deadline <= Date.now())) return reset("pair.failed");
      if (v.expiresAtMs !== undefined) {
        ceiling ||= Date.now() + 300000;
        deadline = Math.min(ceiling, v.expiresAtMs);
        if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) return reset("pair.failed");
        clearTimeout(timer);
        timer = setTimeout(() => { if (owner === session) reset("pair.failed"); }, deadline - Date.now());
      }
      requesting = false;
      busy = false;
      clear();
      show(v);
      if (owner === session) cancel();
    } catch {
      if (owner === session) reset("pair.failed");
    }
  };
  const list = () => button("pair.list", () => void submit("list", {}, v => {
    note(t("pair.list") + " · " + v.devices!.length);
    v.devices!.forEach(({deviceId, keyId}, index) => {
      note(deviceId + " / " + keyId);
      button("pair.revoke", () => void submit("revoke", {index}, () => reset("pair.revoked")));
    });
  }));
  const review = (v: View) => {
    note(v.deviceId + " / " + v.keyId);
    note(t("pair.compare"));
    const fingerprint = input("pair.fingerprint");
    const password = input("login.password", true);
    button("inbox.approve", () => void submit("approve", { fingerprint: fingerprint.value, password: password.value }, () => {
      note(t("pair.finish"));
      button("pair.verify", () => void submit("verify", {}, () => {
        bound = true;
        watch(session!);
        const tr = getLocale() === "tr";
        note(tr ? "Bu oturum için eşleme doğrulandı." : "Pair verified for this session.");
        note(v.deviceId + " / " + v.keyId);
        const pipeline = input(tr ? "İş akışı kimliği" : "Pipeline ID");
        pipeline.maxLength = 200;
        labeledButton(tr ? "Telefonda inceleme iste" : "Request phone review", () => {
          if (!/^[A-Za-z0-9_-]{1,200}$/.test(pipeline.value)) return pipeline.focus();
          void submit("requestReview", { pipeline: pipeline.value }, receipt => {
            bound = true;
            watch(session!);
            note(tr ? "İnceleme istendi. Çalıştırma izni verilmedi." : "Review requested. No execution authorized.");
            note(receipt.runId + " / " + receipt.approvalId);
            list();
          });
        });
        list();
      }));
    }));
    button("inbox.reject", () => void submit("deny", { password: password.value }, () => reset("pair.denied")));
  };
  const ready = () => {
    button("pair.qr", () => void submit("issue", {}, v => {
      const qr = qrcode(0, "M");
      qr.addData(v.qrText!);
      qr.make();
      const img = document.createElement("img");
      img.alt = t("pair.qr");
      img.src = qr.createDataURL(5, 20);
      img.draggable = false;
      element.append(img);
      button("pair.review", () => void submit("review", {}, review));
    }));
    const [reveal, inspect] = linkLabels[getLocale()];
    labeledButton(reveal, () => {
      const owner = session;
      if (!owner || busy) return;
      const pending = submit("link", {}, v => {
        if (typeof v.link !== "string" || !/^braavolabs:\/\/pair\/v1#[a-f0-9]{64}$/.test(v.link) ||
            !Number.isSafeInteger(v.expiresAtMs) || v.expiresAtMs! > Date.now() + 120000 ||
            Object.keys(v).length !== 2 || document.hidden) return reset("pair.failed");
        const code = document.createElement("code");
        code.dir = "ltr";
        code.className = "set-sub";
        code.draggable = false;
        code.style.userSelect = "none";
        code.oncopy = event => event.preventDefault();
        code.oncontextmenu = event => event.preventDefault();
        code.textContent = v.link;
        element.append(code);
        protect(code);
        labeledButton(inspect, () => void submit("review", {}, review));
      });
      // Cover the in-flight issue request too. clear() removes this guard
      // before installing the one for the visible text.
      function protect(code?: HTMLElement) {
        const dismiss = () => { if (owner === session) reset(); };
        globalThis.addEventListener?.("blur", dismiss);
        document.addEventListener?.("visibilitychange", dismiss);
        conceal = () => {
          if (code) code.textContent = "";
          globalThis.removeEventListener?.("blur", dismiss);
          document.removeEventListener?.("visibilitychange", dismiss);
        };
      }
      if (owner === session && busy) protect();
      void pending;
    });
    list();
  };
  const start = () => {
    const relay = current();
    if (!relay) return reset();
    session = {relay, flow: crypto.randomUUID()};
    void submit("prepare", {}, () => {
      const password = input("login.password", true);
      button("pair.start", () => void submit("open", {password: password.value}, ready));
    });
  };
  reset();
  return { element, reset, hide: () => { if (!bound) reset(); } };
}
