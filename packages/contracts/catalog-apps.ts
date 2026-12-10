// The Apps that come inside Stella for people who find them on stella.sh (stella.sh/apps/<id>, and
// the /how guides and /ai pages that do the same job). Someone who downloads Stella from one of those
// pages lands in that App at the first launch, working, with no setup, sign-in or AI, and Stella's
// chat beside it. The download carries the App as `app=<id>` (or `from=apps/<id>`); the launchers
// and install.sh leave the download's stella.sh addresses in `<launcher root>/download-source`.
// An installed Stella opens one from a `stella://app?id=<id>` link. Only the ids listed here ever
// open: each is a committed App (and its helper) in the install's own source,
// packages/desktop-rune/catalog/, run where it is. Nothing a link or a download carries is fetched or
// run, and `apps/<…>` is never a /how guide.

export type CatalogApp = {
  id: string;
  /** The App's name: its tab, its place in Apps, and the welcome beside it. */
  title: string;
  /** The App's file, in packages/desktop-rune/catalog/. */
  view: string;
  /** Its Bun helper beside it (a program it runs, like ffmpeg), when it has one. */
  helper?: string;
  /** Ways to make the App the person's own, offered beside it (the first is the welcome's); sent when tapped. */
  starters: readonly { label: string; prompt: string }[];
};

export const CATALOG_APPS: readonly CatalogApp[] = [
  { id: "youtube-playlist-downloader", title: "YouTube Playlist Downloader", view: "youtube-playlist-downloader.view.tsx", helper: "youtube-playlist-downloader.helper.ts",
    starters: [
      { label: "Also save subtitles", prompt: "Change YouTube Playlist Downloader so it also saves each video’s subtitles next to it." },
      { label: "Get new videos weekly", prompt: "Every week, download the new videos in a playlist I give you, the way YouTube Playlist Downloader does." },
    ] },
  { id: "silence-cutter", title: "Silence Cutter", view: "silence-cutter.view.tsx", helper: "silence-cutter.helper.ts",
    starters: [
      { label: "Cut a whole folder", prompt: "Change Silence Cutter so it cuts every video in a folder in one go." },
      { label: "Auto-cut new recordings", prompt: "Watch my recordings folder and cut the silences out of every new video automatically." },
    ] },
  { id: "sims-4-mod-checker", title: "Sims 4 Mod Checker", view: "sims-4-mod-checker.view.tsx",
    starters: [
      { label: "Check my mods weekly", prompt: "Check my Sims 4 Mods folder every Sunday and tell me about new duplicates or broken mods." },
      { label: "Sort my CC into folders", prompt: "Sort my Sims 4 custom content into folders by creator and type." },
    ] },
  { id: "duplicate-file-finder", title: "Duplicate File Finder", view: "duplicate-file-finder.view.tsx", helper: "duplicate-file-finder.helper.ts",
    starters: [
      { label: "Find look-alike photos", prompt: "Change Duplicate File Finder so it also finds photos that look the same, not just exact copies." },
      { label: "Check Downloads weekly", prompt: "Every week, find duplicate files in my Downloads and tell me how much space they take." },
    ] },
  { id: "disk-space-analyzer", title: "Disk Space Analyzer", view: "disk-space-analyzer.view.tsx",
    starters: [
      { label: "What can I safely delete?", prompt: "Look at my biggest folders and tell me what I can safely delete." },
      { label: "Weekly space report", prompt: "Every week, tell me which folders on this computer grew the most." },
    ] },
  { id: "bulk-file-renamer", title: "Bulk File Renamer", view: "bulk-file-renamer.view.tsx",
    starters: [
      { label: "Name photos by date taken", prompt: "Change Bulk File Renamer so it can name photos by the date they were taken." },
      { label: "Rename new downloads", prompt: "Watch my Downloads and rename new files with the rules I set in Bulk File Renamer." },
    ] },
  { id: "subtitle-sync-fixer", title: "Subtitle Sync Fixer", view: "subtitle-sync-fixer.view.tsx",
    starters: [
      { label: "Fix a whole folder", prompt: "Change Subtitle Sync Fixer so it fixes a whole folder of subtitles at once." },
      { label: "Also save as .vtt", prompt: "Change Subtitle Sync Fixer so it can also save subtitles as .vtt." },
    ] },
  { id: "instagram-unfollowers", title: "Instagram Unfollowers", view: "instagram-unfollowers.view.tsx", helper: "instagram-unfollowers.helper.ts",
    starters: [
      { label: "Remind me monthly", prompt: "Remind me on the 1st of every month to download my Instagram data and open it in Instagram Unfollowers, so I see who unfollowed me." },
      { label: "Check my Close Friends", prompt: "Change Instagram Unfollowers so it also shows which of my Close Friends don’t follow me back." },
    ] },
  { id: "spotify-history", title: "Spotify History", view: "spotify-history.view.tsx", helper: "spotify-history.helper.ts",
    starters: [
      { label: "Make my Wrapped playlist", prompt: "Use what Spotify History shows to make a list of my top 50 songs of all time that I can paste into a Spotify playlist." },
      { label: "Compare two years", prompt: "Change Spotify History so I can compare two years side by side: top artists, hours and new artists I found." },
    ] },
  { id: "qbittorrent-speed-fixer", title: "qBittorrent Speed Fixer", view: "qbittorrent-speed-fixer.view.tsx", helper: "qbittorrent-speed-fixer.helper.ts",
    starters: [
      { label: "Pause when I'm gaming", prompt: "Change qBittorrent Speed Fixer so it can turn on slow mode in qBittorrent while a game is running, and off again after." },
      { label: "Check it every week", prompt: "Every Sunday, check my qBittorrent settings the way qBittorrent Speed Fixer does and tell me if anything slows it down." },
    ] },
  { id: "family-tree-chart", title: "Family Tree Chart", view: "family-tree-chart.view.tsx",
    starters: [
      { label: "Add photos to the boxes", prompt: "Change Family Tree Chart so each person’s box can show a photo I pick for them." },
      { label: "Make a fan chart", prompt: "Change Family Tree Chart so it can also draw ancestors as a round fan chart." },
    ] },
  { id: "renpy-extractor", title: "Ren’Py Extractor", view: "renpy-extractor.view.tsx", helper: "renpy-extractor.helper.ts",
    starters: [
      { label: "Make a CG gallery", prompt: "Change Ren’Py Extractor so it shows the unpacked images as a gallery I can scroll through, biggest first." },
      { label: "Translate the script", prompt: "Take the .rpy scripts Ren’Py Extractor decompiled and write a translation file for them in the language I pick." },
    ] },
  { id: "minecraft-shader-checker", title: "Minecraft Shader Checker", view: "minecraft-shader-checker.view.tsx", helper: "minecraft-shader-checker.helper.ts",
    starters: [
      { label: "Pick shaders for my PC", prompt: "Look at this computer’s graphics card and suggest three Minecraft shader packs that will run smoothly on it, with download links." },
      { label: "Keep my mods updated", prompt: "Every week, check the mods in my Minecraft instance against Modrinth the way Minecraft Shader Checker does, and tell me which have updates for my version." },
    ] },
  { id: "exe-inspector", title: "EXE Inspector", view: "exe-inspector.view.tsx", helper: "exe-inspector.helper.ts",
    starters: [
      { label: "Check my Downloads", prompt: "Look at every .exe and .msi in my Downloads the way EXE Inspector does and tell me which aren’t signed or don’t match their signature." },
      { label: "Explain what it does", prompt: "Explain in plain words what the program I opened in EXE Inspector is likely to do, from its imports, strings and signer." },
    ] },
];

