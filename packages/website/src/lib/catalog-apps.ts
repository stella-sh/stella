import { CATALOG_APPS, CATALOG_GUIDE_PREFIX, catalogApp } from "@stella/contracts/catalog-apps";
import type { Faq, Platform } from "@/lib/problems/types";

/**
 * The switch for everything visitors see of the free catalog Apps: the /apps hub and pages, their
 * .md twins, sitemap, footer and llms.txt entries, and the line plus `app=<id>` download on the guides
 * and /ai pages that name an App (`app` on their data). Off until the Stella release that opens an
 * App on its first launch is out; while it is off those pages 404 and the guides look as they did.
 * The download handoff itself (`?app=` on /download, /download/<platform> and install.sh) is live
 * either way.
 */
export const CATALOG_APPS_LIVE = false;

export const APPS_INDEX_PATH = "/apps";
export const APPS_TITLE = "Free apps that open ready to use";
export const APPS_DESCRIPTION =
  "Small, useful apps for your computer. Download Stella from an App’s page and that App opens on its own, ready to use, with no account.";

/** When the prices in the compare lines were read off each vendor's own page. */
export const PRICES_CHECKED = "6 December 2026";

export type CatalogAppPage = {
  /** The App's id in contracts/catalog-apps.ts. */
  id: string;
  /** The line under the name: what it does, plainly. */
  line: string;
  metaTitle: string;
  metaDescription: string;
  platforms: Platform[];
  /** Three short facts. */
  facts: { title: string; body: string }[];
  /** One honest line against the paid tool it replaces, with its dated sources. */
  compare: { line: string; sources: string };
  faq: Faq[];
  /** A real screenshot of the App, in public/apps/. */
  shot?: { src: string; width: number; height: number; alt: string };
};

const STELLA_FAQ: Faq = {
  q: "What is Stella?",
  a: "The app it comes in. The App works on its own, with no account. If you want it changed, ask Stella in the chat beside it.",
};

const FREE_FAQ = (what: string): Faq => ({
  q: "Is it free?",
  a: `Yes. Download Stella and ${what} opens on its own, ready to use. No account, no sign-in and no AI plan needed.`,
});

