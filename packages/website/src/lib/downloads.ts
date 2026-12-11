import { isInstallGuideId } from "@stella/contracts/install-source";
import { PUBLIC_SITE } from "./site-url";

const RELEASES_URL = (
  process.env.NEXT_PUBLIC_STELLA_RELEASES_URL?.trim() || "https://dl.stella.sh"
).replace(/\/+$/, "");

export const LAUNCHER_STABLE_BASE = `${RELEASES_URL}/launcher/stable`;

export const LAUNCHER_CHECKSUMS_URL = `${LAUNCHER_STABLE_BASE}/SHA256SUMS`;

export const SITE_ORIGIN = PUBLIC_SITE;

export const RELEASE_ASSETS = {
  windows: `${LAUNCHER_STABLE_BASE}/Stella.exe`,
  "mac-arm64": `${LAUNCHER_STABLE_BASE}/Stella-macos.dmg`,
  "mac-x64": `${LAUNCHER_STABLE_BASE}/Stella-macos.dmg`,
  linux: `${LAUNCHER_STABLE_BASE}/stella-launcher-linux-x64`,
  "linux-arm64": `${LAUNCHER_STABLE_BASE}/stella-launcher-linux-arm64`,
  arch: `${LAUNCHER_STABLE_BASE}/stella-launcher-linux-x64`,
  "linux-deb": `${LAUNCHER_STABLE_BASE}/Stella-linux-x64.deb`,
  "linux-deb-arm64": `${LAUNCHER_STABLE_BASE}/Stella-linux-arm64.deb`,
} as const satisfies Record<string, string>;

/** Downloads the launcher publish adds later than the rest: until one is up, its link goes to the download page. */
export const LATER_ASSETS: ReadonlySet<string> = new Set([RELEASE_ASSETS["linux-deb"], RELEASE_ASSETS["linux-deb-arm64"]]);

export const MAC_APP_ZIP = `${LAUNCHER_STABLE_BASE}/Stella-macos.zip`;

export const INSTALL_COMMAND = `curl -fsSL ${SITE_ORIGIN}/install.sh | sh`;

/**
 * The one-line install, carrying the stella.sh guide (`niche/slug`) the visitor came from: the
 * script hands it to the launcher the way a browser download's address would be, so the first
 * run still knows the guide.
 */
export const installCommand = (guide?: string | null): string =>
  guide && isInstallGuideId(guide) ? `${INSTALL_COMMAND} -s -- --from ${guide}` : INSTALL_COMMAND;
