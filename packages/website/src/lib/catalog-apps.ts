import { CATALOG_APPS, CATALOG_GUIDE_PREFIX, catalogApp } from "@stella/contracts/catalog-apps";
import type { Faq, Platform } from "@/lib/problems/types";

/**
 * The switch for everything visitors see of the free catalog Apps: the /apps hub and pages, their
 * .md twins, sitemap, footer and llms.txt entries, and the line plus `app=<id>` download on the guides
 * and /ai pages that name an App (`app` on their data). On since 2026-12-10: every published Stella
 * from #91 on opens the App a download carries on its first launch. Turning it off makes those pages 404
 * (and breaks the /how and /ai redirects to them in removed-pages.ts). The download handoff itself
 * (`?app=` on /download, /download/<platform> and install.sh) is live either way.
 */
export const CATALOG_APPS_LIVE = true;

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
  /**
   * Kept off the site until a published Stella carries the App: its page 404s, and it stays out of
   * /apps, the sitemap, llms.txt and the guides' "opens ready to use" line. Remove it once that
   * release is out.
   */
  held?: boolean;
};

const STELLA_FAQ: Faq = {
  q: "What is Stella?",
  a: "The app it comes in. The App works on its own, with no account. If you want it changed, ask Stella in the chat beside it.",
};

const FREE_FAQ = (what: string): Faq => ({
  q: "Is it free?",
  a: `Yes. Download Stella and ${what} opens on its own, ready to use. No account, no sign-in and no AI plan needed.`,
});

const shot = (id: string, alt: string) => ({ src: `/apps/${id}.webp`, width: 910, height: 648, alt });

