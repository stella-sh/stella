// Scripts the main services put into web pages (`Page.addScriptToEvaluateOnNewDocument`), each a
// TypeScript file built to one browser script. From source a page is built the first time it is
// asked for; the host bundle carries every page prebuilt (host-bundle-plugin.ts replaces this
// module with their text), so a bundled host builds nothing.

import path from "node:path";

export const BROWSER_PAGES = {
  "agent-page-guard": "../../main/services/in-app-browser/agent-page-guard.page.ts",
} as const;

export type BrowserPageName = keyof typeof BROWSER_PAGES;

export const browserPageFile = (name: BrowserPageName) => path.resolve(import.meta.dir, BROWSER_PAGES[name]);

/** Builds a page file to the browser script it injects. */
export async function buildBrowserPage(file: string, inputs?: Set<string>): Promise<string> {
  const result = await Bun.build({ entrypoints: [file], format: "iife", target: "browser", metafile: !!inputs } as Parameters<typeof Bun.build>[0]);
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  for (const input of Object.keys((result as { metafile?: { inputs: Record<string, unknown> } }).metafile?.inputs ?? {})) {
    if (!input.includes(":")) inputs?.add(path.resolve(input));
  }
  return await result.outputs[0]!.text();
}

const built = new Map<BrowserPageName, Promise<string>>();

export function browserPage(name: BrowserPageName): Promise<string> {
  let text = built.get(name);
  if (!text) built.set(name, (text = buildBrowserPage(browserPageFile(name))));
  return text;
}
