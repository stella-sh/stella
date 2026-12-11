// The short digest the setup pass sends to the person's own AI: what's on this computer, gathered in a moment
// without opening documents. Read: AI notes and recent chat titles (Claude Code, Codex, Antigravity, Cursor), installed
// apps the person has opened, project folders and their README headings, and the names in Desktop, Documents and Downloads. Never read:
// Pictures, Music, mail, messages, browser data, keychains, or the inside of any document. Secrets are masked and
// names that look private (taxes, bank, passwords, IDs, medical) are left out.
import { existsSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { redactMemoryText } from "@stella/node-shared/memory/redaction.js";
import type { PersonalSetupFound } from "@stella/contracts/personal-setup";

const DIGEST_MAX_CHARS = 15_000;
const PRIVATE_NAME =
  /(secret|passw|token|credential|\.env|\bkeys?\b|wallet|seed.?phrase|\btax|w-?2\b|1099|bank|statement|payslip|salary|passport|licen[cs]e.?scan|\bssn\b|social.?security|medical|diagnos|prescription|therapy|\bid.?card|private|nsfw)/iu;
const PROJECT_ROOTS = [
  "projects",
  "Projects",
  "code",
  "Code",
  "dev",
  "Dev",
  "src",
  "repos",
  "Repos",
  "workspace",
  "workspaces",
  "GitHub",
  "github",
  "git",
  "Developer",
  "Sites",
];
const SKIP_HOME = new Set([
  "Desktop",
  "Documents",
  "Downloads",
  "Music",
  "Pictures",
  "Videos",
  "Movies",
  "Public",
  "Templates",
  "Library",
  "Applications",
  "snap",
  "go",
  "node_modules",
  "OneDrive",
  "Dropbox",
  "Google Drive",
  "iCloud Drive",
  "AppData",
  "Favorites",
  "Links",
  "Saved Games",
  "Searches",
  "Contacts",
  "3D Objects",
]);
const USER_FOLDERS = ["Desktop", "Documents", "Downloads"];
const NOISE_APPS =
  /^(uninstall|readme|help|license|release notes|website|manual|documentation|about|settings|system|sound|network|display|bluetooth|printers?|users?|terminal|xterm|files|file manager|software|update|htop|vim|nano|less|qt\d? .*|.*\b(?:daemon|helper|service|agent|setup|installer|crash.?reporter)\b.*)$/iu;

/** What every desktop opens files with: says nothing about the person. */
const PLAIN_TOOLS =
  /^(?:(?:document|image|pdf|photo|picture)s? viewer|media player|video player|music player|text editor|calculator|archive manager|screenshot|camera|clock|calendar|contacts|maps|weather|characters|fonts|logs|disks?|disk usage.*|remote viewer|stella)$/iu;

type Section = { title: string; lines: string[] };

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const safe = (text: string) =>
  redactMemoryText(text).replace(/[\w.+-]+@[\w-]+\.[\w.]+/gu, "[email]");

const readText = async (file: string, max: number): Promise<string | null> => {
  try {
    const info = await stat(file);
    if (!info.isFile()) return null;
    if (info.size <= max * 2)
      return (await readFile(file, "utf8")).slice(0, max);
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(max);
      const { bytesRead } = await handle.read(buffer, 0, max, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
};

/** The last `max` bytes of a file, whole lines only. */
const readTail = async (file: string, max: number): Promise<string[]> => {
  try {
    const info = await stat(file);
    if (!info.isFile()) return [];
    const handle = await open(file, "r");
    try {
      const length = Math.min(max, info.size);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, info.size - length);
      const lines = buffer.toString("utf8").split("\n");
      if (length < info.size) lines.shift();
      return lines.filter((line) => line.trim());
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
};

const entries = async (dir: string) => {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

const byNewest = async (dir: string, names: string[]): Promise<string[]> => {
  const dated = await Promise.all(
    names.map(async (name) => {
      try {
        return { name, at: (await stat(path.join(dir, name))).mtimeMs };
      } catch {
        return { name, at: 0 };
      }
    }),
  );
  return dated.sort((a, b) => b.at - a.at).map((entry) => entry.name);
};

const visibleName = (name: string) =>
  !name.startsWith(".") && !name.startsWith("$") && !PRIVATE_NAME.test(name);

const jsonLines = (lines: string[]): Record<string, unknown>[] =>
  lines.flatMap((line) => {
    try {
      const value = JSON.parse(line) as unknown;
      return value && typeof value === "object"
        ? [value as Record<string, unknown>]
        : [];
    } catch {
      return [];
    }
  });

async function claudeSection(
  home: string,
): Promise<{ section: Section | null; count: number }> {
  const root = path.join(home, ".claude");
  if (!existsSync(root)) return { section: null, count: 0 };
  const lines: string[] = [];
  let count = 0;
  const instructions = await readText(path.join(root, "CLAUDE.md"), 1_500);
  if (instructions?.trim()) {
    lines.push(
      `Their instructions to Claude Code (CLAUDE.md): ${clip(instructions, 1_400)}`,
    );
    count += 1;
  }
  const projects = path.join(root, "projects");
  for (const entry of (await entries(projects))
    .filter((item) => item.isDirectory())
    .slice(0, 40)) {
    const memory = await readText(
      path.join(projects, entry.name, "memory", "MEMORY.md"),
      700,
    );
    if (memory?.trim() && lines.length < 6) {
      lines.push(`Claude's notes for a project: ${clip(memory, 600)}`);
      count += 1;
    }
  }
  const history = jsonLines(
    await readTail(path.join(root, "history.jsonl"), 160_000),
  ).slice(-60);
  const places = new Map<string, number>();
  const asked: string[] = [];
  for (const item of history) {
    const project =
      typeof item.project === "string" ? path.basename(item.project) : "";
    if (project && project !== path.basename(home))
      places.set(project, (places.get(project) ?? 0) + 1);
    const display = typeof item.display === "string" ? item.display : "";
    if (display && !display.startsWith("/")) asked.push(clip(display, 140));
  }
  count += history.length;
  if (places.size)
    lines.push(
      `Projects they use Claude Code in: ${[...places.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name]) => name)
        .slice(0, 12)
        .join(", ")}`,
    );
  if (asked.length)
    lines.push(
      `Recent things they asked Claude Code (newest last):\n${asked
        .slice(-30)
        .map((line) => `  - ${line}`)
        .join("\n")}`,
    );
  const desktopConfig = [
    path.join(
      home,
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    ),
    path.join(home, ".config", "Claude", "claude_desktop_config.json"),
    path.join(
      process.env.APPDATA ?? path.join(home, "AppData", "Roaming"),
      "Claude",
      "claude_desktop_config.json",
    ),
  ];
  for (const file of desktopConfig) {
    const raw = await readText(file, 20_000);
    if (!raw) continue;
    try {
      const servers = Object.keys(
        (JSON.parse(raw) as { mcpServers?: Record<string, unknown> })
          .mcpServers ?? {},
      );
      if (servers.length)
        lines.push(
          `Claude desktop app connectors: ${servers.slice(0, 15).join(", ")}`,
        );
    } catch {
      // Not JSON.
    }
    break;
  }
  return {
    section: lines.length ? { title: "Claude Code / Claude", lines } : null,
    count,
  };
}

async function codexSection(
  home: string,
): Promise<{ section: Section | null; count: number }> {
  const root = path.join(home, ".codex");
  if (!existsSync(root)) return { section: null, count: 0 };
  const lines: string[] = [];
  let count = 0;
  const agents = await readText(path.join(root, "AGENTS.md"), 1_200);
  if (agents?.trim()) {
    lines.push(
      `Their instructions to Codex (AGENTS.md): ${clip(agents, 1_100)}`,
    );
    count += 1;
  }
  for (const file of [
    "memories_v2/memory_summary.md",
    "memories/memory_summary.md",
    "memories/MEMORY.md",
  ]) {
    const summary = await readText(path.join(root, file), 1_500);
    if (summary?.trim()) {
      lines.push(`Codex's memory of them: ${clip(summary, 1_400)}`);
      count += 1;
      break;
    }
  }
  const threads = jsonLines(
    await readTail(path.join(root, "session_index.jsonl"), 40_000),
  )
    .map((item) =>
      typeof item.thread_name === "string" ? clip(item.thread_name, 100) : "",
    )
    .filter(Boolean)
    .slice(-30);
  count += threads.length;
  if (threads.length) lines.push(`Recent Codex chats: ${threads.join("; ")}`);
  return {
    section: lines.length ? { title: "ChatGPT Codex", lines } : null,
    count,
  };
}

async function geminiSection(
  home: string,
): Promise<{ section: Section | null; count: number }> {
  const file = path.join(
    home,
    ".gemini",
    "antigravity-cli",
    "conversation_summaries.db",
  );
  if (!existsSync(file)) return { section: null, count: 0 };
  try {
    const { DatabaseSync } =
      (await import("node:sqlite")) as typeof import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT title, workspace_uris FROM conversation_summaries WHERE nesting_depth = 0 AND title != '' ORDER BY last_modified_time DESC LIMIT 30",
        )
        .all() as Array<{ title?: unknown; workspace_uris?: unknown }>;
      const titles = rows
        .map((row) =>
          typeof row.title === "string" ? clip(row.title, 100) : "",
        )
        .filter(Boolean);
      const places = new Set(
        rows
          .map((row) =>
            typeof row.workspace_uris === "string"
              ? (row.workspace_uris.split(/[,\s]/u)[0] ?? "")
              : "",
          )
          .map((uri) => path.basename(uri.replace(/^file:\/\//u, "")))
          .filter((name) => name && name !== path.basename(home)),
      );
      const lines = [
        ...(titles.length
          ? [`Recent Gemini (Antigravity) chats: ${titles.join("; ")}`]
          : []),
        ...(places.size
          ? [
              `Folders they used Gemini in: ${[...places].slice(0, 10).join(", ")}`,
            ]
          : []),
      ];
      return {
        section: lines.length ? { title: "Gemini / Antigravity", lines } : null,
        count: titles.length,
      };
    } finally {
      db.close();
    }
  } catch {
    return { section: null, count: 0 };
  }
}

async function cursorSection(
  home: string,
): Promise<{ section: Section | null; count: number }> {
  const raw = await readText(path.join(home, ".cursor", "mcp.json"), 20_000);
  if (!raw) return { section: null, count: 0 };
  try {
    const servers = Object.keys(
      (JSON.parse(raw) as { mcpServers?: Record<string, unknown> })
        .mcpServers ?? {},
    );
    return servers.length
      ? {
          section: {
            title: "Cursor",
            lines: [`Cursor connectors: ${servers.slice(0, 15).join(", ")}`],
          },
          count: 1,
        }
      : { section: null, count: 0 };
  } catch {
    return { section: null, count: 0 };
  }
}

/** Letters and digits only, lowercased: "OBS Studio", "obs-studio" and "com.obsproject.Studio" compare by this. */
const appKey = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/gu, "");
/** Launcher words that name how an app starts, not the app. */
const LAUNCHER_KEYS = new Set([
  "env",
  "sh",
  "bash",
  "flatpak",
  "snap",
  "run",
  "bin",
  "usr",
  "opt",
  "app",
  "apps",
  "java",
  "python",
  "python3",
  "electron",
  "wine",
  "gtklaunch",
  "uwsmapp",
  "uwsm",
  "setsid",
  "exec",
]);
/** An app counts as used once it has opened in the last year: what someone does now, not what they tried once. */
const USED_WITHIN_MS = 365 * 86_400_000;

type AppCandidate = { name: string; keys: string[] };

const candidateKeys = (values: (string | undefined)[]) => [
  ...new Set(
    values
      .map((value) => appKey(value ?? ""))
      .filter((key) => key.length >= 3 && !LAUNCHER_KEYS.has(key)),
  ),
];

/** A data folder (or file) named for the app: exact, or the app's name followed by more ("kdenlive" -> "kdenliverc"). */
const keyMatches = (key: string, trace: string) =>
  trace === key ||
  (key.length >= 5 && trace.startsWith(key)) ||
  (trace.length >= 5 && key.startsWith(trace));

const desktopEntry = (file: string, text: string): AppCandidate | null => {
  if (/^NoDisplay\s*=\s*true/mu.test(text) || /^Hidden\s*=\s*true/mu.test(text))
    return null;
  if (/^Type\s*=\s*(?!Application)/mu.test(text)) return null;
  // Settings panels, system tools and terminal programs say nothing about what someone does.
  if (
    /^Terminal\s*=\s*true/mu.test(text) ||
    /^Categories\s*=.*\b(?:System|Settings|HardwareSettings|PackageManager|ConsoleOnly)\b/mu.test(
      text,
    )
  )
    return null;
  const name = text.match(/^Name\s*=\s*(.+)$/mu)?.[1]?.trim();
  if (!name) return null;
  const execLine = text.match(/^Exec\s*=\s*(.+)$/mu)?.[1] ?? "";
  // A web app opens a site in the browser: the browser's own folder says nothing about the site, so it counts only by name.
  const webApp = /https?:\/\//u.test(execLine) || /webapp/iu.test(execLine);
  const exec = (webApp ? "" : execLine)
    .split(/\s+/u)
    .filter(
      (part) =>
        part &&
        !part.startsWith("-") &&
        !part.startsWith("%") &&
        !part.includes("="),
    );
  const program = exec
    .map((part) => path.basename(part.replace(/^"|"$/gu, "")))
    .find((part) => !LAUNCHER_KEYS.has(appKey(part)));
  return {
    name,
    keys: candidateKeys([
      name,
      program,
      text.match(/^StartupWMClass\s*=\s*(.+)$/mu)?.[1],
      path.basename(file, ".desktop"),
    ]),
  };
};

/** The names of what has a data folder in these places, each with when it last changed. */
async function traces(dirs: string[]): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  await Promise.all(
    dirs.map(async (dir) => {
      for (const entry of (await entries(dir)).slice(0, 600)) {
        const key = appKey(
          entry.name.replace(/\.(?:plist|conf|ini|json|rc)$/u, ""),
        );
        if (key.length < 3) continue;
        const at = await stat(path.join(dir, entry.name)).then(
          (info) => info.mtimeMs,
          () => 0,
        );
        if (at > (found.get(key) ?? 0)) found.set(key, at);
      }
    }),
  );
  return found;
}

/** The candidates that left a data folder somewhere in the last year: the apps this person has opened. */
const usedOnly = (
  candidates: AppCandidate[],
  found: Map<string, number>,
  now = Date.now(),
): string[] => {
  const recent = [...found]
    .filter(([, at]) => now - at <= USED_WITHIN_MS)
    .map(([trace]) => trace);
  return candidates
    .filter((app) =>
      app.keys.some((key) => recent.some((trace) => keyMatches(key, trace))),
    )
    .map((app) => app.name);
};

/** Apps the desktop's own "recently used" list says opened files: GTK and most Linux desktops keep it. */
async function recentlyUsedApps(home: string): Promise<string[]> {
  const xbel = await readText(
    path.join(home, ".local", "share", "recently-used.xbel"),
    400_000,
  );
  if (!xbel) return [];
  return [
    ...new Set(
      [...xbel.matchAll(/<bookmark:application name="([^"]+)"/gu)].map(
        (match) => match[1]!,
      ),
    ),
  ];
}

/** Spotlight's record of when each app last opened (Macs): the apps opened in the last year. */
async function macAppsUsed(dirs: string[]): Promise<Set<string> | null> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/mdfind",
      [
        ...dirs.flatMap((dir) => ["-onlyin", dir]),
        'kMDItemContentType == "com.apple.application-bundle" && kMDItemLastUsedDate >= $time.today(-365)',
      ],
      { timeout: 3_000, maxBuffer: 1_000_000 },
      (error, stdout) => {
        if (error) return resolve(null);
        resolve(
          new Set(
            stdout
              .split("\n")
              .filter(Boolean)
              .map((file) => path.basename(file, ".app")),
          ),
        );
      },
    );
  });
}

