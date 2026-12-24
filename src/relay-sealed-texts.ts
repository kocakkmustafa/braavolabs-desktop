import type { Locale } from "./i18n";

const keys = ["on", "computer", "asks", "may", "allow", "remove", "compare", "again"] as const;
export type SealedTexts = Record<(typeof keys)[number], string>;

/** ONY-15 authored text, in the order of `keys`. */
const rows: Record<Locale, readonly [string, string, string, string, string, string, string, string]> = {
  en: ["Sealed: the server passes this session on but cannot read it. Only phones you allow here can.", "This computer", "A phone asks to read", "May read", "Allow", "Remove", "Allow a phone only if it shows the same letters itself.", "Turn Companion on once more to start it."],
  tr: ["Mühürlü: sunucu bu oturumu iletir ama okuyamaz. Yalnız burada izin verdiğin telefonlar okur.", "Bu bilgisayar", "Bir telefon okumak istiyor", "Okuyabilir", "İzin ver", "Kaldır", "Bir telefona yalnız kendi ekranında da aynı harfler görünüyorsa izin ver.", "Başlatmak için Companion’ı bir kez daha aç."],
  "es-419": ["Sellado: el servidor transmite esta sesión pero no puede leerla. Solo pueden los teléfonos que permitas aquí.", "Esta computadora", "Un teléfono pide leer", "Puede leer", "Permitir", "Quitar", "Permite un teléfono solo si él mismo muestra las mismas letras.", "Vuelve a activar Companion para iniciarlo."],
  "pt-BR": ["Selado: o servidor repassa esta sessão, mas não consegue lê-la. Só os celulares que você permitir aqui conseguem.", "Este computador", "Um celular pede para ler", "Pode ler", "Permitir", "Remover", "Permita um celular somente se ele próprio mostrar as mesmas letras.", "Ative o Companion mais uma vez para iniciá-lo."],
  de: ["Versiegelt: Der Server leitet diese Sitzung weiter, kann sie aber nicht lesen. Nur Telefone, die du hier erlaubst, können das.", "Dieser Computer", "Ein Telefon möchte lesen", "Darf lesen", "Erlauben", "Entfernen", "Erlaube ein Telefon nur, wenn es selbst dieselben Zeichen anzeigt.", "Schalte Companion noch einmal ein, um es zu starten."],
  fr: ["Scellé : le serveur transmet cette session mais ne peut pas la lire. Seuls les téléphones autorisés ici le peuvent.", "Cet ordinateur", "Un téléphone demande à lire", "Peut lire", "Autoriser", "Retirer", "N’autorisez un téléphone que s’il affiche lui-même les mêmes lettres.", "Activez Companion encore une fois pour le démarrer."],
  ja: ["封印済み: サーバーはこのセッションを中継しますが、読むことはできません。読めるのはここで許可したスマートフォンだけです。", "このコンピューター", "スマートフォンが読み取りを要求しています", "読み取り可", "許可", "削除", "スマートフォン自体に同じ文字が表示されている場合だけ許可してください。", "開始するには、Companion をもう一度オンにしてください。"],
  ar: ["مختوم: ينقل الخادم هذه الجلسة لكنه لا يستطيع قراءتها. تقرؤها فقط الهواتف التي تسمح بها هنا.", "هذا الحاسوب", "هاتف يطلب القراءة", "يمكنه القراءة", "سماح", "إزالة", "اسمح للهاتف فقط إذا كان يعرض هو نفسه الأحرف ذاتها.", "شغّل Companion مرة أخرى لبدئه."],
  it: ["Sigillata: il server inoltra questa sessione ma non può leggerla. Possono farlo solo i telefoni che autorizzi qui.", "Questo computer", "Un telefono chiede di leggere", "Può leggere", "Consenti", "Rimuovi", "Consenti un telefono solo se mostra lui stesso le stesse lettere.", "Attiva Companion ancora una volta per avviarlo."],
  ko: ["봉인됨: 서버는 이 세션을 전달하지만 읽을 수 없습니다. 여기에서 허용한 휴대폰만 읽을 수 있습니다.", "이 컴퓨터", "휴대폰이 읽기를 요청합니다", "읽기 허용됨", "허용", "제거", "휴대폰 자체에 같은 글자가 표시될 때만 허용하세요.", "시작하려면 Companion을 한 번 더 켜세요."],
  id: ["Tersegel: server meneruskan sesi ini tetapi tidak dapat membacanya. Hanya ponsel yang Anda izinkan di sini yang bisa.", "Komputer ini", "Sebuah ponsel meminta membaca", "Boleh membaca", "Izinkan", "Hapus", "Izinkan ponsel hanya jika ponsel itu sendiri menampilkan huruf yang sama.", "Aktifkan Companion sekali lagi untuk memulainya."],
  pl: ["Zapieczętowane: serwer przekazuje tę sesję, ale nie może jej odczytać. Mogą to tylko telefony, na które tu zezwolisz.", "Ten komputer", "Telefon prosi o odczyt", "Może odczytywać", "Zezwól", "Usuń", "Zezwól tylko wtedy, gdy telefon sam pokazuje te same litery.", "Włącz Companion jeszcze raz, aby go uruchomić."],
  hi: ["सीलबंद: सर्वर इस सत्र को आगे भेजता है पर पढ़ नहीं सकता। केवल वे फ़ोन पढ़ सकते हैं जिन्हें आप यहाँ अनुमति देते हैं।", "यह कंप्यूटर", "एक फ़ोन पढ़ना चाहता है", "पढ़ सकता है", "अनुमति दें", "हटाएँ", "फ़ोन को तभी अनुमति दें जब वह खुद वही अक्षर दिखाए।", "शुरू करने के लिए Companion को एक बार फिर चालू करें।"],
  "zh-Hans": ["已封存：服务器转发此会话但无法读取。只有您在此允许的手机可以读取。", "此计算机", "有手机请求读取", "可读取", "允许", "移除", "仅当手机自身显示相同的字符时才允许。", "请再次打开 Companion 以启动它。"],
};

export const sealedTexts = (locale: Locale): SealedTexts =>
  Object.fromEntries(keys.map((key, at) => [key, rows[locale][at]])) as SealedTexts;
