// The jobs an /ai topic page offers (stella.sh/ai/<page>): a visitor picks one, the download carries it, and the new
// install's first chat offers that exact job, ready to send (never sent by itself).
//
// A download names its page as `ai/<page>`; with a job picked it names `ai/<page>--<job>` (website download-button.tsx).
// That is still a guide-shaped id (contracts/install-source.ts INSTALL_GUIDE_PATTERN), so released desktops, install.sh,
// the download route and the telemetry worker carry and record it unchanged, and metrics can count installs per page and
// per job. The job's prompt also rides as `ask`, which released desktops already offer as the first message.
//
// Ids are stable: metrics group by them. Change a label or prompt freely; never reuse an id for a different job.

export type AiPageJob = {
  /** Stable id, lowercase letters, digits and single hyphens. */
  id: string;
  /** The button and starter label: two or three words. */
  label: string;
  /** What Stella is asked, at most INSTALL_ASK_MAX (300) characters. */
  prompt: string;
};

export type AiJobTopic = "game-mods" | "pc-fixes" | "reverse-engineering" | "emulation" | "torrenting" | "comfyui";

export const AI_JOB_TOPICS: Record<AiJobTopic, readonly AiPageJob[]> = {
  "game-mods": [
    { id: "skyrim", label: "Skyrim", prompt: "Set up mods for Skyrim on this PC. Ask me what I want first, check each mod before installing it, and tell me how to undo it." },
    { id: "minecraft", label: "Minecraft", prompt: "Install Minecraft mods or shaders on this PC. Ask me which Minecraft version and what I want, then set it up." },
    { id: "gta-5", label: "GTA 5", prompt: "My GTA 5 mods stopped working after an update. Find out why and get them working again." },
    { id: "sims-4", label: "Sims 4", prompt: "Check my Sims 4 Mods folder for broken, outdated or duplicate mods and tell me what to fix." },
  ],
  "pc-fixes": [
    { id: "slow", label: "Slow PC", prompt: "My computer feels slow. Find what is slowing it down and fix what is safe to fix, one step at a time." },
    { id: "stutter", label: "Games stutter", prompt: "My games stutter or drop frames. Check this PC, find the cause and fix it." },
    { id: "hot-loud", label: "Hot and loud", prompt: "My PC gets hot and loud when I play. Find out why and make it cooler and quieter." },
    { id: "crashes", label: "Crashes", prompt: "A game or app keeps crashing on this PC. Read its crash logs, find the cause and fix it." },
  ],
  "reverse-engineering": [
    { id: "exe", label: "Decompile an .exe", prompt: "Turn a program on this computer back into readable code and explain what it does. Ask me which file first." },
    { id: "apk", label: "Open an APK", prompt: "Decompile an Android APK I have and explain how it works. Ask me which file first." },
    { id: "game-files", label: "Game files", prompt: "Unpack and explain the files of a game I own, like its assets, scripts or save format. Ask me which game first." },
    { id: "is-it-safe", label: "Is this file safe?", prompt: "Check whether a program I downloaded is safe to run: who signed it, what it does and anything suspicious. Ask me which file first." },
  ],
  emulation: [
    { id: "switch", label: "Switch", prompt: "Set up a Nintendo Switch emulator on this PC that runs well on my hardware. Ask me what I want to play first." },
    { id: "ps2", label: "PS2", prompt: "Set up PCSX2 so my PS2 games run smoothly on this PC." },
    { id: "3ds", label: "3DS", prompt: "Set up the Azahar 3DS emulator on this PC and make it run well." },
    { id: "retro", label: "Retro consoles", prompt: "Set up RetroArch for older consoles on this PC, including the BIOS files it says are missing." },
  ],
  torrenting: [
    { id: "speed", label: "Faster downloads", prompt: "Check my qBittorrent settings and fix whatever is slowing my downloads." },
    { id: "stalled", label: "Stalled downloads", prompt: "My qBittorrent downloads are stuck or stalled. Find out why and fix it." },
    { id: "rss", label: "Download automatically", prompt: "Set up qBittorrent to download new episodes automatically from an RSS feed I give you." },
    { id: "vpn", label: "Only over my VPN", prompt: "Make qBittorrent download only while my VPN is connected, and stop when it drops." },
  ],
  comfyui: [
    { id: "install", label: "Install ComfyUI", prompt: "Install ComfyUI on this computer so it uses my graphics card." },
    { id: "faster", label: "Make it faster", prompt: "ComfyUI is slow or runs out of memory. Tune it for my graphics card." },
    { id: "models", label: "Add models", prompt: "Add the models and LoRAs I want to ComfyUI and put them in the right folders." },
  ],
};

/** Which /ai pages offer which jobs. A model page (claude-for-…, gemini-for-…) shares its topic's jobs. */
export const AI_PAGE_TOPICS: Readonly<Record<string, AiJobTopic>> = {
  "ai-for-game-mods": "game-mods",
  "claude-for-game-modding": "game-mods",
  "ai-for-fixing-your-pc": "pc-fixes",
  "claude-for-pc-fixes": "pc-fixes",
  "ai-for-reverse-engineering": "reverse-engineering",
  "claude-for-reverse-engineering": "reverse-engineering",
  "gemini-for-reverse-engineering": "reverse-engineering",
  "ai-for-emulation": "emulation",
  "claude-for-emulation": "emulation",
  "gemini-for-emulation": "emulation",
  "ai-for-torrenting": "torrenting",
  "gemini-for-torrenting": "torrenting",
  "ai-for-comfyui": "comfyui",
  "claude-for-comfyui": "comfyui",
};

const JOB_SEPARATOR = "--";
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The jobs an /ai page offers (none for pages without a topic). */
export const aiPageJobs = (page: string): readonly AiPageJob[] => {
  const topic = AI_PAGE_TOPICS[page];
  return topic ? AI_JOB_TOPICS[topic] : [];
};

export const aiPageJob = (page: string, job: string | null | undefined): AiPageJob | null =>
  (job && aiPageJobs(page).find((entry) => entry.id === job)) || null;

/** The page source a download names: `ai/<page>`, or `ai/<page>--<job>` for a listed job of that page. */
export const aiPageSource = (page: string, job?: string | null): string =>
  aiPageJob(page, job) ? `ai/${page}${JOB_SEPARATOR}${job}` : `ai/${page}`;

/** `ai/<page>[--<job>]` → its page and job (null when the job isn't one the page lists), or null when it isn't an /ai source. */
export const parseAiPageSource = (id: string | null | undefined): { page: string; job: string | null } | null => {
  if (typeof id !== "string" || !id.startsWith("ai/")) return null;
  const rest = id.slice(3);
  const cut = rest.indexOf(JOB_SEPARATOR);
  const page = cut < 0 ? rest : rest.slice(0, cut);
  if (!SLUG.test(page)) return null;
  const job = cut < 0 ? null : rest.slice(cut + JOB_SEPARATOR.length);
  return { page, job: aiPageJob(page, job) ? job : null };
};