// BIL-10: the computer-control texts speak of "this Mac". On Windows and Linux the same texts
// speak of a PC. On macOS, and with a host that names no system, every text stays as it is.
import type { Translator } from "./i18n";

export interface ComputerPlatform { os?: string; /** This build could work here in an X11 session. */ otherSession?: boolean }

export const isMacHost = (platform?: ComputerPlatform): boolean => !platform?.os || platform.os === "macos";

/** Before the host has answered: what the webview says it runs on. */
const guess = (): ComputerPlatform | undefined =>
  /\((?:Windows NT|X11|Wayland)\b/.test(globalThis.navigator?.userAgent ?? "") ? { os: "other" } : undefined;

/** Where another system needs another sentence, not only another name. */
const OTHER: Readonly<Record<string, string>> = {
  "computer.notReady": "computer.notReadyApps",
  // Only macOS takes its pictures through a file.
  "computer.retention": "computer.memoryCheck",
  "computer.work.inputMethod": "computer.work.inputMethodSystem",
};

/** Endings first, then the bare name. "Mac" inside another word is left alone. */
const NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/الـ Mac(?![A-Za-z])/g, "الكمبيوتر"], [/جهاز Mac(?![A-Za-z])/g, "جهاز الكمبيوتر"], // ar
  [/Mac’teki/g, "bilgisayardaki"], [/Mac’ten/g, "bilgisayardan"], [/Mac’te/g, "bilgisayarda"], // tr
  [/Mac’in/g, "bilgisayarın"], [/Mac’i/g, "bilgisayarı"], [/([Bb]u) Mac(?![A-Za-z’])/g, "$1 bilgisayar"],
  [/na tego Maca(?![a-z])/g, "na ten komputer"], [/Macu(?![a-z])/g, "komputerze"], [/Maca(?![a-z])/g, "komputera"], [/([Tt]en) Mac(?![A-Za-z])/g, "$1 komputer"], // pl
  [/Mac을/g, "PC를"], [/Mac이/g, "PC가"], [/Mac은/g, "PC는"], // ko
  [/Macs(?![A-Za-z])/g, "PCs"], // de
  [/(?<![A-Za-z])Mac(?![A-Za-z])/g, "PC"],
];

/** The translator for the system the host runs on. `platform` is asked at each text: the host answers late. */
export function wordsFor(t: Translator, platform: () => ComputerPlatform | undefined): Translator {
  return (key, vars) => {
    if (!key.startsWith("computer.") || isMacHost(platform() ?? guess())) return t(key, vars);
    // Names of apps and windows are shown as they are: they go in after the words were changed.
    const kept: string[] = [];
    const safe = vars && Object.fromEntries(Object.entries(vars).map(([name, value]) =>
      [name, typeof value === "string" ? `\uE000${kept.push(value) - 1}\uE001` : value]));
    const text = NAMES.reduce((out, [from, to]) => out.replace(from, to), t(OTHER[key] ?? key, safe));
    return text.replace(/\uE000(\d+)\uE001/g, (_m, n) => kept[Number(n)] ?? "");
  };
}
