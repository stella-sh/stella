import { existsSync, readlinkSync, statSync } from "node:fs";
import path from "node:path";

// On macOS /usr/bin/cc, clang and gcc always exist: they are xcrun shims, and running one without the Command Line
// Tools or Xcode opens the "install developer tools" dialog. Use them only when the developer folder they would run
// from holds a compiler.
const macDeveloperToolsInstalled = (): boolean => {
  const selected = process.env.DEVELOPER_DIR?.trim() || (() => {
    try {
      const link = readlinkSync("/var/db/xcode_select_link");
      return path.resolve("/var/db", link);
    } catch {
      return undefined;
    }
  })();
  const developerDirs = selected
    ? [selected]
    : ["/Applications/Xcode.app/Contents/Developer", "/Library/Developer/CommandLineTools"];
  return developerDirs.some(
    (dir) =>
      existsSync(path.join(dir, "usr", "bin", "clang")) ||
      existsSync(path.join(dir, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "clang")),
  );
};

let cached: string | null | undefined;

/** A C compiler to build Stella's small native helpers with, or `null` (Windows, none installed). */
export const findNativeCCompiler = (): string | null => {
  if (cached !== undefined) return cached;
  cached = null;
  if (process.platform === "win32") return cached;
  if (process.platform === "darwin" && !macDeveloperToolsInstalled()) return cached;
  for (const candidate of ["/usr/bin/cc", "/usr/bin/clang", "/usr/bin/gcc"]) {
    try {
      if (statSync(candidate).isFile()) {
        cached = candidate;
        break;
      }
    } catch {}
  }
  return cached;
};
