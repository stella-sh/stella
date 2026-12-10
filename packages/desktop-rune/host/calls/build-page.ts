// Prints the call page (page/main.ts) built into one script. Run only as a child of buildCallPage() (build.ts), never imported: the host bundle can't hold its top-level await.

import { join } from "node:path";

const result = await Bun.build({ entrypoints: [join(import.meta.dir, "page/main.ts")], target: "browser", format: "iife", minify: true });
if (!result.success) {
  process.stderr.write(result.logs.map(String).join("\n"));
  process.exit(1);
}
process.stdout.write(await result.outputs[0]!.text());