const PAGES: CatalogAppPage[] = [
  {
    id: "youtube-playlist-downloader",
    line: "Paste a YouTube playlist, channel or video link. The videos land in a folder on your computer.",
    metaTitle: "Free YouTube Playlist Downloader for your computer",
    metaDescription:
      "Download a whole YouTube playlist, a channel’s videos or one video as MP4 up to 4K or MP3 to a folder on your computer. Free, no account, and it skips what you already have.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Whole playlists.", body: "One link lists every video, numbered in playlist order. Untick the ones you don’t want. A channel link gives its Videos tab, and a single video works too." },
      { title: "MP4 or MP3.", body: "Video up to 4K, or MP3 audio with the title and cover art. Videos download one at a time." },
      { title: "Picks up where it left off.", body: "Videos already in the folder are skipped, so running a playlist again only gets what’s new." },
    ],
    compare: {
      line: "4K Video Downloader Plus sells its main features for $15 a year or $25 once, for personal use. This one is free.",
      sources: `Prices from [4kdownload.com](https://www.4kdownload.com/products/videodownloader/pricing), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("YouTube Playlist Downloader"),
      { q: "Which videos can I download?", a: "Videos you have the right to download: your own, or ones shared under a Creative Commons or public-domain license." },
      { q: "Where do the files go?", a: "Into the folder you choose on your computer. Nothing is uploaded anywhere." },
      {
        q: "What does it need the first time?",
        a: "An internet connection, to get the downloader it uses (about 40 MB). If your computer has no video converter, it also gets one (about 92 MB on Windows, 65 MB on Linux). Both stay on your computer.",
      },
      {
        q: "What can’t it download?",
        a: "Age-restricted, members-only, private and YouTube Premium videos, and live streams. It doesn’t save subtitles; ask Stella in the chat beside it to add that.",
      },
      STELLA_FAQ,
    ],
    shot: shot("youtube-playlist-downloader", "YouTube Playlist Downloader with a 32-video playlist listed, every video ticked, MP3 at the best quality chosen, and a Download 32 as MP3 button."),
  },
  {
    id: "silence-cutter",
    line: "Cut the silent pauses out of a recording and save a tighter copy.",
    metaTitle: "Free Silence Cutter: remove pauses from a video",
    metaDescription:
      "Remove the silent pauses from a talking-head video, screen recording or audio file, on your computer. Free, no account, and your original file is left as it is.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Finds the pauses.", body: "It sets the silence level from your recording. Three sliders change how quiet counts as silence, how long a pause must be and how much room stays around speech." },
      { title: "Sound and picture in sync.", body: "A new “(cut)” copy is saved next to the original, re-encoded so every cut lines up. Your original is never changed." },
      { title: "A cut list for your editor.", body: "Save the cuts as an EDL for Premiere, Resolve and other editors instead." },
    ],
    compare: {
      line: "TimeBolt Pro is $17 a month, $97 a year or $347 once, and its free version watermarks exports. This one is free, with no watermark.",
      sources: `Prices from [timebolt.io/pricing](https://www.timebolt.io/pricing), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Silence Cutter"),
      { q: "Does my video get uploaded?", a: "No. It’s cut on your computer, so long recordings don’t wait on an upload." },
      {
        q: "What does it save?",
        a: "The same kind of file as the original. Video is re-encoded as H.264 with AAC sound, or VP9 for WebM. It uses ffmpeg, the free video engine; if your computer doesn’t have it, Silence Cutter downloads it once on first use.",
      },
      {
        q: "What can’t it do?",
        a: "It cuts one file at a time, cuts silences but not filler words like “um”, and doesn’t play a preview inside the App. Ask Stella in the chat beside it to change the App, for example to cut a whole folder.",
      },
      STELLA_FAQ,
    ],
    shot: shot("silence-cutter", "Silence Cutter showing it removes 22 seconds of a 1 minute 19 second interview, with the kept and cut parts on a timeline, three sliders and an Export video button."),
  },
  {
    id: "sims-4-mod-checker",
    line: "Find duplicate CC, broken mods and misplaced files in your Sims 4 Mods folder.",
    metaTitle: "Free Sims 4 Mod Checker: duplicate CC and broken mods",
    metaDescription:
      "Scan your Sims 4 Mods folder for duplicate CC, broken packages, zipped mods and mods too deep to load, then fix them with Undo. Free, no account, on your own computer.",
    platforms: ["windows", "mac"],
    facts: [
      { title: "One scan.", body: "Duplicate CC, broken or empty packages, mods still in a .zip, scripts and packages in folders too deep to load, same-name files, files that aren’t mods, and the thumbnail cache." },
      { title: "Nothing deleted.", body: "Problem files move to “Mods (removed by checker)” beside your Mods folder, and Undo puts them back. Mods that are too deep move up with one button." },
      { title: "A guided 50/50 test.", body: "For a problem the scan can’t see, it moves half your mods out each round until the one behind it is left. It carries on after a restart." },
    ],
    compare: {
      line: "The usual fix is the 50/50 method by hand: move half your mods out, start the game, and repeat until the problem goes. This finds the common problems in one scan and keeps track of the 50/50 test for you.",
      sources: "",
    },
    faq: [
      FREE_FAQ("Sims 4 Mod Checker"),
      { q: "Do I need to close the game?", a: "Yes. Close The Sims 4 before it moves mods and before each 50/50 round, then start it again." },
      {
        q: "What doesn’t it check?",
        a: "It doesn’t open .zip, .rar or .7z downloads, check whether mods are outdated after a patch, or find mods that conflict with each other. Files over 16 MB aren’t checked.",
      },
      STELLA_FAQ,
    ],
    shot: shot("sims-4-mod-checker", "Sims 4 Mod Checker listing 7 things to fix: 3 broken files, 2 downloads that aren’t unzipped and 1 script mod that is too deep, each with a button to move them."),
  },
  {
    id: "duplicate-file-finder",
    line: "Find exact duplicate files and free up space, without losing a thing.",
    metaTitle: "Free Duplicate File Finder for Windows, Mac and Linux",
    metaDescription:
      "Find files that are exact copies across your folders, choose which to keep, and move the rest to the Recycle Bin or Trash. Free, no account, on your own computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Byte for byte.", body: "Files only count as duplicates when every byte matches, whatever their names or sizes. Search several folders or drives at once." },
      { title: "You pick what stays.", body: "Keep the oldest, the newest or the shortest path, or keep the copies in a folder you choose. Photos show a preview." },
      { title: "Never every copy.", body: "Extra copies go to the Recycle Bin or Trash, so you can put them back, and one copy of every file stays where it is." },
    ],
    compare: {
      line: "Duplicate Cleaner Pro 5 is $59.40 for one Windows user (with sales tax, as shown to us). This one is free.",
      sources: `Price from [digitalvolcano.co.uk](https://www.digitalvolcano.co.uk/dcpurchase.html), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Duplicate File Finder"),
      { q: "Does it find similar photos?", a: "It finds exact copies only. Ask Stella in the chat beside it and it can change the App to look for similar photos too." },
      { q: "What does it skip?", a: "Empty files and system files." },
      STELLA_FAQ,
    ],
    shot: shot("duplicate-file-finder", "Duplicate File Finder showing 39.6 MB in extra copies: a video and two photos, each with its copies listed, the oldest kept and the rest marked to remove."),
  },
  {
    id: "disk-space-analyzer",
    line: "See what’s filling your disk, folder by folder.",
    metaTitle: "Free Disk Space Analyzer: see what’s using your disk",
    metaDescription:
      "See which folders and files take up space, on a map drawn to scale and by file type, and clear space safely. Free, no account, on Windows, Mac and Linux.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Fast on big folders.", body: "500,000 files in about 12 seconds on our test PC. Sizes fill in as it scans, and you can stop and carry on." },
      { title: "A map to scale.", body: "Every folder is drawn by its size; press one to open it. Or list the largest files, or see what each type of file takes up." },
      { title: "Nothing gone for good.", body: "What you remove goes to the Recycle Bin or Trash after you confirm, so it can be put back." },
    ],
    compare: {
      line: "DaisyDisk is $9.99 on Mac and TreeSize Personal is $25.20 a year on Windows. This one is free on both, and on Linux.",
      sources: `Prices from [daisydiskapp.com](https://daisydiskapp.com/) and [jam-software.com](https://www.jam-software.com/treesize/), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Disk Space Analyzer"),
      { q: "Does it work offline?", a: "Yes. It reads your disk on your computer and needs no internet connection." },
      {
        q: "Can it scan a whole drive?",
        a: "Pick a folder on it, such as your user folder or a games library; it doesn’t scan a whole drive from the top. Sizes are the files’ own sizes, not the space they take on disk.",
      },
      STELLA_FAQ,
    ],
    shot: shot("disk-space-analyzer", "Disk Space Analyzer showing a 41 GB folder as a map drawn to scale, with Games, Videos and Downloads as the largest blocks and a list of folders by size beside it."),
  },
  {
    id: "bulk-file-renamer",
    line: "Rename a whole folder of files at once, by rules you set.",
    metaTitle: "Free Bulk File Renamer for Windows, Mac and Linux",
    metaDescription:
      "Rename up to 10,000 files at once with rules you set, see every new name before anything changes, and undo the whole batch. Free, no account, on your own computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Stack rules.", body: "Replace, add text or numbers, change case, remove characters, add the date a file was modified or created, or change the extension. Use as many as you like." },
      { title: "See it first.", body: "Every new name shows beside the old one. Names Windows won’t accept and names that clash are flagged before anything is renamed." },
      { title: "Undo the whole batch.", body: "Even after a restart. Only the names change: nothing is moved or uploaded." },
    ],
    compare: {
      line: "A Better Finder Rename is $29.95 on Mac. This one is free, on Windows and Linux too.",
      sources: `Price from [publicspace.net](https://www.publicspace.net/ABetterFinderRename/), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Bulk File Renamer"),
      { q: "How many files can it rename at once?", a: "Up to 10,000 in one batch. Hidden files whose names start with a dot are left alone." },
      {
        q: "Can it name photos by the date they were taken?",
        a: "It uses the date a file was modified or created, not the date stored in the photo. Ask Stella in the chat beside it and it can change the App to do that.",
      },
      STELLA_FAQ,
    ],
    shot: shot("bulk-file-renamer", "Bulk File Renamer with three rules stacked (replace text, change case, extension) and a preview showing 5 of 9 files with their old and new names."),
  },
  {
    id: "subtitle-sync-fixer",
    line: "Fix subtitles that are out of sync and save a corrected copy.",
    metaTitle: "Free Subtitle Sync Fixer: fix SRT, VTT and ASS subtitles out of sync",
    metaDescription:
      "Line up subtitles that start late, drift further out of sync, or were made for another frame rate, and save a fixed copy. SRT, VTT, ASS and SSA. Free, no account, on your computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Three ways to fix.", body: "Shift every line, match two lines to move and stretch the rest, or fix a frame-rate mismatch between 23.976, 24, 25, 29.97 and 30 fps." },
      { title: "SRT, VTT, ASS and SSA.", body: "In any text encoding. You see every new time beside the old one before saving." },
      { title: "A new file.", body: "Saved beside the original with “.fixed” in its name, like Movie.fixed.srt. Only the timestamps change." },
    ],
    compare: {
      line: "Kapwing Pro, which includes SRT downloads, is $24 a month, or $16 a month billed yearly. This one is free.",
      sources: `Prices from [kapwing.com/pricing](https://www.kapwing.com/pricing), checked on ${PRICES_CHECKED}.`,
    },
    faq: [
      FREE_FAQ("Subtitle Sync Fixer"),
      {
        q: "Does it work with .sub files?",
        a: "No. It reads text subtitles (.srt, .vtt, .ass and .ssa), not .sub files or subtitles stored as pictures.",
      },
      { q: "Does it look at the video?", a: "No. You tell it how far off the subtitles are, or when two lines should start, and it works out the rest." },
      STELLA_FAQ,
    ],
    shot: shot("subtitle-sync-fixer", "Subtitle Sync Fixer shifting every line of Movie.srt 1.5 seconds earlier, with the new times beside the old ones and a Save fixed copy button."),
  },
  {
    id: "instagram-unfollowers",
    held: true,
    line: "Open the data download Instagram gives you and see who doesn’t follow you back.",
    metaTitle: "See who doesn’t follow you back on Instagram, free",
    metaDescription:
      "Open your Instagram data download and see who doesn’t follow you back, who you don’t follow back, and who unfollowed you between two downloads. Free, no Instagram login, on your computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "No Instagram login.", body: "It reads the download Instagram gives you (the ZIP or its folder, JSON or HTML), so your password never goes into another app." },
      { title: "Three lists.", body: "Who doesn’t follow you back, who you don’t follow back, and the follow requests you sent. Hide brands and celebrities you don’t expect back." },
      { title: "Who unfollowed you.", body: "Open a newer download later and it shows who left in between. It keeps only the usernames, on your computer." },
    ],
    compare: {
      line: "Follower tracker apps like Reports Unfollowers sell this for $4.99 a week or $19.99 a year. This one is free.",
      sources: "Prices from [the App Store](https://apps.apple.com/us/app/reports-unfollowers-followers/id6444160211), checked on 10 December 2026.",
    },
    faq: [
      FREE_FAQ("Instagram Unfollowers"),
      {
        q: "How do I get my Instagram download?",
        a: "In Instagram, open Accounts Center, then Your information and permissions, then Export your information. Create an export to your device with only Followers and following ticked, All time and JSON. Instagram emails you when it’s ready, usually within an hour.",
      },
      { q: "Can it see who unfollowed me today?", a: "It sees who unfollowed you between two downloads. Instagram’s download is a snapshot, so get a new one when you want to check again." },
      { q: "Why is someone listed who does follow me?", a: "The lists are as of the day Instagram made the download. Accounts that were deactivated or that blocked you also show as not following back." },
      STELLA_FAQ,
    ],
    shot: shot("instagram-unfollowers", "Instagram Unfollowers showing 27 accounts that don’t follow back out of 109 followed, with tabs for who you don’t follow back, 6 who unfollowed since an older download, and 2 requests."),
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

/** The pages the site publishes: none while the catalog is off, and never a held one. */
export const publishedCatalogApps = (): CatalogAppEntry[] => (CATALOG_APPS_LIVE ? CATALOG_APP_PAGES.filter((app) => !app.held) : []);

/** The App a page names (its `app`), only while the catalog is live and the App's page is published. */
export const liveCatalogApp = (id: string | undefined): CatalogAppEntry | undefined =>
  id && catalogApp(id) ? publishedCatalogApps().find((app) => app.id === id) : undefined;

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
