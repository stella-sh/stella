import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type FirefoxBrowser = { mac: string; linux: string; windows: string[] };

const FIREFOX_BROWSERS: readonly FirefoxBrowser[] = [
  { mac: "Firefox", linux: ".mozilla/firefox", windows: ["Mozilla", "Firefox"] },
  { mac: "zen", linux: ".zen", windows: ["zen"] },
  { mac: "librewolf", linux: ".librewolf", windows: ["librewolf"] },
  { mac: "Waterfox", linux: ".waterfox", windows: ["Waterfox"] },
];

const profileRoots = (): string[] => {
  const home = os.homedir();
  return FIREFOX_BROWSERS.map((browser) => {
    switch (os.platform()) {
      case "darwin":
        return path.join(home, "Library", "Application Support", browser.mac, "Profiles");
      case "win32":
        return path.join(
          process.env.APPDATA ?? path.join(home, "AppData", "Roaming"),
          ...browser.windows,
          "Profiles",
        );
      default:
        return path.join(home, browser.linux);
    }
  });
};

/** Every browser built on Firefox looks for native messaging hosts in Mozilla's own folder. */
export const firefoxNativeMessagingHostsDir = (): string =>
  os.platform() === "darwin"
    ? path.join(os.homedir(), "Library", "Application Support", "Mozilla", "NativeMessagingHosts")
    : path.join(os.homedir(), ".mozilla", "native-messaging-hosts");

export const FIREFOX_WINDOWS_REGISTRY_VENDOR_KEY = "Mozilla";

export const isFirefoxExtensionInstalled = (extensionId: string): boolean =>
  profileRoots().some((root) => {
    try {
      return readdirSync(root).some((profile) =>
        existsSync(path.join(root, profile, "extensions", `${extensionId}.xpi`)),
      );
    } catch {
      return false;
    }
  });
