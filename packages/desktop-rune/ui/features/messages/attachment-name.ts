/**
 * A file name someone else chose can lie about its type: a right-to-left override flips `gnp.exe` into `exe.png`, a run
 * of blank characters pushes the real extension out of sight, and an end-truncated `report.pdf.exe` reads as a PDF.
 * Names are drawn as a stem that may shorten and an extension that always shows.
 */

const DIRECTION_AND_INVISIBLE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD]/gu;
const BLANKS = /[\s\u00A0\u1680\u180E\u2000-\u200A\u2028\u2029\u202F\u205F\u2800\u3000\u115F\u1160\u3164\uFFA0]+/gu;
const CONTROLS = /[\p{Cc}]/gu;

/** Types that run code or install software when opened on Windows, macOS or Linux. */
const RUNS_CODE = new Set([
  "exe", "msi", "msix", "msixbundle", "appx", "appxbundle", "msp", "com", "scr", "pif", "cpl", "bat", "cmd", "ps1", "psm1", "psd1", "ps1xml", "psc1",
  "vbs", "vbe", "js", "jse", "wsf", "wsh", "wsc", "hta", "lnk", "url", "scf", "inf", "reg", "msc", "jar", "appref-ms", "application", "gadget",
  "settingcontent-ms", "library-ms", "search-ms", "chm", "iso", "img", "vhd", "vhdx", "xll", "sct", "ws", "xbap", "diagcab", "mshxml",
  "app", "command", "pkg", "mpkg", "dmg", "workflow", "terminal", "tool", "scpt",
  "sh", "bash", "run", "bin", "appimage", "desktop", "deb", "rpm", "py", "pyw", "pl", "rb",
]);

export type FileNameParts = { stem: string; ext: string };

/** The name as it should be read: no direction overrides or invisible characters, blank runs as one space. */
export const cleanFileName = (name: string): string => name.replace(DIRECTION_AND_INVISIBLE, "").replace(CONTROLS, "").replace(BLANKS, " ").trim() || "file";

/** The name split so the extension (with its dot, lower-cased) can be drawn apart from a stem that may shorten. */
export function fileNameParts(name: string): FileNameParts {
  const clean = cleanFileName(name).replace(/[ .]+$/u, "");
  const dot = clean.lastIndexOf(".");
  if (dot <= 0 || dot === clean.length - 1 || clean.length - dot > 18) return { stem: clean, ext: "" };
  return { stem: clean.slice(0, dot), ext: clean.slice(dot).toLowerCase() };
}

/** A text-less message's attachments in a list preview or notification: "Photo", the one file's name, or "3 attachments". */
export function attachmentPreview(a: { count: number; image: boolean; name: string }, words: { photo: string; files: (count: number) => string }): string {
  if (a.count > 1) return words.files(a.count);
  return a.image ? words.photo : cleanFileName(a.name);
}

/** Whether opening a file of this extension can run code or install something, so it asks first. */
export const runsCode = (ext: string): boolean => RUNS_CODE.has(ext.replace(/^\./u, "").toLowerCase());