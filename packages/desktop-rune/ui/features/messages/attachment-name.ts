/**
 * A file name someone else chose can lie about its type: a right-to-left override flips `gnp.exe` into `exe.png`, a run
 * of blank characters pushes the real extension out of sight, and an end-truncated `report.pdf.exe` reads as a PDF.
 * Names are drawn as a stem that may shorten and an extension that always shows.
 */

const DIRECTION_AND_INVISIBLE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD]/gu;
const BLANKS = /[\s\u00A0\u1680\u180E\u2000-\u200A\u2028\u2029\u202F\u205F\u2800\u3000\u115F\u1160\u3164\uFFA0]+/gu;
const CONTROLS = /[\p{Cc}]/gu;

/**
 * Types that run code, install software, carry macros or render active content when opened on Windows, macOS or Linux:
 * Outlook's blocked-attachment list, Chromium's dangerous download types, macro-enabled Office files, web pages and
 * SVGs (a browser runs their scripts from disk), OneNote notebooks and disk images.
 */
const RUNS_CODE = new Set([
  // Windows programs, installers, scripts and shell items
  "exe", "msi", "msix", "msixbundle", "appx", "appxbundle", "msp", "mst", "msu", "com", "scr", "pif", "cpl", "bat", "cmd", "ps1", "ps1xml", "ps2",
  "ps2xml", "psc1", "psc2", "psd1", "psdm1", "psm1", "vb", "vbe", "vbp", "vbs", "js", "jse", "wsf", "wsh", "wsc", "ws", "wsb", "hta", "htc",
  "lnk", "url", "scf", "inf", "ins", "isp", "reg", "msc", "msh", "msh1", "msh2", "mshxml", "msh1xml", "msh2xml", "jar", "jnlp", "appref-ms",
  "application", "appcontent-ms", "gadget", "settingcontent-ms", "library-ms", "search-ms", "searchconnector-ms", "chm", "hlp", "cnt", "hpj",
  "iso", "img", "vhd", "vhdx", "cab", "xll", "sct", "xbap", "diagcab", "diagcfg", "diagpkg", "cer", "crt", "der", "theme", "themepack",
  "website", "webpnp", "printerexport", "grp", "fxp", "prg", "prf", "ops", "osd", "pcd", "plg", "shb", "shs", "tmp", "xnk", "bgi", "its",
  "mau", "mav", "maw", "mcf", "mda", "mdb", "mde", "mdt", "mdw", "mdz", "ade", "adp", "accda", "accdb", "accde", "accdr", "accdt",
  "mad", "maf", "mag", "mam", "maq", "mar", "mas", "mat", "vsmacros", "vsw", "asp", "aspx", "asx", "bas", "csh", "ksh", "nsh", "sys", "drv", "dll", "ocx",
  "iqy", "slk", "rdp", "pst",
  // Office files that carry macros or add-ins
  "docm", "dotm", "xlsm", "xltm", "xlsb", "xlam", "xla", "pptm", "potm", "ppam", "ppsm", "sldm", "ppa", "pps", "xlm", "wbk",
  // Pages a browser or viewer runs scripts in from disk
  "html", "htm", "xhtml", "xht", "shtml", "mht", "mhtml", "svg", "svgz", "xml", "xsl",
  // OneNote
  "one", "onepkg", "onetoc", "onetoc2",
  // macOS
  "app", "command", "pkg", "mpkg", "dmg", "workflow", "terminal", "tool", "scpt", "scptd", "applescript", "action", "osax", "prefpane", "kext", "webloc", "inetloc", "fileloc",
  // Linux and scripting runtimes
  "sh", "bash", "zsh", "fish", "run", "bin", "appimage", "desktop", "deb", "rpm", "snap", "flatpakref", "py", "pyw", "pyc", "pyo", "pyz", "pyzw",
  "pl", "rb", "php", "lua", "elf", "ko",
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