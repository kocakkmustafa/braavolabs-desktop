//! Presentation only. Locale selection never changes approval authority.
pub const LOCALES: [&str; 14] = ["en", "tr", "es-419", "pt-BR", "de", "fr", "ja", "ar", "it", "ko", "id", "pl", "hi", "zh-Hans"];
fn index(locale: &str) -> usize { LOCALES.iter().position(|v| *v == locale).unwrap_or(0) }
pub fn message<'a>(locale: &str, key: &'a str) -> &'a str {
    let translations: Option<[&str; 14]> = match key {
        "service_start" => Some(["Start service — Run the local Braavo CLI after the app closes. Scheduled tasks can use your keys and incur costs. No automatic restart at login.", "Hizmeti başlat — Yerel Braavo CLI uygulama kapandıktan sonra da çalışır. Zamanlanmış görevler anahtarlarınızı kullanabilir ve ücret doğurabilir. Oturum açınca otomatik başlamaz.", "Iniciar servicio — Braavo CLI local sigue activo al cerrar la aplicación. Las tareas programadas pueden usar tus claves y generar cargos. No se inicia al iniciar sesión.", "Iniciar serviço — O Braavo CLI local continua após fechar o app. Tarefas agendadas podem usar suas chaves e gerar custos. Não inicia ao entrar.", "Dienst starten — Die lokale Braavo CLI läuft nach dem Schließen weiter. Geplante Aufgaben können Ihre Schlüssel verwenden und Kosten verursachen. Kein Autostart bei Anmeldung.", "Démarrer le service — Braavo CLI reste actif après fermeture. Les tâches planifiées peuvent utiliser vos clés et entraîner des frais. Aucun démarrage à la connexion.", "サービスを開始 — アプリ終了後もローカルの Braavo CLI が動作します。予約タスクがキーを使い、費用が発生する場合があります。ログイン時には自動起動しません。", "بدء الخدمة — يستمر Braavo CLI المحلي بعد إغلاق التطبيق. قد تستخدم المهام المجدولة مفاتيحك وتترتب عليها تكاليف. لا يبدأ تلقائيًا عند تسجيل الدخول.", "Avvia servizio — Braavo CLI resta attivo dopo la chiusura. Le attività pianificate possono usare le chiavi e generare costi. Nessun avvio automatico all’accesso.", "서비스 시작 — 앱 종료 후에도 로컬 Braavo CLI가 실행됩니다. 예약 작업이 키를 사용해 비용이 발생할 수 있습니다. 로그인 시 자동으로 시작되지 않습니다.", "Mulai layanan — Braavo CLI lokal tetap aktif saat aplikasi ditutup. Tugas terjadwal dapat menggunakan kunci Anda dan menimbulkan biaya. Tidak otomatis aktif saat masuk.", "Uruchom usługę — Lokalny Braavo CLI działa po zamknięciu aplikacji. Zaplanowane zadania mogą używać kluczy i generować koszty. Bez autostartu przy logowaniu.", "सेवा शुरू करें — ऐप बंद होने पर स्थानीय Braavo CLI चलता रहेगा। निर्धारित काम आपकी कुंजियाँ इस्तेमाल कर सकते हैं और शुल्क लग सकता है। लॉगिन पर स्वतः शुरू नहीं होगा।", "启动服务 — 关闭应用后本地 Braavo CLI 仍会运行。计划任务可能使用你的密钥并产生费用。登录时不会自动启动。"]),
        "service_stop" => Some(["Stop the background service? Active work may be interrupted.", "Arka plan hizmeti durdurulsun mu? Devam eden işler kesilebilir.", "¿Detener el servicio? Se puede interrumpir el trabajo activo.", "Parar o serviço? Trabalhos ativos podem ser interrompidos.", "Dienst stoppen? Laufende Arbeiten können unterbrochen werden.", "Arrêter le service ? Les tâches en cours peuvent être interrompues.", "サービスを停止しますか？作業が中断される場合があります。", "إيقاف الخدمة؟ قد ينقطع العمل الجاري.", "Arrestare il servizio? Il lavoro in corso potrebbe interrompersi.", "서비스를 중지할까요? 작업이 중단될 수 있습니다.", "Hentikan layanan? Pekerjaan aktif bisa terputus.", "Zatrzymać usługę? Bieżąca praca może zostać przerwana.", "सेवा रोकें? जारी काम बाधित हो सकता है।", "停止服务？正在进行的工作可能中断。"]),
        "menu_restore" => Some(["Show Braavolabs", "Braavolabs’ı göster", "Mostrar Braavolabs", "Mostrar Braavolabs", "Braavolabs anzeigen", "Afficher Braavolabs", "Braavolabs を表示", "إظهار Braavolabs", "Mostra Braavolabs", "Braavolabs 표시", "Tampilkan Braavolabs", "Pokaż Braavolabs", "Braavolabs दिखाएँ", "显示 Braavolabs"]),
        "menu_background" => Some(["Minimize and keep running", "Küçült ve çalışmaya devam et", "Minimizar y seguir ejecutando", "Minimizar e continuar em execução", "Minimieren und weiterlaufen lassen", "Réduire et laisser ouvert", "最小化して実行を続ける", "تصغير ومتابعة التشغيل", "Riduci a icona e continua", "최소화하고 계속 실행", "Minimalkan dan tetap berjalan", "Minimalizuj i pozostaw uruchomione", "छोटा करके चालू रखें", "最小化并保持运行"]),
        "menu_close" => Some(["Close window", "Pencereyi kapat", "Cerrar ventana", "Fechar janela", "Fenster schließen", "Fermer la fenêtre", "ウィンドウを閉じる", "إغلاق النافذة", "Chiudi finestra", "창 닫기", "Tutup jendela", "Zamknij okno", "विंडो बंद करें", "关闭窗口"]),
        "resume_control" => Some(["Return control to the agent", "Kontrolü ajana geri ver", "Devolver el control al agente", "Devolver o controle ao agente", "Kontrolle an den Agenten zurückgeben", "Rendre le contrôle à l’agent", "操作をエージェントに戻す", "إعادة التحكم إلى الوكيل", "Restituisci il controllo all’agente", "에이전트에 제어권 반환", "Kembalikan kendali ke agen", "Oddaj kontrolę agentowi", "एजेंट को नियंत्रण वापस दें", "将控制权交还给智能体"]),
        "title" => Some(["Braavolabs — approval required", "Braavolabs — onay gerekli", "Braavolabs — se requiere aprobación", "Braavolabs — aprovação necessária", "Braavolabs — Zustimmung erforderlich", "Braavolabs — approbation requise", "Braavolabs — 承認が必要です", "Braavolabs — الموافقة مطلوبة", "Braavolabs — approvazione necessaria", "Braavolabs — 승인 필요", "Braavolabs — persetujuan diperlukan", "Braavolabs — wymagana zgoda", "Braavolabs — अनुमोदन आवश्यक", "Braavolabs — 需要审批"]),
        "intro" => Some(["Braavolabs is asking to run this action:", "Braavolabs bu eylemi çalıştırmak için onay istiyor:", "Braavolabs solicita ejecutar esta acción:", "O Braavolabs solicita executar esta ação:", "Braavolabs bittet um Erlaubnis für diese Aktion:", "Braavolabs demande à exécuter cette action :", "Braavolabs が次の操作の実行を求めています：", "يطلب Braavolabs تنفيذ هذا الإجراء:", "Braavolabs chiede di eseguire questa azione:", "Braavolabs가 이 작업의 실행 승인을 요청합니다:", "Braavolabs meminta izin untuk menjalankan tindakan ini:", "Braavolabs prosi o zgodę na wykonanie działania:", "Braavolabs यह कार्रवाई चलाने की अनुमति माँग रहा है:", "Braavolabs 请求执行以下操作："]),
        "question" => Some(["Allow it to proceed?", "Devam etmesine izin verilsin mi?", "¿Permitir que continúe?", "Permitir que prossiga?", "Fortfahren erlauben?", "Autoriser la poursuite ?", "続行を許可しますか？", "هل تسمح بالمتابعة؟", "Consentire di procedere?", "계속 진행하도록 허용할까요?", "Izinkan untuk melanjutkan?", "Zezwolić na kontynuowanie?", "क्या आगे बढ़ने की अनुमति दें?", "是否允许继续？"]),
        "Allow" => Some(["Allow", "İzin ver", "Permitir", "Permitir", "Erlauben", "Autoriser", "許可", "السماح", "Consenti", "허용", "Izinkan", "Zezwól", "अनुमति दें", "允许"]),
        "Deny" => Some(["Deny", "Reddet", "Denegar", "Negar", "Ablehnen", "Refuser", "拒否", "رفض", "Nega", "거부", "Tolak", "Odmów", "अस्वीकार करें", "拒绝"]),
        "Action" => Some(["Action", "Eylem", "Acción", "Ação", "Aktion", "Action", "操作", "الإجراء", "Azione", "작업", "Tindakan", "Działanie", "कार्रवाई", "操作"]),
        "Server" => Some(["Server", "Sunucu", "Servidor", "Servidor", "Server", "Serveur", "サーバー", "الخادم", "Server", "서버", "Server", "Serwer", "सर्वर", "服务器"]),
        "Executable" => Some(["Executable", "Çalıştırılabilir dosya", "Ejecutable", "Executável", "Programmdatei", "Exécutable", "実行ファイル", "الملف التنفيذي", "Eseguibile", "실행 파일", "Executable", "Plik wykonywalny", "निष्पादन योग्य फ़ाइल", "可执行文件"]),
        "Launch argv" | "argv" => Some(["Launch argv", "Başlatma argümanları", "Argumentos de inicio", "Argumentos de inicialização", "Startargumente", "Arguments de lancement", "起動引数", "وسائط التشغيل", "Argomenti di avvio", "실행 인수", "Argumen peluncuran", "Argumenty uruchomienia", "शुरू करने के आर्ग्युमेंट", "启动参数"]),
        "Directory" | "cwd" => Some(["Directory", "Dizin", "Directorio", "Diretório", "Verzeichnis", "Dossier", "ディレクトリ", "المجلد", "Cartella", "디렉터리", "Direktori", "Katalog", "डायरेक्टरी", "目录"]),
        "Tool" => Some(["Tool", "Araç", "Herramienta", "Ferramenta", "Werkzeug", "Outil", "ツール", "الأداة", "Strumento", "도구", "Alat", "Narzędzie", "टूल", "工具"]),
        "Arguments" | "args" => Some(["Arguments", "Argümanlar", "Argumentos", "Argumentos", "Argumente", "Arguments", "引数", "الوسائط", "Argomenti", "인수", "Argumen", "Argumenty", "आर्ग्युमेंट", "参数"]),
        "Provider" | "Vendor" => Some(["Provider", "Sağlayıcı", "Proveedor", "Provedor", "Anbieter", "Fournisseur", "プロバイダー", "المزوّد", "Fornitore", "공급업체", "Penyedia", "Dostawca", "प्रदाता", "提供商"]),
        "Path" => Some(["Path", "Yol", "Ruta", "Caminho", "Pfad", "Chemin", "パス", "المسار", "Percorso", "경로", "Jalur", "Ścieżka", "पथ", "路径"]),
        "mcp_scope" => Some(["Local OS process, inherited environment snapshot and ordinary filesystem/network access; this is not a sandbox or a verified cloud account. Single use; expires in 120 seconds.", "Yerel işletim sistemi işlemi; devralınmış ortam anlık görüntüsü ve normal dosya/ağ erişimi. Sandbox veya doğrulanmış bulut hesabı değildir. Tek kullanım; 120 saniyede sona erer.", "Proceso local del sistema, entorno heredado congelado y acceso normal a archivos y red; no es un entorno aislado ni una cuenta de nube verificada. Un solo uso; vence en 120 segundos.", "Processo local do sistema, ambiente herdado congelado e acesso normal a arquivos e rede; não é um sandbox nem uma conta de nuvem verificada. Uso único; expira em 120 segundos.", "Lokaler Betriebssystemprozess mit eingefrorener geerbter Umgebung und normalem Datei-/Netzwerkzugriff; keine Sandbox und kein verifiziertes Cloudkonto. Einmalig; läuft nach 120 Sekunden ab.", "Processus local avec environnement hérité figé et accès normal aux fichiers et au réseau ; ni bac à sable ni compte cloud vérifié. Usage unique ; expire dans 120 secondes.", "ローカルOSプロセスです。継承環境のスナップショットと通常のファイル・ネットワークアクセスを使用します。サンドボックスや確認済みクラウドアカウントではありません。1回限り、120秒で失効します。", "عملية محلية للنظام مع لقطة ثابتة للبيئة الموروثة والوصول المعتاد للملفات والشبكة؛ ليست بيئة معزولة أو حساب سحابي موثّق. استخدام واحد وتنتهي خلال 120 ثانية.", "Processo locale del sistema operativo, con istantanea dell'ambiente ereditato e normale accesso a file e rete; non è una sandbox né un account cloud verificato. Monouso; scade dopo 120 secondi.", "로컬 OS 프로세스로, 상속된 환경의 스냅샷과 일반 파일 및 네트워크 접근 권한을 사용합니다. 샌드박스나 확인된 클라우드 계정이 아닙니다. 일회용이며 120초 후 만료됩니다.", "Proses OS lokal dengan snapshot lingkungan yang diwarisi serta akses file dan jaringan biasa; bukan sandbox atau akun cloud terverifikasi. Sekali pakai; kedaluwarsa dalam 120 detik.", "Lokalny proces systemu z migawką odziedziczonego środowiska i zwykłym dostępem do plików oraz sieci; nie jest to sandbox ani zweryfikowane konto w chmurze. Jednorazowe; wygasa po 120 sekundach.", "स्थानीय OS प्रक्रिया, विरासत में मिले परिवेश के स्नैपशॉट और सामान्य फ़ाइल व नेटवर्क पहुँच के साथ; यह sandbox या सत्यापित क्लाउड खाता नहीं है। एक बार उपयोग; 120 सेकंड में समाप्त।", "本地操作系统进程，使用继承环境的快照及常规文件和网络访问权限；并非沙箱或已验证的云账户。仅限单次使用，120 秒后失效。"]),
        "external_request" => Some(["Request from outside this app, not from your own computer-control pane.", "İstek bu uygulamanın dışından geliyor, kendi bilgisayar kontrolü panelinizden değil.", "La solicitud viene de fuera de esta app, no de tu propio panel de control del equipo.", "O pedido vem de fora deste app, não do seu próprio painel de controle do computador.", "Die Anfrage kommt von außerhalb dieser App, nicht aus Ihrem eigenen Bereich für die Computersteuerung.", "La demande vient de l’extérieur de cette app, pas de votre propre panneau de contrôle de l’ordinateur.", "このリクエストはアプリの外部からのもので、ご自身のコンピューター操作パネルからではありません。", "هذا الطلب من خارج التطبيق، وليس من لوحة التحكم في الحاسوب الخاصة بك.", "La richiesta arriva dall’esterno di questa app, non dal tuo pannello di controllo del computer.", "이 요청은 앱 외부에서 온 것이며, 사용자의 컴퓨터 제어 패널에서 온 것이 아닙니다.", "Permintaan ini berasal dari luar aplikasi, bukan dari panel kontrol komputer Anda sendiri.", "Żądanie pochodzi spoza tej aplikacji, a nie z Twojego panelu sterowania komputerem.", "यह अनुरोध इस ऐप के बाहर से आया है, आपके अपने कंप्यूटर नियंत्रण पैनल से नहीं।", "此请求来自应用外部，而不是来自您自己的电脑控制面板。"]),
        "external_read_once" => Some(["This approval covers one screenshot only.", "Bu onay yalnızca tek bir ekran görüntüsü içindir.", "Esta aprobación cubre solo una captura de pantalla.", "Esta aprovação vale para apenas uma captura de tela.", "Diese Zustimmung gilt nur für einen einzigen Screenshot.", "Cette approbation couvre une seule capture d’écran.", "この承認は 1 回のスクリーンショットのみに有効です。", "تسري هذه الموافقة على لقطة شاشة واحدة فقط.", "Questa approvazione vale per una sola schermata.", "이 승인은 스크린샷 한 장에만 적용됩니다.", "Persetujuan ini hanya berlaku untuk satu tangkapan layar.", "Ta zgoda obejmuje tylko jeden zrzut ekranu.", "यह अनुमोदन केवल एक स्क्रीनशॉट के लिए है।", "此批准仅适用于一张截图。"]),
        "Claimed source" => Some(["Claimed source", "Beyan edilen kaynak", "Origen declarado", "Origem declarada", "Angegebene Quelle", "Source déclarée", "申告された送信元", "المصدر المُعلن", "Origine dichiarata", "주장된 출처", "Sumber yang diklaim", "Deklarowane źródło", "बताया गया स्रोत", "声称的来源"]),
        _ => None,
    };
    translations.map(|values| values[index(locale)]).unwrap_or(key)
}
pub fn body(locale: &str, enforced: &str) -> String {
    enforced.lines().map(|line| {
        if let Some(key) = ["mcp_scope", "external_request", "external_read_once"].into_iter().find(|key| line == message("en", key)) {
            return message(locale, key).to_string();
        }
        if let Some((label, value)) = line.split_once(": ") {
            // Only labels change. The complete JSON-quoted effective values do not.
            format!("{}: {}", message(locale, label), value)
        } else { line.to_string() }
    }).collect::<Vec<_>>().join("\n")
}
#[cfg(test)] mod tests {
    use super::*;
    #[test] fn all_locales_have_native_buttons_and_do_not_rewrite_arguments() {
        for locale in LOCALES {
            assert_ne!(message(locale, "title"), "title");
            assert_ne!(message(locale, "intro"), "intro");
            assert_ne!(message(locale, "Allow"), "Deny");
            assert_ne!(message(locale, "Allow"), message(locale, "Deny"));
            assert!(message(locale, "mcp_scope").contains("120"));
            let input = "Arguments: {\"value\":\"Allow: ABC \\n 日本語\"}";
            assert!(body(locale, input).ends_with("{\"value\":\"Allow: ABC \\n 日本語\"}"));
        }
    }
    #[test] fn external_request_lines_are_translated_in_every_locale() {
        let input = format!("{}\nClaimed source: SDK / Allow: x\n{}", message("en", "external_request"), message("en", "external_read_once"));
        let mut seen = std::collections::HashSet::new();
        for locale in LOCALES {
            let out = body(locale, &input);
            assert_eq!(out.lines().count(), 3);
            assert!(out.lines().nth(1).unwrap().ends_with(": SDK / Allow: x"), "{out}");
            assert!(out.lines().all(|line| seen.insert(line.to_string())), "{locale} repeats another locale: {out}");
        }
    }
    #[test] fn unknown_locale_uses_english_and_unknown_labels_remain_verbatim() {
        assert_eq!(message("zh-Hant", "title"), message("en", "title"));
        assert_eq!(message("unknown", "Allow"), "Allow");
        let input = "Unknown: {\"secret\":\"path: /tmp/日本語\"}\nargv: [\"Allow: value\",\"رفض\"]";
        for locale in LOCALES {
            let output = body(locale, input);
            assert!(output.starts_with("Unknown: {\"secret\":\"path: /tmp/日本語\"}\n"));
            assert!(output.ends_with("[\"Allow: value\",\"رفض\"]"));
        }
    }
}
