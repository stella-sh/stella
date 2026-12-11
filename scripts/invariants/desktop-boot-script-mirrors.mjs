import { readFileSync } from "node:fs";
import path from "node:path";

const BOOT = "packages/desktop-rune/public/stella-boot.js";
const THEME = "packages/desktop-rune/ui/context/theme-context.tsx";
const DEVICE_PERF = "packages/desktop-rune/ui/shared/lib/device-perf.ts";
const LAUNCH_FRAME = "packages/desktop-rune/host/services/launch-frame.ts";
const WEB_CHAT = "packages/website/src/app/(site)/chat/route.ts";

const lowPowerRules = (source) => ({
  cores: source.match(/cores > 0 && cores <= (\d+)/)?.[1] ?? null,
  memory: source.match(/\((?:mem|memory) > 0 && (?:mem|memory) <= (\d+)\)/)?.[1] ?? null,
  windowsMemory: source.match(/isWindows && (?:mem|memory) > 0 && (?:mem|memory) <= (\d+)/)?.[1] ?? null,
  windowsTest: source.includes("/^Win/i.test(platform) || /\\bWindows\\b/i.test(userAgent)"),
  forcedFlag: source.includes('get("lowPower") === "1"'),
});

export async function check(root) {
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const boot = read(BOOT);
  const theme = read(THEME);
  const problems = [];

  const bootRules = lowPowerRules(boot);
  const tsRules = lowPowerRules(read(DEVICE_PERF));
  for (const key of Object.keys(bootRules)) {
    if (bootRules[key] === null || bootRules[key] === false || bootRules[key] !== tsRules[key]) {
      problems.push(`${BOOT} low-power rule "${key}" (${bootRules[key]}) must match isLowPowerDevice() in ${DEVICE_PERF} (${tsRules[key]})`);
    }
  }

  for (const constant of ["THEME_STORAGE_KEY", "COLOR_MODE_STORAGE_KEY"]) {
    const key = theme.match(new RegExp(`const ${constant} = "([^"]+)"`))?.[1];
    if (!key) problems.push(`${THEME} no longer declares ${constant}`);
    else if (!boot.includes(`readStorage("${key}")`)) problems.push(`${BOOT} must read "${key}" (${constant} in ${THEME})`);
  }

  const themeDefault = theme.match(/const DEFAULT_COLOR_MODE: ColorMode = "(light|dark|system)";/)?.[1];
  if (!themeDefault) problems.push(`${THEME} no longer declares DEFAULT_COLOR_MODE`);
  else {
    const mirrors = [
      [BOOT, `readStorage("stella-color-mode") || "${themeDefault}"`],
      [LAUNCH_FRAME, `state["stella-color-mode"] ?? "${themeDefault}"`],
      [WEB_CHAT, `localStorage.getItem("stella-color-mode") || "${themeDefault}"`],
    ];
    for (const [file, expected] of mirrors) {
      if (!read(file).includes(expected)) problems.push(`${file} must fall back to the unset color mode "${themeDefault}" (DEFAULT_COLOR_MODE in ${THEME}): expected ${expected}`);
    }
  }
  return problems;
}
