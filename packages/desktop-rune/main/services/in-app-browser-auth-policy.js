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

export const AUTH_ORIGIN_HOST_SUFFIXES = [
  "accounts.google.com",
  "accounts.youtube.com",
  "gds.google.com",
  "login.microsoftonline.com",
  "login.live.com",
  "login.microsoft.com",
  "appleid.apple.com",
];


const urlHost = (value) => {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
};

const hostMatchesSuffix = (host, suffix) =>
  host === suffix || host.endsWith(`.${suffix}`);

export const isAuthOrigin = (value) => {
  const host = value ? urlHost(String(value)) : null;
  if (!host) return false;
  return AUTH_ORIGIN_HOST_SUFFIXES.some((suffix) =>
    hostMatchesSuffix(host, suffix),
  );
};

export const isAuthPopupUrl = (value) => {
  if (!value) return false;
  const raw = String(value);
  let protocol;
  try {
    protocol = new URL(raw).protocol;
  } catch {
    return false;
  }
  if (protocol !== "http:" && protocol !== "https:") return false;
  return isAuthOrigin(raw);
};