/** The program a Windows shortcut opens ("Code.exe"), read from the .lnk's stored path. */
async function shortcutProgram(file: string): Promise<string | undefined> {
  try {
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(8_192);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const bytes = buffer.subarray(0, bytesRead);
      const text = `${bytes.toString("latin1")}\n${bytes.toString("utf16le")}`;
      return text.match(/([A-Za-z0-9 ._()-]{2,60})\.exe/iu)?.[1];
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * The apps this person has actually opened, not everything that came with the computer: an app counts once it has a
 * data folder of its own touched in the last year (on Macs, once Spotlight saw it open in the last year).
 */
async function installedApps(home: string): Promise<string[]> {
  let names: string[] = [];
  if (process.platform === "darwin") {
    const dirs = [
      "/Applications",
      path.join(home, "Applications"),
      "/Applications/Setapp",
    ];
    const candidates: AppCandidate[] = [];
    for (const dir of dirs)
      for (const entry of await entries(dir))
        if (entry.name.endsWith(".app")) {
          const name = entry.name.slice(0, -4);
          candidates.push({ name, keys: candidateKeys([name]) });
        }
    const opened = await macAppsUsed(dirs);
    names = opened
      ? candidates.filter((app) => opened.has(app.name)).map((app) => app.name)
      : usedOnly(
          candidates,
          await traces([
            path.join(home, "Library", "Application Support"),
            path.join(home, "Library", "Containers"),
            path.join(home, "Library", "Preferences"),
          ]),
        );
  } else if (process.platform === "win32") {
    const roaming =
      process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    const local =
      process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    const roots = [
      path.join(
        process.env.ProgramData ?? "C:\\ProgramData",
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      ),
      path.join(roaming, "Microsoft", "Windows", "Start Menu", "Programs"),
    ];
    const candidates: AppCandidate[] = [];
    const walk = async (dir: string, depth: number) => {
      for (const entry of await entries(dir)) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < 2) await walk(file, depth + 1);
        else if (
          entry.name.toLowerCase().endsWith(".lnk") &&
          candidates.length < 400
        ) {
          const name = entry.name.slice(0, -4);
          candidates.push({
            name,
            keys: candidateKeys([name, await shortcutProgram(file)]),
          });
        }
      }
    };
    for (const root of roots) await walk(root, 0);
    names = usedOnly(
      candidates,
      await traces([
        roaming,
        local,
        path.join(local, "Programs"),
        path.join(home, "Documents"),
      ]),
    );
  } else {
    const dirs = [
      "/usr/share/applications",
      "/usr/local/share/applications",
      path.join(home, ".local", "share", "applications"),
      "/var/lib/flatpak/exports/share/applications",
      path.join(
        home,
        ".local",
        "share",
        "flatpak",
        "exports",
        "share",
        "applications",
      ),
      "/var/lib/snapd/desktop/applications",
    ];
    const candidates: AppCandidate[] = [];
    for (const dir of dirs) {
      for (const entry of (await entries(dir))
        .filter((item) => item.name.endsWith(".desktop"))
        .slice(0, 400)) {
        const app = desktopEntry(
          entry.name,
          (await readText(path.join(dir, entry.name), 6_000)) ?? "",
        );
        if (app) candidates.push(app);
      }
    }
    const found = await traces([
      home,
      path.join(home, ".config"),
      path.join(home, ".local", "share"),
      path.join(home, ".local", "state"),
      path.join(home, ".var", "app"),
      path.join(home, "snap"),
      path.join(home, ".mozilla"),
      path.join(home, ".config", "mozilla"),
    ]);
    const now = Date.now();
    for (const app of await recentlyUsedApps(home)) found.set(appKey(app), now);
    names = usedOnly(candidates, found, now);
  }
  const unique = [...new Set(names)];
  return (
    unique
      // "LibreOffice Calc" and its six siblings read as "LibreOffice".
      .filter(
        (name) =>
          !unique.some(
            (other) => other !== name && name.startsWith(`${other} `),
          ),
      )
      .filter(
        (name) =>
          !NOISE_APPS.test(name) &&
          !PLAIN_TOOLS.test(name) &&
          visibleName(name),
      )
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 150)
  );
}
async function projectsSection(
  home: string,
): Promise<{ section: Section | null; count: number }> {
  const lines: string[] = [];
  let count = 0;
  for (const root of PROJECT_ROOTS) {
    const dir = path.join(home, root);
    const children = (await entries(dir))
      .filter((entry) => entry.isDirectory() && visibleName(entry.name))
      .map((entry) => entry.name);
    if (!children.length) continue;
    const newest = (await byNewest(dir, children)).slice(0, 20);
    count += children.length;
    const described = await Promise.all(
      newest.map(async (name) => {
        const readme =
          (await readText(path.join(dir, name, "README.md"), 1_200)) ??
          (await readText(path.join(dir, name, "readme.md"), 1_200));
        const heading = readme
          ?.split("\n")
          .map((line) => line.replace(/^#+\s*/u, "").trim())
          .filter(
            (line) => line && !line.startsWith("<") && !line.startsWith("!["),
          )
          .slice(0, 2)
          .join(" — ");
        return heading ? `${name} (${clip(heading, 140)})` : name;
      }),
    );
    lines.push(
      `~/${root}: ${described.join("; ")}${children.length > newest.length ? `; and ${children.length - newest.length} more` : ""}`,
    );
  }
  const top = (await entries(home))
    .filter(
      (entry) =>
        entry.isDirectory() &&
        visibleName(entry.name) &&
        !SKIP_HOME.has(entry.name) &&
        !PROJECT_ROOTS.includes(entry.name),
    )
    .map((entry) => entry.name);
  if (top.length)
    lines.push(
      `Other folders in their home folder: ${(await byNewest(home, top)).slice(0, 25).join(", ")}`,
    );
  return {
    section: lines.length ? { title: "Projects and folders", lines } : null,
    count,
  };
}

async function userFolderSection(home: string): Promise<Section | null> {
  const lines: string[] = [];
  for (const name of USER_FOLDERS) {
    const dir = path.join(home, name);
    const items = (await entries(dir)).filter((entry) =>
      visibleName(entry.name),
    );
    if (!items.length) continue;
    const folders = items
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const files = items
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    const kinds = new Map<string, number>();
    for (const file of files) {
      const ext = path.extname(file).slice(1).toLowerCase();
      if (ext) kinds.set(ext, (kinds.get(ext) ?? 0) + 1);
    }
    const inner = await Promise.all(
      (await byNewest(dir, folders)).slice(0, 8).map(async (folder) => {
        const children = (await entries(path.join(dir, folder)))
          .filter((entry) => visibleName(entry.name))
          .map((entry) => entry.name);
        return children.length
          ? `${folder}/ (${children.slice(0, 6).join(", ")}${children.length > 6 ? ", …" : ""})`
          : `${folder}/`;
      }),
    );
    const recent = (await byNewest(dir, files)).slice(0, 12);
    const parts = [
      inner.length ? `folders ${inner.join("; ")}` : "",
      kinds.size
        ? `file types ${[...kinds.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([ext, n]) => `${n} .${ext}`)
            .join(", ")}`
        : "",
      recent.length ? `newest files ${recent.join(", ")}` : "",
    ].filter(Boolean);
    lines.push(`${name}: ${parts.join(" | ")}`);
  }
  return lines.length
    ? { title: "Desktop, Documents and Downloads (names only)", lines }
    : null;
}

const NOTABLE =
  /figma|blender|davinci|premiere|after effects|final cut|logic|ableton|fl studio|reaper|obs|photoshop|illustrator|lightroom|affinity|krita|gimp|inkscape|unity|unreal|godot|steam|minecraft|curseforge|epic|battle\.net|obsidian|notion|rstudio|jupyter|tableau|excel|word|powerpoint|quickbooks|xero|tradingview|metatrader|visual studio|vs ?code|cursor|xcode|android studio|intellij|pycharm|docker|postman|zoom|slack|discord|spotify|kindle|calibre|anki|zotero|sketchup|autocad|fusion|solidworks|kicad|arduino|cubase|garageband|imovie|capcut|audacity|handbrake|vlc|plex|qbittorrent|sims|roblox|league|valorant|wow/iu;

export type PersonalSetupDigest = { text: string; found: PersonalSetupFound };

export async function collectPersonalSetupDigest(
  home = os.homedir(),
): Promise<PersonalSetupDigest> {
  const started = performance.now();
  const [claude, codex, gemini, cursor, projects, apps, folders] =
    await Promise.all([
      claudeSection(home),
      codexSection(home),
      geminiSection(home),
      cursorSection(home),
      projectsSection(home),
      installedApps(home),
      userFolderSection(home),
    ]);
  const gitName = (await readText(path.join(home, ".gitconfig"), 4_000))
    ?.match(/^\s*name\s*=\s*(.+)$/mu)?.[1]
    ?.trim();
  const sections: Section[] = [
    ...[claude, codex, gemini, cursor].flatMap((part) =>
      part.section ? [part.section] : [],
    ),
    ...(projects.section ? [projects.section] : []),
    ...(apps.length
      ? [
          {
            title: "Apps this person has opened in the last year",
            lines: [apps.join(", ")],
          },
        ]
      : []),
    ...(folders ? [folders] : []),
    {
      title: "This computer",
      lines: [
        `${process.platform === "darwin" ? "Mac" : process.platform === "win32" ? "Windows PC" : "Linux PC"}${gitName ? `; git name ${gitName}` : ""}`,
      ],
    },
  ];
  let text = "";
  for (const section of sections) {
    const block = `## ${section.title}\n${section.lines.join("\n")}\n\n`;
    if (text.length + block.length > DIGEST_MAX_CHARS) {
      text += block.slice(0, Math.max(0, DIGEST_MAX_CHARS - text.length));
      break;
    }
    text += block;
  }
  text = safe(text);
  const aiChats = claude.count + codex.count + gemini.count + cursor.count;
  const notable = apps.filter((name) => NOTABLE.test(name));
  return {
    text,
    found: {
      aiChats,
      projects: projects.count,
      apps: (notable.length ? notable : apps).slice(0, 4),
      anything:
        aiChats > 0 ||
        projects.count > 0 ||
        apps.length > 0 ||
        folders !== null,
      ms: Math.round(performance.now() - started),
    },
  };
}

/** Whether this computer has AI chats or notes the setup can read (a quick look, for the card's first line). */
export const hasLocalAiHistory = (home = os.homedir()): boolean =>
  [
    path.join(home, ".claude", "history.jsonl"),
    path.join(home, ".claude", "CLAUDE.md"),
    path.join(home, ".codex", "session_index.jsonl"),
    path.join(home, ".codex", "AGENTS.md"),
    path.join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
  ].some((file) => existsSync(file));