const PAGES: CatalogAppPage[] = [
  {
    id: "youtube-playlist-downloader",
    line: "Paste a YouTube playlist link. Every video lands in a folder on your computer.",
    metaTitle: "Free YouTube Playlist Downloader for your computer",
    metaDescription:
      "Download a whole YouTube playlist as MP4 or MP3 to a folder on your computer. Free, no account, and it picks up where it left off.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Whole playlists.", body: "One link saves every video in the playlist. A single video works too." },
      { title: "MP4 or MP3.", body: "Video from 360p up to 4K, or just the audio as MP3, at the quality you pick." },
      { title: "Picks up where it left off.", body: "Run the same playlist again and only the new videos download." },
    ],
    compare: {
      line: "4K Video Downloader Plus sells its main features for $15 a year or $25 once, for personal use. This one is free.",
      sources: `Prices from [4kdownload.com](https://www.4kdownload.com/products/videodownloader/pricing), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("YouTube Playlist Downloader"),
      { q: "Where do the files go?", a: "Into the folder you choose on your computer. Nothing is uploaded anywhere." },
      STELLA_FAQ,
    ],
  },
  {
    id: "silence-cutter",
    line: "Cut the silent pauses out of a recording and save a tighter video.",
    metaTitle: "Free Silence Cutter: remove pauses from a video",
    metaDescription:
      "Remove the silent pauses from a talking-head video or screen recording, on your computer. Free, no account, and your original file is left as it is.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Finds the pauses.", body: "It reads the sound and cuts every pause longer than the length you set." },
      { title: "Keeps a breath.", body: "A little room stays around speech, so nothing sounds clipped." },
      { title: "Saved next to the original.", body: "A new video or audio file, or a cut list for Premiere, Resolve and other editors. Your original is never changed." },
    ],
    compare: {
      line: "TimeBolt Pro is $17 a month, $97 a year or $347 once, and its free version watermarks exports. This one is free, with no watermark.",
      sources: `Prices from [timebolt.io/pricing](https://www.timebolt.io/pricing), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Silence Cutter"),
      { q: "Does my video get uploaded?", a: "No. It’s cut on your computer, so long recordings don’t wait on an upload." },
      STELLA_FAQ,
    ],
  },
  {
    id: "sims-4-mod-checker",
    line: "Find duplicate CC and broken mods in your Sims 4 Mods folder.",
    metaTitle: "Free Sims 4 Mod Checker: duplicate CC and broken mods",
    metaDescription:
      "Scan your Sims 4 Mods folder for duplicate custom content and broken mods in one go. Free, no account, and it runs on your own computer.",
    platforms: ["windows", "mac"],
    facts: [
      { title: "One scan.", body: "It reads your whole Mods folder at once, however many files you have." },
      { title: "Duplicates and broken files.", body: "The same CC saved twice and mod files that can’t load are listed together." },
      { title: "You decide.", body: "Nothing is removed until you choose what goes." },
    ],
    compare: {
      line: "The usual fix is the 50/50 method: move half your mods out, start the game, and repeat until the problem goes. This finds them in one scan.",
      sources: "",
    },
    faq: [
      FREE_FAQ("Sims 4 Mod Checker"),
      { q: "Do I need to close the game?", a: "Yes, close The Sims 4 before you move or remove mods, then start it again." },
      STELLA_FAQ,
    ],
  },
  {
    id: "duplicate-file-finder",
    line: "Find exact duplicate files and free up space, without losing a thing.",
    metaTitle: "Free Duplicate File Finder for Windows, Mac and Linux",
    metaDescription:
      "Find files that are exact copies, choose which to keep, and move the rest to the Recycle Bin or Trash. Free, no account, on your own computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Byte for byte.", body: "Files only count as duplicates when every byte matches, whatever their names." },
      { title: "You pick what stays.", body: "Keep the oldest, the newest or the shortest path, or keep the copies in a folder you choose." },
      { title: "Nothing gone for good.", body: "Copies go to the Recycle Bin or Trash, so you can put them back." },
    ],
    compare: {
      line: "Duplicate Cleaner Pro 5 is $59.40 for one Windows user (with sales tax, as shown to us). This one is free.",
      sources: `Price from [digitalvolcano.co.uk](https://www.digitalvolcano.co.uk/dcpurchase.html), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Duplicate File Finder"),
      { q: "Does it find similar photos?", a: "It finds exact copies. Ask Stella in the chat beside it and it can change the App to look for similar photos too." },
      STELLA_FAQ,
    ],
  },
  {
    id: "disk-space-analyzer",
    line: "See what’s filling your disk, folder by folder.",
    metaTitle: "Free Disk Space Analyzer: see what’s using your disk",
    metaDescription:
      "See which folders and files take up your disk, sorted by size and kind, and clear space safely. Free, no account, on Windows, Mac and Linux.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Fast on big drives.", body: "Made for folders with hundreds of thousands of files. Sizes fill in as it scans." },
      { title: "By kind.", body: "Videos, games, installers, pictures and the rest, each in its own colour." },
      { title: "Nothing gone for good.", body: "What you remove goes to the Recycle Bin or Trash, so it can be put back." },
    ],
    compare: {
      line: "DaisyDisk is $9.99 on Mac and TreeSize Personal is $25.20 a year on Windows. This one is free on both, and on Linux.",
      sources: `Prices from [daisydiskapp.com](https://daisydiskapp.com/) and [jam-software.com](https://www.jam-software.com/treesize/), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Disk Space Analyzer"),
      { q: "Does it work offline?", a: "Yes. It reads your disk on your computer and needs no internet connection." },
      STELLA_FAQ,
    ],
  },
  {
    id: "bulk-file-renamer",
    line: "Rename a whole folder of files at once, by rules you set.",
    metaTitle: "Free Bulk File Renamer for Windows, Mac and Linux",
    metaDescription:
      "Rename many files at once with rules you set, and see the new names before anything changes. Free, no account, on your own computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Rules, not retyping.", body: "Replace words, add numbers or change case across every file in one go." },
      { title: "See it first.", body: "The new names show beside the old ones before anything is renamed." },
      { title: "Your files stay put.", body: "Only the names change. Nothing is moved or uploaded." },
    ],
    compare: {
      line: "A Better Finder Rename is $29.95 on Mac. This one is free, on Windows and Linux too.",
      sources: `Price from [publicspace.net](https://www.publicspace.net/ABetterFinderRename/), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Bulk File Renamer"),
      { q: "Can it name photos by the date they were taken?", a: "Ask Stella in the chat beside it and it can change the App to do that." },
      STELLA_FAQ,
    ],
  },
  {
    id: "subtitle-sync-fixer",
    line: "Fix subtitles that drift out of sync and save a corrected .srt.",
    metaTitle: "Free Subtitle Sync Fixer: fix SRT subtitles out of sync",
    metaDescription:
      "Line up SRT subtitles that start late or drift further out of sync as the video plays, and save a corrected file. Free, no account, on your computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Two times are enough.", body: "Set the right time for an early line and a late one, and every line between follows." },
      { title: "Late or drifting.", body: "It fixes subtitles that are off by the same amount and ones that slip further as the video goes on." },
      { title: "A new file.", body: "The corrected subtitles are saved as a new .srt beside the old one." },
    ],
    compare: {
      line: "Kapwing Pro, which includes SRT downloads, is $24 a month, or $16 a month billed yearly. This one is free.",
      sources: `Prices from [kapwing.com/pricing](https://www.kapwing.com/pricing), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Subtitle Sync Fixer"),
      { q: "Does it work with .vtt files?", a: "It reads and saves .srt. Ask Stella in the chat beside it and it can change the App to save .vtt too." },
      STELLA_FAQ,
    ],
  },
];