/** The guide-id namespace the catalog's downloads use; reserved for it (never a /how guide). */
export const CATALOG_GUIDE_PREFIX = "apps/";

export const catalogApp = (id: unknown): CatalogApp | null =>
  typeof id === "string" ? (CATALOG_APPS.find((app) => app.id === id) ?? null) : null;

/** A download's guide id that belongs to the catalog, listed App or not. */
export const isCatalogGuideId = (guideId: string | null | undefined): boolean =>
  typeof guideId === "string" && guideId.startsWith(CATALOG_GUIDE_PREFIX);

/** The listed App a download's guide id (`apps/<id>`) names, or null. */
export const catalogAppFromGuideId = (guideId: string | null | undefined): CatalogApp | null =>
  isCatalogGuideId(guideId) ? catalogApp(guideId!.slice(CATALOG_GUIDE_PREFIX.length)) : null;

const STELLA_HOSTS = new Set(["stella.sh", "www.stella.sh", "dl.stella.sh"]);

/** The listed App a stella.sh download address names: its `app=<id>`, else a `from=apps/<id>`. */
export const catalogAppFromUrl = (raw: string | null | undefined): CatalogApp | null => {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (!STELLA_HOSTS.has(url.hostname)) return null;
    const app = url.searchParams.get("app")?.trim().toLowerCase();
    if (app) return catalogApp(app);
    return catalogAppFromGuideId(url.searchParams.get("from")?.trim().toLowerCase());
  } catch {
    return null;
  }
};

/** The listed App a `<protocol>://app?id=<id>` link opens, or null when it isn't one. */
export const catalogAppFromLink = (raw: string, protocol = "stella"): CatalogApp | null => {
  try {
    const url = new URL(raw.trim());
    if (url.protocol.toLowerCase() !== `${protocol.toLowerCase()}:` || url.hostname.toLowerCase() !== "app") return null;
    return catalogApp(url.searchParams.get("id")?.trim().toLowerCase());
  } catch {
    return null;
  }
};

/** What the window is told about the catalog App this computer opens with (main's catalog launch). */
export type CatalogLaunchState = {
  id: string;
  title: string;
  /** The App's file in this install's source. */
  filePath: string;
  /**
   * `first`: this install was downloaded for the App, so its first launch skips setup and opens the App
   * beside the chat. `link`: a `stella://app` link opened it in an installed Stella.
   */
  mode: "first" | "link";
};
