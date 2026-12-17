import type { engine as BridgeEngine, MenuItem, MenuSheet } from "../../host/bridge";

export type NativeMenuItem = MenuItem;

const api = (): typeof BridgeEngine | undefined => (globalThis as { stella?: { engine?: typeof BridgeEngine } }).stella?.engine;


export const engine = {
  colorMotion(dur: number) {
    void api()?.colorMotion(dur);
  },
  /** Stella's Reduce motion setting for every window; false where there is no engine yet. */
  reduceMotion(pref: "system" | "on" | "off"): boolean {
    const e = api();
    void e?.reduceMotion?.(pref).catch(() => {});
    return e !== undefined;
  },
  locale(tag: string, dir: "ltr" | "rtl") {
    void api()?.locale?.(tag, dir).catch(() => {});
  },
  webviewColorScheme(dark: boolean) {
    void api()?.webview.colorScheme(dark).catch(() => {});
  },
  /** False where there is no engine yet (a module evaluated before the host bridge exists). */
  fonts(files: string[], sans: string, mono: string): boolean {
    const e = api();
    void e?.fonts({ files, sans, mono });
    return e !== undefined;
  },
  /** After the commit that mounts the window, so the engine has a window to paint. */
  background(color: string) {
    setTimeout(() => void api()?.background(color).catch(() => {}), 0);
  },
  /** Where the element with `id` is drawn, in window points ([x, y, w, h]), or null. */
  async elementRect(id: string): Promise<[number, number, number, number] | null> {
    const found = await api()?.control.elements(undefined, id).catch(() => []);
    const rect = found?.[0]?.rect;
    return rect && rect[2] > 0 && rect[3] > 0 ? rect : null;
  },
  /** A link opened outside Stella: the system browser on desktop, a new tab on the web. */
  openExternal(url: string) {
    void api()?.shell.openExternal(url).catch(() => {});
  },
  popupMenu(items: NativeMenuItem[], at: { window?: string; x?: number; y?: number; anchor?: string; sheet?: MenuSheet; rect?: [number, number, number, number] }): Promise<string | null> {
    return api()?.menu.popup(items, at) ?? Promise.resolve(null);
  },
  async writeText(text: string): Promise<boolean> {
    const e = api();
    if (!e) return false;
    await e.clipboard.writeText(text);
    return true;
  },
  async writeHTML(html: string, text: string): Promise<boolean> {
    const e = api();
    if (!e) return false;
    await e.clipboard.writeHTML(html, text);
    return true;
  },
  /** Asks where to save `text` and writes it there; false when cancelled or without the engine. */
  async saveText(text: string, defaultName: string): Promise<boolean> {
    const e = api();
    if (!e) return false;
    const path = await e.dialog.saveFile({ defaultPath: defaultName });
    if (!path) return false;
    await Bun.write(path, text);
    return true;
  },
};
