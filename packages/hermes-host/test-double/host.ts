import "./install";
import { readFileSync } from "node:fs";

(0, eval)(readFileSync(new URL("../boot/linker.js", import.meta.url), "utf8"));
(globalThis as unknown as { __stellaLinker: { bootKernel(json: string): unknown } }).__stellaLinker.bootKernel(globalThis.__stellaNative.transpile!.kernel());