export type CatalogAppEntry = CatalogAppPage & { name: string };

/** Every catalog App with a page, in the catalog's order. */
export const CATALOG_APP_PAGES: CatalogAppEntry[] = CATALOG_APPS.flatMap((app) => {
  const page = PAGES.find((p) => p.id === app.id);
  return page ? [{ ...page, name: app.title }] : [];
});

export const appPath = (id: string) => `${APPS_INDEX_PATH}/${id}`;

/** The guide id an App's page downloads carry (`from=apps/<id>`). */
export const appGuideId = (id: string) => `${CATALOG_GUIDE_PREFIX}${id}`;

export const getCatalogAppPage = (id: string): CatalogAppEntry | undefined => CATALOG_APP_PAGES.find((app) => app.id === id);

/** The App a page names (its `app`), only while the catalog is live. */
export const liveCatalogApp = (id: string | undefined): CatalogAppEntry | undefined =>
  CATALOG_APPS_LIVE && id && catalogApp(id) ? getCatalogAppPage(id) : undefined;

/** The pages the site publishes: none while the catalog is off. */
export const publishedCatalogApps = (): CatalogAppEntry[] => (CATALOG_APPS_LIVE ? CATALOG_APP_PAGES : []);

/** "Windows, Mac and Linux". */
export const platformNames = (platforms: Platform[]) =>
  platforms
    .map((p) => ({ windows: "Windows", mac: "Mac", linux: "Linux" })[p])
    .join(", ")
    .replace(/, ([^,]*)$/, " and $1");

/** The one line a guide or /ai page that names an App shows beside its download. */
export const appOpensLine = (app: CatalogAppEntry) => `The free ${app.name} opens ready to use.`;
/** The download page for an App, carrying it (and the guide it came from) into every download. */
export const appDownloadPath = (id: string, guide?: string) =>
  `/download?${guide ? `from=${encodeURIComponent(guide)}&` : ""}app=${encodeURIComponent(id)}`;
