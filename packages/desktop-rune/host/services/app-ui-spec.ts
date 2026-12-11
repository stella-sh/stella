import { dirname, join, resolve } from "node:path";
import { UI_EXTERNALS } from "./host-modules";

const ROOT = join(import.meta.dir, "../..");

export const appUiSpec = () => {
  const entry = resolve(ROOT, process.env.STELLA_RUNE_APP ?? "ui/App.tsx");
  return {
    entry,
    dir: dirname(entry),
    tsconfig: join(ROOT, "tsconfig.build.json"),
    external: [...UI_EXTERNALS, "@stella/views/icons"],
  };
};
