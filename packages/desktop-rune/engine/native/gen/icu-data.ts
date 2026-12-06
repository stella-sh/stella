import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUPPORTED_LOCALES } from "../../../../contracts/locales.ts";

const datagen = process.env.ICU4X_DATAGEN ?? "icu4x-datagen";
const here = import.meta.dir;
const out = join(here, "../icu-data");
const camel = (name: string) => name.replace(/(^|_)([a-z0-9])/g, (_, __, c: string) => c.toUpperCase());
const list = (file: string) => readFileSync(join(here, file), "utf8").split("\n").filter(Boolean);
const used = list("icu-markers-used.txt");
const required = list("icu-markers-required.txt");
const families = [...SUPPORTED_LOCALES];

const run = (markers: string[], locales: string[], dir: string, extra: string[] = []) => {
  const r = Bun.spawnSync([datagen, "--format", "baked", "--markers", ...markers.map(camel), "--locales", ...locales, "--segmenter-models", "none", ...extra, "-W", "-o", dir], { stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error(`icu4x-datagen exited ${r.exitCode}`);
};

const scratch = mkdtempSync(join(tmpdir(), "icu-data-"));
run([...used, ...required], families, out);
run(required, ["@und"], scratch, ["--attribute-filter", "transliterator=/^$/"]);
for (const marker of required) cpSync(join(scratch, `${marker}.rs.data`), join(out, `${marker}.rs.data`));
rmSync(scratch, { recursive: true, force: true });