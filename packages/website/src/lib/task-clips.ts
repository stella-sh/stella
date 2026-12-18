export type TaskClip = {
  id: string;
  caption: string;
  w: number;
  h: number;
  phone?: boolean;
  poster?: string;
};

/** Words around a recording; translated pages pass their own. */
export const TASK_CLIP_LABELS = {
  recording: "Screen recording: {caption}",
  play: "Play the recording",
};

export type TaskClipLabels = typeof TASK_CLIP_LABELS;

export const TASK_CLIPS = {
  files: {
    id: "receipts-to-spreadsheet",
    caption: "Eight receipt photos, turned into a spreadsheet.",
    w: 1280,
    h: 960,
    phone: true,
  },
  plan: {
    id: "connect-your-plan",
    caption: "Connect the Claude plan you already pay for, then ask.",
    w: 1280,
    h: 960,
    phone: true,
  },
  chatgptPlan: {
    id: "chatgpt-plan",
    caption: "Sign in with the ChatGPT plan you already pay for, then ask.",
    w: 1280,
    h: 960,
    phone: true,
  },
  invoiceWatch: {
    id: "invoice-watch",
    caption: "A watch that adds each new invoice PDF to a spreadsheet, every five minutes.",
    w: 1280,
    h: 960,
    phone: true,
  },
  self: {
    id: "self-modification",
    caption: "Stella changes its own app when you ask. Keep it or undo it.",
    w: 1280,
    h: 960,
    phone: true,
  },
} satisfies Record<string, TaskClip>;

export const CLIP_SETS: Record<"home" | "guide" | "compare" | "model", TaskClip[]> = {
  home: [TASK_CLIPS.files, TASK_CLIPS.plan, TASK_CLIPS.self],
  guide: [TASK_CLIPS.files, TASK_CLIPS.plan, TASK_CLIPS.self],
  compare: [TASK_CLIPS.files, TASK_CLIPS.self, TASK_CLIPS.plan],
  model: [TASK_CLIPS.files, TASK_CLIPS.self, TASK_CLIPS.plan],
};

export const GUIDE_CLIPS: Record<string, TaskClip> = {
  "reverse-engineering/decompile-exe-to-source-code": {
    id: "guide-reverse-engineering-decompile-exe-to-source-code",
    caption: "An EXE with no source, written back as C you can build and checked against the original.",
    w: 1280,
    h: 960,
    phone: true,
  },
  "torrenting/speed-up-qbittorrent": {
    id: "guide-torrenting-speed-up-qbittorrent",
    caption: "Stella with Claude, recorded on Linux. We set three caps and a schedule. The clip condenses 7½ minutes.",
    w: 1280,
    h: 960,
    phone: true,
  },
  "chats-data-exports/see-who-doesnt-follow-you-back-on-instagram": {
    id: "guide-chats-data-exports-see-who-doesnt-follow-you-back-on-instagram",
    caption: "An Instagram data download in, a file of the 27 accounts that don't follow back out, in under a minute.",
    w: 1280,
    h: 960,
    phone: true,
  },
  "reverse-engineering/extract-renpy-rpa": {
    id: "guide-reverse-engineering-extract-renpy-rpa",
    caption: "A Ren'Py game's archive, unpacked into 60 pictures and a readable script.",
    w: 1280,
    h: 960,
    phone: true,
  },
};

export const RUN_CLIPS = {
  "sims-4-mods": {
    id: "run-sims-4-mods",
    caption: "A messy Sims 4 Mods folder: nine duplicate CC files to the Trash, a buried script mod moved up, a zip unpacked, and a list of every change.",
    w: 1280,
    h: 960,
    phone: true,
  },
  "pc-slow": {
    id: "run-pc-slow",
    caption: "A test PC slowed by an app stuck in a rescan loop: found, stopped and kept from starting at login. Recorded in Stella; 2½ minutes of work cut, plus two side notes about the test computer itself.",
    w: 1280,
    h: 800,
    phone: true,
    poster: "result.jpg",
  },
  "decompile-exe": {
    id: "run-decompile-exe",
    caption: "An 8 KB .NET program with no source, turned back into C# that builds. Recorded in Stella; a few minutes of work cut.",
    w: 1280,
    h: 800,
    phone: true,
    poster: "result.jpg",
  },
  "qbittorrent-speed": {
    id: "run-qbittorrent-speed",
    caption: "qBittorrent capped at 50 KB/s by three limits we set: found, removed, and the Debian download finished at about 10 MB/s. Recorded in Stella; about 1½ minutes of work cut and the download sped up 12×.",
    w: 1280,
    h: 800,
    phone: true,
    poster: "result.jpg",
  },
} satisfies Record<string, TaskClip>;

const GUIDE_RUNS: Record<string, keyof typeof RUN_CLIPS> = {};

export const guideRun = (guide: string): keyof typeof RUN_CLIPS | undefined => GUIDE_RUNS[guide];

export const hasGuideClip = (guide: string): boolean => Boolean(GUIDE_RUNS[guide] || GUIDE_CLIPS[guide]);

export const guideClips = (guide: string): TaskClip[] => {
  const run = GUIDE_RUNS[guide];
  if (run) return [RUN_CLIPS[run]];
  const own = GUIDE_CLIPS[guide];
  return own ? [own] : CLIP_SETS.guide;
};

export const appClip = (id: string, caption: string): TaskClip => ({ id: `app-${id}`, caption, w: 1280, h: 960 });

export const clipPath = (clip: TaskClip, file: string) => `/clips/${clip.id}/${file}`;
