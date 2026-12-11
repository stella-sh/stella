// The short digest the setup pass sends to the person's own AI: what's on this computer, gathered in a moment
// without opening documents. Read: AI notes and recent chat titles (Claude Code, Codex, Antigravity, Cursor), installed
// apps, project folders and their README headings, and the names in Desktop, Documents and Downloads. Never read:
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

const desktopEntryName = (text: string): string | null => {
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
  return text.match(/^Name\s*=\s*(.+)$/mu)?.[1]?.trim() ?? null;
};

async function installedApps(home: string): Promise<string[]> {
  const names = new Set<string>();
  if (process.platform === "darwin") {
    for (const dir of [
      "/Applications",
      path.join(home, "Applications"),
      "/Applications/Setapp",
    ]) {
      for (const entry of await entries(dir))
        if (entry.name.endsWith(".app")) names.add(entry.name.slice(0, -4));
    }
  } else if (process.platform === "win32") {
    const roots = [
      path.join(
        process.env.ProgramData ?? "C:\\ProgramData",
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      ),
      path.join(
        process.env.APPDATA ?? path.join(home, "AppData", "Roaming"),
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      ),
    ];
    const walk = async (dir: string, depth: number) => {
      for (const entry of await entries(dir)) {
        if (entry.isDirectory() && depth < 2)
          await walk(path.join(dir, entry.name), depth + 1);
        else if (entry.name.toLowerCase().endsWith(".lnk"))
          names.add(entry.name.slice(0, -4));
      }
    };
    for (const root of roots) await walk(root, 0);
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
    for (const dir of dirs) {
      for (const entry of (await entries(dir))
        .filter((item) => item.name.endsWith(".desktop"))
        .slice(0, 400)) {
        const name = desktopEntryName(
          (await readText(path.join(dir, entry.name), 6_000)) ?? "",
        );
        if (name) names.add(name);
      }
    }
  }
  return [...names]
    .filter((name) => !NOISE_APPS.test(name) && visibleName(name))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 150);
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
      ? [{ title: "Installed apps", lines: [apps.join(", ")] }]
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
