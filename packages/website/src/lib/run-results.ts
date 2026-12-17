export type RunImage = { src: string; label: string; w: number; h: number };

export type RunResult = {
  prompt: string;
  before?: RunImage;
  after?: RunImage[];
  file?: { name: string; href: string; excerpt: string[] };
  note: string;
  links?: { label: string; href: string }[];
};

/** Words around a real run; translated pages pass their own. */
export const RUN_RESULT_LABELS = {
  title: "What it left you.",
  exactAsk: "The exact ask",
  openFile: "Open the whole file",
};

export type RunResultLabels = typeof RUN_RESULT_LABELS;

export const RUN_RESULTS = {
  autocropper: {
    prompt:
      "Make me a desktop App that splits a flatbed scan into straightened photos. I want to pick a scan, preview the individual prints it finds, and save them as Reunion-01, Reunion-02, and so on without changing the original. My sample is Reunion Scan.jpg in Documents → Lake Reunion. Leave the App open for me to use; don’t export the photos for me.",
    before: { src: "/proof/autocropper/scan.jpg", label: "Reunion Scan.jpg", w: 192, h: 150 },
    after: [
      { src: "/proof/autocropper/reunion-01.jpg", label: "Reunion-01.jpg", w: 190, h: 130 },
      { src: "/proof/autocropper/reunion-02.jpg", label: "Reunion-02.jpg", w: 190, h: 130 },
      { src: "/proof/autocropper/reunion-03.jpg", label: "Reunion-03.jpg", w: 190, h: 130 },
      { src: "/proof/autocropper/reunion-04.jpg", label: "Reunion-04.jpg", w: 190, h: 130 },
    ],
    note: "The folder after the run: one sample scan in, four straightened photos out, saved by the app Stella made. The original scan was left unchanged.",
    links: [{ label: "AutoCropper", href: "https://www.autocropper.io/" }],
  },
  "sims-4-mods": {
    prompt:
      "My Sims 4 Mods folder is a mess and the game takes ages to load. Find the duplicate CC and anything that won't load where it is, fix it, and send the extra copies to the Trash. Leave me a list of what you changed.",
    file: {
      name: "Mods cleanup 2026-12-03.txt",
      href: "/proof/sims-4-mods-cleanup.txt",
      excerpt: [
        "Before: 45 files (incl. 1 zip). After: 38 files, no duplicates, everything in a place the game loads.",
        "Everything removed went to the desktop Trash (restorable from there). Nothing was permanently deleted.",
        "",
        "1. DUPLICATE CC — extra copy sent to Trash (byte-for-byte identical files)",
        "Kept (stays where it is)                    ->  Sent to Trash",
        "Hair/wavy_bob_hair_v2.package               ->  Downloads Nov/wavy_bob_hair_v2.package",
        "Hair/messy_bun_f.package                    ->  Hair/messy_bun_f (2).package",
        "Clothes/puffer_jacket.package               ->  Clothes/puffer_jacket_FINAL.package",
        "…",
        "",
        "2. MODS THE GAME WASN'T LOADING — moved to where it will",
        "Scripts/Better Autonomy/Better Autonomy v3/better_autonomy.ts4script  ->  Scripts/better_autonomy.ts4script",
        "cozy_kitchen_set.zip was unpacked into Build Buy/cozy_kitchen_set/",
      ],
    },
    note: "A real run in Stella on a test Mods folder (45 files made for the test). Every line above is from the list Stella left beside the folder; the nine extra copies and the old zip are in the Trash, ready to restore.",
  },
  "stardew-mods": {
    prompt: "Half my Stardew mods stopped working after the update. Fix them.",
    file: {
      name: "README.txt",
      href: "/proof/stardew-mods-removed-readme.txt",
      excerpt: [
        "Moved here by Stella on 2026-12-03 while fixing mods (SMAPI only reads the Mods folder, so nothing here loads).",
        "- \"[CP] Cozy Farmhouse Interiors (old 1.3.0 duplicate)\"  was  Mods/[CP] Cozy Farmhouse Interiors",
        "  (an older copy of the same mod as \"[CP] Cozy Farmhouse Interiors 1.4.0\"; two copies with the same ID make SMAPI skip both)",
        "- \"[CP] Autumn Trees 1.2.zip\"  was  Mods/[CP] Autumn Trees 1.2.zip",
        "  (SMAPI can't load zipped mods; it was extracted to Mods/[CP] Autumn Trees)",
        "To undo: move these back into Mods and delete Mods/[CP] Autumn Trees.",
      ],
    },
    note: "A real run in Stella on a test Mods folder (five content packs made for the test, with no game installed). Stella fixed the two mods that couldn't load, left the two working ones alone, put what it took out in a folder named Mods (removed 2026-12-03) with this README, and said it couldn't launch the game to check because the game, SMAPI and Content Patcher weren't on that computer.",
  },
  "pc-slow": {
    prompt: "My computer feels slow. Find what is slowing it down and fix what is safe to fix, one step at a time.",
    file: {
      name: "photosync.desktop",
      href: "/proof/photosync-autostart.txt",
      excerpt: [
        "[Desktop Entry]",
        "Type=Application",
        "Name=PhotoSync",
        "Comment=Keep your photo library in sync",
        "Exec=/home/alex/.local/share/PhotoSync/photosync --background",
        "X-GNOME-Autostart-enabled=false",
        "Hidden=true",
      ],
    },
    note: "A real run in Stella with Claude Opus, on a Linux test computer. We set up the problem first: PhotoSync, a made-up photo-sync app, stuck re-scanning in a loop on 4 CPU cores and starting at every login. Stella found it and stopped it, then asked before touching login items. We picked its suggestion, and it added the last two lines above. To undo, delete those two lines.",
  },
  "decompile-exe": {
    prompt: "Turn a program on this computer back into readable code and explain what it does. Ask me which file first.",
    file: {
      name: "RotaCalc/source/src/Program.cs",
      href: "/proof/rotacalc-recovered-Program.cs.txt",
      excerpt: [
        "// Overtime: the part of this shift that takes the running total (over the whole",
        "// file) past the OvertimeAfter threshold.",
        "decimal hoursBefore = totalHours;",
        "totalHours += hours;",
        "decimal overtimeHours = Math.Max(0m, totalHours - Math.Max(hoursBefore, settings.OvertimeAfter));",
        "decimal regularHours = hours - overtimeHours;",
        "",
        "decimal pay = regularHours * rate",
        "            + overtimeHours * rate * OvertimeMultiplier",
        "            + nightHours * rate * NightPremium;",
      ],
    },
    note: "A real run in Stella with Claude Opus, on a Linux test computer. RotaCalc.exe is an 8 KB .NET pay calculator we wrote and built for the test; Stella never saw its source. When it asked which file, we said: “RotaCalc.exe in my Downloads. I want readable code I can build again.” It wrote the code back as a project in a new source folder beside the EXE, left the EXE untouched, and listed three quirks it kept. We compiled our original code and Stella’s side by side: the same output on all 900 test runs. To undo, delete the source folder.",
  },
  "qbittorrent-speed": {
    prompt: "Check my qBittorrent settings and fix whatever is slowing my downloads.",
    file: {
      name: "qBittorrent.conf",
      href: "/proof/qbittorrent-limits-removed.txt",
      excerpt: [
        "- Session\\GlobalDLSpeedLimit=150",
        "+ Session\\GlobalDLSpeedLimit=0",
        "- Session\\UseAlternativeGlobalSpeedLimit=true",
        "+ Session\\UseAlternativeGlobalSpeedLimit=false",
        "- Session\\BandwidthSchedulerEnabled=true",
        "+ Session\\BandwidthSchedulerEnabled=false",
        "",
        "Debian torrent: download_rate_limit 49152 -> -1 (48 KiB/s -> no limit)",
      ],
    },
    note: "A real run in Stella with Claude Opus, on a Linux test computer. We set up the problem first: qBittorrent 5.3.1 downloading the Debian 13.8 installer (a legal torrent), with a 150 KB/s overall cap, a 48 KB/s cap on the torrent, and slow mode scheduled on all day. qBittorrent ran in its own network sandbox that allows outgoing connections only, which Stella noticed and left alone. Stella backed up both settings files, removed the three limits and restarted qBittorrent. The download went from about 50 KB/s to about 10 MB/s and finished. qBittorrent closed when the task ended, and Stella said so. To undo, put the .bak copies back.",
  },
} satisfies Record<string, RunResult>;

export type RunResultId = keyof typeof RUN_RESULTS;

export function runResultMarkdown(id: RunResultId, heading = "##"): string {
  const run: RunResult = RUN_RESULTS[id];
  const lines = [`${heading} A real run`, "", `Asked, word for word: “${run.prompt}”`, ""];
  if (run.before && run.after?.length) {
    lines.push(`In: ${run.before.label}. Out: ${run.after.map((i) => i.label).join(", ")}.`, "");
  }
  if (run.file) {
    lines.push(`From ${run.file.name} (the whole file: https://stella.sh${run.file.href}):`, "", "```", ...run.file.excerpt, "```", "");
  }
  lines.push(run.note);
  if (run.links?.length) lines.push("", run.links.map((l) => `[${l.label}](${l.href})`).join(" · "));
  return lines.join("\n");
}
