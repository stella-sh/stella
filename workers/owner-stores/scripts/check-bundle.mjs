// A sleeping store wakes in the time this bundle takes to load, so the size is the feature. The cloud builder's own
// bundle is about a hundred times larger and took one to four seconds.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

const LIMIT = 192 * 1024;
const dir = path.join(import.meta.dirname, "..", ".wrangler", "dry-run");
const bytes = readdirSync(dir).filter((file) => file.endsWith(".js")).reduce((sum, file) => sum + statSync(path.join(dir, file)).size, 0);
if (!bytes || bytes > LIMIT) {
  console.error(`owner-stores bundle is ${Math.round(bytes / 1024)} KB; the limit is ${LIMIT / 1024} KB. Something large is being imported by ThreadHistory or EventShelf.`);
  process.exit(1);
}
console.log(`owner-stores bundle: ${Math.round(bytes / 1024)} KB of ${LIMIT / 1024} KB.`);