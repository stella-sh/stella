// Rebuilds the stella.sh app replica's generated files (src/components/hero-app/*.generated.*) from the desktop app's
// source in this checkout (packages/desktop-rune/ui): icons at the stroke each control draws them with, the app's own
// words in every language, and its light and dark colours. Run: `bun run sync:hero-app` (needs `bun run deps desktop`).
// It loads the desktop app's own modules, so the website's typecheck leaves it out (tsconfig.json exclude).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defaultTheme, resolveThemeColors } from "@stella/theme";
import * as Icons from "../../desktop-rune/ui/kit/icons/catalog.gen";
import { kindForPath } from "../../desktop-rune/ui/features/workspace-display/path-to-viewer";
import { assistantBubbleSurface, buildTokens, mix, type Shadow, type Tokens } from "../../desktop-rune/ui/theme";
import { DISABLED_OPACITY } from "../../desktop-rune/ui/kit/Button";

const ui = path.join(import.meta.dir, "../../desktop-rune/ui");
const out = path.join(import.meta.dir, "../src/components/hero-app");
const COMMAND = "bun run sync:hero-app";

const S = (Icons as any).stella;
const M = (Icons as any).mark;
const D = (Icons as any).display;
const grab = (file: string, name: string) => {
  const src = readFileSync(ui + "/" + file, "utf8");
  const m = new RegExp("const " + name + "[^=]*=\\s*\\{[\\s\\S]*?body:\\s*([`'\"])([\\s\\S]*?)\\1", "m").exec(src);
  if (!m) throw new Error(name);
  return m[2];
};
const heavier = (body: string) => body.replace(/^(<g[^>]*?)stroke-width="([^"]*)"/, (_, a, w) => a + 'stroke-width="' + Math.round(Number(w) * 1.1 * 100) / 100 + '"');
const stroke = (body: string, w: number) => body.replace(/^(<g[^>]*?)stroke-width="[^"]*"/, (_, a) => a + 'stroke-width="' + w + '"');
const icons: Record<string, string> = {
  // IconButton/Button draw kit Icon, which is 1.1x the catalog stroke.
  bell: heavier(S.Bell.body),
  clock: heavier(S.Clock.body),
  settings: heavier(S.Settings.body),
  plus: heavier(S.Plus.body),
  mic: heavier(S.Mic.body),
  arrowUp: heavier(S.ArrowUp.body),
  device: heavier(grab("shell/GlobalModelsControl.tsx", "DEVICE_ICON")),
  // Dock: GroupIcon strokeWidth 1.7.
  folder: stroke(S.Folder.body, 1.7),
  views: stroke(grab("shell/dock/BottomDock.tsx", "VIEWS_ICON"), 1.7),
  stella: stroke(grab("shell/dock/StellaOptionsMenu.tsx", "STELLA_MARK_ICON"), 1.7),
  search: stroke(S.Search.body, 1.7),
  mail: stroke(S.Mail.body, 1.7),
  music: stroke(S.Music.body, 1.7),
  // FilePills' "open with" chevron (OpenWithMenu: ChevronDown at 2).
  chevronDown: stroke(S.ChevronDown.body, 2),
  // Window controls: GroupIcon, its own 1.75 stroke.
  windowMenu: grab("shell/WindowControls.tsx", "WINDOW_MENU_ICON"),
  // The AI button's badge: Icons.mark.stellaSmall (full colour, 9pt).
  markSmall: M.stellaSmall.body,
};
// FilePills: Icons.display[kind], as drawn (text when the kind has none).
const FILE_KINDS = ["text", "markdown", "image", "pdf", "office-document", "office-spreadsheet", "office-slides", "video", "audio", "model3d", "download", "folder"];
for (const kind of FILE_KINDS) icons["file:" + kind] = D[kind].body;
const views: Record<string, number> = { markSmall: M.stellaSmall.view };
// Which display icon a file gets, by extension (path-to-viewer.ts kindForPath).
const EXTS = "txt log md markdown csv tsv json xml yaml yml ini cfg conf toml html htm js ts py sh bat ps1 lua jpg jpeg png gif webp heic heif bmp tif tiff svg avif raw cr2 nef dng pdf doc docx odt rtf pages xls xlsx ods numbers ppt pptx odp key mp4 mov mkv avi webm m4v wmv mp3 m4a wav flac aac ogg opus aiff stl obj glb gltf 3mf fbx ply step zip rar 7z tar gz dmg iso exe msi apk ipa deb rpm appimage esp esm esl bsa ba2 pak sav srt ass vtt epub mobi azw3 cbz cbr ttf otf woff2".split(" ");
const fileKinds: Record<string, string> = {};
for (const ext of EXTS) {
  const kind = kindForPath("x." + ext) as string | null;
  if (kind && kind !== "text" && FILE_KINDS.includes(kind)) fileKinds[ext] = kind;
}

