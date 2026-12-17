import {
  DOCUMENT_ASSET_LIMITS,
  relativeCssAssetPaths,
  relativeHtmlAssetPaths,
  relativeMarkdownImagePaths,
  relativeScriptAssetPaths,
} from "./html-relative-assets.js";

// Expand only the stylesheets and scripts named by the document itself.
// A nested CSS URL resolves from its stylesheet; JS media uses the page URL.
export async function documentAssetPaths(
  documentPath: string,
  text: string,
  readText: (path: string) => Promise<string | null>,
): Promise<string[]> {
  const parse = /\.html?$/iu.test(documentPath) ? relativeHtmlAssetPaths : relativeMarkdownImagePaths;
  const direct = parse(text, documentPath);
  const paths = new Set(direct);
  for (const path of direct) {
    if (paths.size >= DOCUMENT_ASSET_LIMITS.maxAssets) break;
    if (!/\.(?:css|m?js)$/iu.test(path)) continue;
    const content = await readText(path).catch(() => null);
    if (!content) continue;
    const children = /\.css$/iu.test(path)
      ? relativeCssAssetPaths(content, path, documentPath)
      : relativeScriptAssetPaths(content, documentPath);
    for (const child of children) {
      paths.add(child);
      if (paths.size >= DOCUMENT_ASSET_LIMITS.maxAssets) break;
    }
  }
  return [...paths];
}
