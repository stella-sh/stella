import { cloudBrowserCodeSentence } from "@stella/contracts/cloud-browser";
import { BUNDLED_SKILL_FILES as HOME_SEED_SKILL_FILES } from "./bundled-skill-texts.js";
import { sha256Hex } from "./hash.js";
import type { CloudSkillCatalogEntry } from "./cloud-home-store.js";

const BUILTIN_PREFIX = "builtin-";
const encoder = new TextEncoder();

// The home-seed stella-browser skill documents the browsers on the user's computers, which the cloud doesn't have.
const CLOUD_BROWSER_SKILL = `---
name: stella-browser
description: Use Stella's cloud browser through the \`browser\` global in \`code\` to open pages, read them, click and fill, take screenshots, read network calls, and hand a sign-in to the user.
---

# Stella's cloud browser

\`\`\`js
const page = await browser.open("https://example.com");
page.title; // also page.url, page.text, page.elements
\`\`\`

${cloudBrowserCodeSentence({
  screenshots:
    "attaches the picture to this code call's result and returns { path } of a saved copy that later tool calls can read (pass path to choose where it goes)",
  handoffEnd:
    "The call keeps the code cell open until then (it can take minutes) and returns { result, message }: result is approved, canceled, expired, or failed; on approved, browser.open the site again and carry on signed in.",
})}
`;

const BUNDLED_SKILL_FILES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  ...HOME_SEED_SKILL_FILES,
  "stella-browser": { "SKILL.md": CLOUD_BROWSER_SKILL },
};

export const BUILTIN_SKILL_SLUGS: ReadonlySet<string> = new Set(Object.keys(BUNDLED_SKILL_FILES));

const contentTypeOf = (path: string): string =>
  path.endsWith(".md")
    ? "text/markdown"
    : path.endsWith(".svg")
      ? "image/svg+xml"
      : path.endsWith(".js")
        ? "text/javascript"
        : path.endsWith(".py")
          ? "text/x-python"
          : "text/plain";

let built: Promise<readonly CloudSkillCatalogEntry[]> | undefined;

export const builtinSkills = (): Promise<readonly CloudSkillCatalogEntry[]> =>
  (built ??= (async () => {
    const entries: CloudSkillCatalogEntry[] = [];
    for (const [slug, files] of Object.entries(BUNDLED_SKILL_FILES).sort(([a], [b]) => a.localeCompare(b))) {
      const skill = files["SKILL.md"];
      if (!skill) continue;
      const described = await Promise.all(
        Object.entries(files)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(async ([path, text]) => ({
            path,
            r2Key: `builtin:${slug}/${path}`,
            sha256: await sha256Hex(text),
            sizeBytes: encoder.encode(text).byteLength,
            contentType: contentTypeOf(path),
          })),
      );
      const tree = await sha256Hex(described.map((file) => `${file.path}\0${file.sha256}`).join("\n"));
      entries.push({
        skillId: `${BUILTIN_PREFIX}${slug}`,
        slug,
        name: skill.match(/^name:\s*(.+)$/mu)?.[1]?.trim() || slug,
        description: skill.match(/^description:\s*(.+)$/mu)?.[1]?.trim() ?? slug,
        source: "bundled",
        availability: "both",
        revision: 1,
        versionId: tree,
        manifestSha256: tree,
        treeSha256: tree,
        fileCount: described.length,
        totalSizeBytes: described.reduce((sum, file) => sum + file.sizeBytes, 0),
        updatedAt: 0,
        files: described,
      });
    }
    return Object.freeze(entries);
  })());

export const builtinSkillsVersion = async (): Promise<string> =>
  await sha256Hex((await builtinSkills()).map((entry) => `${entry.slug}\0${entry.versionId}`).join("\n"));

export const builtinSkillFile = (skillId: string, path: string): Uint8Array | null => {
  if (!skillId.startsWith(BUILTIN_PREFIX)) return null;
  const text = BUNDLED_SKILL_FILES[skillId.slice(BUILTIN_PREFIX.length)]?.[path];
  return text === undefined ? null : encoder.encode(text);
};
