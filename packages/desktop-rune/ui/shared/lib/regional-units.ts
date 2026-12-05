import { spawnSync } from "node:child_process";

const MILE_REGIONS = new Set(["US", "GB", "LR", "MM"]);

let resolved: boolean | null = null;

const read = (cmd: string, args: string[]): string => {
  try {
    return spawnSync(cmd, args, { encoding: "utf8", env: process.env, timeout: 1500 }).stdout?.trim() ?? "";
  } catch {
    return "";
  }
};

export const regionOfLocale = (tag: string | null | undefined): string | undefined => {
  if (!tag) return undefined;
  const override = tag.match(/@.*\brg=([a-z]{2})/i)?.[1];
  if (override) return override.toUpperCase();
  const clean = tag.split(/[.@]/)[0]!.replace(/_/g, "-");
  if (!clean || clean === "C" || clean === "POSIX") return undefined;
  try {
    return new Intl.Locale(clean).maximize().region;
  } catch {
    return undefined;
  }
};

/** macOS: the Region the user picked, and the metric switch (`AppleMetricUnits`) when they turned it from the region's default. */
const macMiles = (): boolean | null => {
  const region = regionOfLocale(read("defaults", ["read", "-g", "AppleLocale"]));
  const metric = read("defaults", ["read", "-g", "AppleMetricUnits"]);
  if (metric === "0") return true;
  // Britain measures in metric but signs its roads in miles.
  if (metric === "1") return region === "GB";
  return region ? MILE_REGIONS.has(region) : null;
};

/** Windows: the regional format and its measurement system (`iMeasure` 1 is U.S.). */
const windowsMiles = (): boolean | null => {
  const key = "HKCU\\Control Panel\\International";
  const value = (name: string) => read("reg", ["query", key, "/v", name]).match(new RegExp(`${name}\\s+REG_SZ\\s+(\\S+)`))?.[1];
  const region = regionOfLocale(value("LocaleName"));
  const measure = value("iMeasure");
  if (measure === "1") return true;
  if (measure === "0") return region === "GB";
  return region ? MILE_REGIONS.has(region) : null;
};

/** Linux: the locale that governs measurement, then the general one. */
const linuxMiles = (): boolean | null => {
  const env = process.env;
  const region = [env.LC_ALL, env.LC_MEASUREMENT, env.LANG].map(regionOfLocale).find(Boolean);
  return region ? MILE_REGIONS.has(region) : null;
};

export function regionUsesMiles(): boolean {
  if (resolved !== null) return resolved;
  const answer = process.platform === "darwin" ? macMiles() : process.platform === "win32" ? windowsMiles() : linuxMiles();
  return (resolved = answer ?? false);
}