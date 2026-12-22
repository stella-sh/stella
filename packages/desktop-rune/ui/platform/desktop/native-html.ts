export const engineFeatures = (): Set<string> =>
  new Set((typeof process !== "undefined" ? (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "") : "").split(/[\s,]+/u).filter(Boolean));

/**
 * The engine may draw local HTML (`<htmlpage>`) itself: only an engine that confines a page's loads
 * (its own folder for files, the WebView's origin policy for the network) says `html-page-confined`;
 * any other engine's pages go to the WebView, which is confined. STELLA_NATIVE_HTML=0 turns it off.
 */
export const nativeHtmlAllowed = (needs: readonly string[] = []): boolean => {
  if (typeof process !== "undefined" && process.env?.STELLA_NATIVE_HTML === "0") return false;
  const features = engineFeatures();
  return features.has("html-page-confined") && needs.every((feature) => features.has(feature));
};
