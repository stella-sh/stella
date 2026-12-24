const fallbackPlatformToken = (platform) => {
  switch (platform) {
    case "win32":
      return "Windows NT 10.0; Win64; x64";
    case "linux":
      return "X11; Linux x86_64";
    default:
      // Chrome uses this frozen platform token on both Intel and Apple Silicon.
      return "Macintosh; Intel Mac OS X 10_15_7";
  }
};

export const buildInAppBrowserUserAgent = (
  runtimeUserAgent,
  chromiumVersion = process.versions.chrome,
  platform = process.platform,
) => {
  // Chrome's reduced UA, rebuilt rather than filtered: Electron inserts the
  // app's name and version (which differ between product, dev and test
  // copies), and no Chrome sends such a token.
  const runtime = String(runtimeUserAgent || "");
  const platformToken =
    runtime.match(/^Mozilla\/5\.0 \(([^)]+)\)/)?.[1] ||
    fallbackPlatformToken(platform);
  const major =
    runtime.match(/\b(?:Chrome|Chromium)\/(\d+)/i)?.[1] ||
    String(chromiumVersion || "").match(/^\d+/)?.[0] ||
    "0";
  return (
    `Mozilla/5.0 (${platformToken}) ` +
    "AppleWebKit/537.36 (KHTML, like Gecko) " +
    `Chrome/${major}.0.0.0 Safari/537.36`
  );
};
