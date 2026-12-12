import { readFileSync } from "node:fs";
import path from "node:path";

const APP = "packages/node-shared/preferences/telemetry-opt-in-region.ts";
const LEGACY_ZONE_ALIASES = ["Canada/Eastern", "Atlantic/Jan_Mayen"];

const strings = (text) => [...text.matchAll(/L?"([^"]+)"/g)].map((match) => match[1]);
const block = (source, pattern) => source.match(pattern)?.[1];
const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

export async function check(root) {
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const app = read(APP);
  const countries = strings(block(app, /const OPT_IN_COUNTRIES = new Set\(\[([\s\S]*?)\]\)/) ?? "");
  const zones = strings((block(app, /const OPT_IN_TIME_ZONES = new Set\(\[([\s\S]*?)\]\)/) ?? "").replace(/\/\/.*$/gm, ""));
  if (!countries.length || !zones.length) return [`${APP}: OPT_IN_COUNTRIES or OPT_IN_TIME_ZONES not found`];

  const setup = read("launcher/supervisor/src/setup.rs");
  const launchers = {
    "launcher/supervisor/src/setup.rs": {
      countries: block(setup, /pub const OPT_IN_COUNTRIES: &\[&str\] = &\[([\s\S]*?)\];/),
      zones: block(setup, /pub const OPT_IN_TIME_ZONES: &\[&str\] = &\[([\s\S]*?)\];/),
    },
  };
  const problems = [];
  for (const [file, lists] of Object.entries(launchers)) {
    if (lists.countries === undefined || !sameSet(strings(lists.countries), countries)) {
      problems.push(`${file}: its opt-in countries must be ${APP}'s OPT_IN_COUNTRIES`);
    }
    if ("zones" in lists && (lists.zones === undefined || !sameSet(strings(lists.zones), [...zones, ...LEGACY_ZONE_ALIASES]))) {
      problems.push(`${file}: its opt-in time zones must be ${APP}'s OPT_IN_TIME_ZONES plus ${LEGACY_ZONE_ALIASES.join(", ")}`);
    }
  }
  return problems;
}