const keys = {
  placeholder: "app.chat.composer.placeholder.default",
  files: "shell.dock.files",
  views: "shell.dock.views",
  stella: "shell.dock.stella",
  search: "shell.dock.search",
  email: "app.apps.builtIn.email",
  music: "app.apps.builtIn.music",
  // WelcomeMessage (desktop): the first message a new chat opens with; its intro paragraph (the second leads into
  // the inline guide, which the replica doesn't draw).
  welcomeIntro: "app.chat.welcome.intro",
};
// Plural messages ({ one, other, … } with {count}), resolved with Intl.PluralRules on the page.
const plurals = {
  tasks: "app.chat.activityPill.tasksInProgress",
};
const dig = (o: any, k: string) => k.split(".").reduce((a, p) => (a == null ? a : a[p]), o);
const locales: Record<string, Record<string, unknown>> = {};
const en = JSON.parse(readFileSync(ui + "/shared/i18n/locales/en.json", "utf8"));
for (const f of ["ar", "cs", "da", "de", "el", "en", "es", "fi", "fr", "he", "hi", "hu", "id", "it", "ja", "ko", "nb", "nl", "pl", "pt", "ro", "ru", "sv", "th", "tr", "vi", "zh-Hans", "zh-Hant"]) {
  const j = JSON.parse(readFileSync(ui + "/shared/i18n/locales/" + f + ".json", "utf8"));
  const set: Record<string, unknown> = {};
  for (const [name, key] of Object.entries(keys)) {
    const v = dig(j, key) ?? dig(en, key);
    if (typeof v !== "string") throw new Error(f + " " + key);
    set[name] = v;
  }
  for (const [name, key] of Object.entries(plurals)) {
    const v = dig(j, key) ?? dig(en, key);
    if (!v || typeof v.other !== "string") throw new Error(f + " " + key);
    set[name] = v;
  }
  locales[f] = set;
}

const head = (what: string) => `// Generated by scripts/sync-hero-app.ts from the Stella desktop app (packages/desktop-rune/ui): ${what}.\n// Don't hand-edit; rerun \`${COMMAND}\`.\n\n`;
let icons_ts = head("each icon body at the stroke its control draws it with");
icons_ts += "export const HERO_ICONS = " + JSON.stringify(icons, null, 2) + " as const;\n\n";
icons_ts += "export const HERO_ICON_VIEWS: Partial<Record<keyof typeof HERO_ICONS, number>> = " + JSON.stringify(views) + ";\n\n";
icons_ts += "/** File extension → the display icon FilePills draws for it (anything else: text). */\n";
icons_ts += "export const HERO_FILE_KINDS: Record<string, string> = " + JSON.stringify(fileKinds) + ";\n";
writeFileSync(out + "/app-icons.generated.ts", icons_ts);

let ui_ts = head("the app's own words (shared/i18n/locales) for the chrome the replica draws, per language.\n// Server-side: pages pass only their language's set to the client");
ui_ts += "export type HeroPlural = { [form: string]: string; other: string };\n\n";
ui_ts +=
  "export type HeroAppUi = { [K in " +
  Object.keys(keys)
    .map((k) => JSON.stringify(k))
    .join(" | ") +
  "]: string } & { [K in " +
  Object.keys(plurals)
    .map((k) => JSON.stringify(k))
    .join(" | ") +
  "]: HeroPlural };\n\n";
ui_ts += "export const HERO_APP_UI: Record<string, HeroAppUi> = " + JSON.stringify(locales, null, 2) + ";\n";
writeFileSync(out + "/app-ui.generated.ts", ui_ts);

