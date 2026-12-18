import type { engine as BridgeEngine, MenuItem } from "../../host/bridge";

export type NativeMenuItem = MenuItem;

const api = (): typeof BridgeEngine | undefined => (globalThis as { stella?: { engine?: typeof BridgeEngine } }).stella?.engine;

export const engine = {
  colorMotion(dur: number) {
    void api()?.colorMotion(dur);
  },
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
  fonts(files: string[], sans: string, mono: string): boolean {
    const e = api();
    void e?.fonts({ files, sans, mono });
    return e !== undefined;
  },
  background(color: string) {
    setTimeout(() => void api()?.background(color).catch(() => {}), 0);
  },
  openExternal(url: string) {
    void api()?.shell.openExternal(url).catch(() => {});
  },
  popupMenu(items: NativeMenuItem[], at: { window?: string; x?: number; y?: number; anchor?: string }): Promise<string | null> {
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
  async saveText(text: string, defaultName: string): Promise<boolean> {
    const e = api();
    if (!e) return false;
    const path = await e.dialog.saveFile({ defaultPath: defaultName });
    if (!path) return false;
    await Bun.write(path, text);
    return true;
  },
};