// ── Colours: the default theme's tokens (theme/tokens.ts) and the controls' own formulas ──
const shadowCss = (s: Shadow[]) => s.map((x) => `${x.inset ? "inset " : ""}${x.x}px ${x.y}px ${x.blur}px ${x.spread ?? 0}px ${x.color}`).join(", ");
const rgba = (hex8: string, a?: number) => {
  const h = hex8.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  const al = a ?? (h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1);
  return `rgba(${r}, ${g}, ${b}, ${Math.round(al * 1000) / 1000})`;
};
const themeVars = (t: Tokens) => {
  const c = t.c as Record<string, string>;
  // chrome-glass.ts: the controls' and composer's glass tint; the replica draws it as a frosted fill at the glass's veil.
  const controlsTint = t.dark ? mix(c.overlaySurface!, 54, c.background!) : mix("#3c4a66", 4.5, c.overlaySurface!);
  const composerTint = t.dark ? mix(c.overlaySurface!, 88, c.background!) : controlsTint;
  const hairline: Shadow = { x: 0, y: 0, blur: 0, spread: 0.5, color: t.dark ? c.border! : "rgba(28,36,56,0.13)" };
  const specular: Shadow = { x: 0, y: 1, blur: 0, spread: 0, color: "rgba(255,255,255,0.95)", inset: true };
  const liftControls: Shadow[] = t.dark
    ? [hairline, { x: 0, y: 1, blur: 3, spread: 0, color: "rgba(0,0,0,0.22)" }, { x: 0, y: 2, blur: 7, spread: -2, color: "rgba(0,0,0,0.20)" }]
    : [hairline, specular, { x: 0, y: 1, blur: 1.5, spread: 0, color: "rgba(20,28,48,0.05)" }, { x: 0, y: 4, blur: 12, spread: -4, color: "rgba(20,28,48,0.075)" }];
  // The composer's own glass shadow (0.14 dark) stands in for the light lift's soft drop.
  const liftComposer: Shadow[] = t.dark
    ? [hairline, { x: 0, y: 4, blur: 24, spread: 0, color: "rgba(0,0,0,0.14)" }]
    : [hairline, specular, { x: 0, y: 1, blur: 1.5, spread: 0, color: "rgba(20,28,48,0.04)" }, { x: 0, y: 6, blur: 22, spread: -8, color: "rgba(20,28,48,0.085)" }, { x: 0, y: 4, blur: 24, spread: 0, color: "rgba(20,28,48,0.1)" }];
  const greyed = !t.dark; // Button.tsx: a disabled primary greys out in light, fades in dark.
  const vars: Record<string, string> = {
    bg: c.background!,
    strong: c.textStrong!,
    base: c.textBase!,
    weak: c.textWeak!,
    weaker: c.textWeaker!,
    muted: c.textMuted!,
    "muted-fg": c.mutedForeground!,
    border: c.border!,
    "surface-inset": c.surfaceInset!,
    "user-fill": c.chatUserBubbleFill!,
    "user-text": c.chatUserBubbleText!,
    "assist-fill": assistantBubbleSurface(t),
    "assist-text": c.chatAssistantBubbleText!,
    // FilePills: mix(chat text, 12, transparent).
    "pill-fill": rgba(mix(c.chatAssistantBubbleText!, 12, "transparent")),
    // The composer's + and the send button (IconButton secondary / primary)
    "add-fill": c.buttonSecondaryBase!,
    "send-fill": greyed ? mix(c.foreground!, 8, c.card!) : c.primary!,
    "send-text": greyed ? mix(c.foreground!, 56, c.card!) : c.primaryForeground!,
    "send-opacity": greyed ? "1" : String(DISABLED_OPACITY),
    primary: c.primary!,
    "on-primary": c.primaryForeground!,
    glass: rgba(controlsTint, t.dark ? 0.73 : 0.7),
    "glass-composer": rgba(composerTint, t.dark ? 0.72 : 0.7),
    "lift-controls": shadowCss(liftControls),
    "lift-composer": shadowCss(liftComposer),
    // chat/surfaces.ts panelSurface (file preview cards)
    "panel-top": rgba(c.panelSurfaceBgTop!),
    "panel-bottom": rgba(c.panelSurfaceBgBottom!),
    "panel-border": rgba(c.panelSurfaceBorder!),
    "panel-highlight": rgba(c.panelSurfaceHighlight!),
  };
  return Object.entries(vars)
    .map(([k, v]) => `  --${k}: ${v};`)
    .join("\n");
};
let css = head("the default theme's light and dark colours (theme/tokens.ts) and the controls' formulas").replace(/^\/\/ (.*)$/gm, "/* $1 */");
for (const dark of [false, true]) {
  const r = resolveThemeColors(defaultTheme, dark);
  const t = buildTokens({ themeId: defaultTheme.id, colors: r.colors, dark, flat: r.flat });
  css += `.${dark ? "dark" : "light"} {\n  color-scheme: ${dark ? "dark" : "light"};\n${themeVars(t)}\n}\n\n`;
}
writeFileSync(out + "/app-theme.generated.module.css", css.trimEnd() + "\n");
console.log(Object.keys(icons).length, "icons,", Object.keys(fileKinds).length, "file kinds,", Object.keys(locales).length, "languages");