import { CATALOG_APPS, CATALOG_GUIDE_PREFIX, catalogApp } from "@stella/contracts/catalog-apps";
import type { Faq, Platform } from "@/lib/problems/types";

/**
 * The switch for everything visitors see of the free catalog Apps: the /apps hub and pages, their
 * .md twins, sitemap, footer and llms.txt entries, and the line plus `app=<id>` download on the guides
 * and /ai pages that name an App (`app` on their data). Off since 2026-12-17: the pages drew one-off
 * utility visitors (3 of 24 installs back the next day), so they answer 410 (REMOVED_APP_PAGES in
 * removed-pages.ts) and the Sims 4 checker redirects to /ai/ai-for-game-mods. The Apps still ship in
 * Stella, and the download handoff (`?app=` on /download, /download/<platform> and install.sh) still works.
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
  {
    id: "spotify-history",
    held: true,
    line: "Open the data download Spotify gives you and see your top artists, songs and hours, all time and by year.",
    metaTitle: "See your whole Spotify listening history, free",
    metaDescription:
      "Open your Spotify Extended Streaming History and see your all-time and yearly top artists, songs and albums, hours listened, and when you listen. Free, no Spotify login, on your computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Every year, not just this one.", body: "Top 100 artists, songs and albums with hours and plays, all time or for any year since your account began." },
      { title: "Your rules.", body: "Count only plays of 30 seconds or more, as Wrapped does, or every play. Press an artist to see your top songs by them. Podcasts get their own lists." },
      { title: "Stays on your computer.", body: "It reads the ZIP Spotify emails you. No Spotify login, nothing uploaded, and it opens the same download again next time." },
    ],
    compare: {
      line: "stats.fm shows lifetime stats from the same download only with its paid Plus. This one is free.",
      sources: "From [stats.fm’s Plus help page](https://support-new.stats.fm/hc/en-us/articles/59062037120665-Plus-FAQ), checked on 10 December 2026.",
    },
    faq: [
      FREE_FAQ("Spotify History"),
      {
        q: "How do I get my Spotify download?",
        a: "Sign in at spotify.com, open Account, then Privacy settings, and ask for Extended streaming history. Spotify emails the ZIP when it’s ready, often within days and at most 30. The quicker Account data download works too, but covers only the last year.",
      },
      { q: "Why don’t the numbers match my Wrapped?", a: "Wrapped covers January to about the end of October and Spotify doesn’t publish exactly how it counts. Turn on “Only count plays of 30 seconds or more” to come closest." },
      STELLA_FAQ,
    ],
    shot: shot("spotify-history", "Spotify History showing 2019 to 2026: hours listened by year as a bar chart beside the top artists of all time, with hours and plays for each."),
  },
  {
    id: "qbittorrent-speed-fixer",
    held: true,
    line: "Find what slows qBittorrent down or stalls torrents, and fix it with Undo.",
    metaTitle: "qBittorrent slow or stalled? Free Speed Fixer",
    metaDescription:
      "Check qBittorrent’s settings for what slows downloads or stalls torrents: speed caps, slow mode, the scheduler, connection limits, queueing, ports, VPN binding and encryption. Fix them with a backup and Undo. Free.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Reads your settings.", body: "Speed caps, slow mode and the scheduler, connection and queue limits, the listening port and port forwarding, a VPN binding that isn’t connected, required encryption, DHT and PeX." },
      { title: "You pick the fixes.", body: "Each one says what it changes. The settings file is backed up first, and Undo puts it back." },
      { title: "Works while it runs.", body: "With qBittorrent’s Web UI on for this computer, fixes apply straight away. Otherwise close qBittorrent first, so it doesn’t write the old settings back." },
    ],
    compare: {
      line: "The usual fix is going through qBittorrent’s Options page by page and guessing. This checks them all at once and says why each one matters.",
      sources: "",
    },
    faq: [
      FREE_FAQ("qBittorrent Speed Fixer"),
      { q: "Do I need to close qBittorrent?", a: "Yes, unless its Web UI is on and lets this computer in without a password. qBittorrent saves its settings when it quits, which would undo a fix made while it runs." },
      { q: "What can’t it fix?", a: "Torrents with few or no seeds, your internet plan’s speed, and a VPN that doesn’t forward ports. It doesn’t change settings of single torrents." },
      STELLA_FAQ,
    ],
    shot: shot("qbittorrent-speed-fixer", "qBittorrent Speed Fixer listing ten things that slow qBittorrent down, such as a download cap, a low upload cap, slow mode and the speed scheduler, each with its fix ticked above a Fix 9 button."),
  },
  {
    id: "family-tree-chart",
    held: true,
    line: "Open a GEDCOM file and print a family tree chart of anyone in it.",
    metaTitle: "Make a family tree chart from a GEDCOM file, free",
    metaDescription:
      "Open a GEDCOM file from Ancestry, MyHeritage, FamilySearch or any family tree program, pick a person, and save a chart of their ancestors or descendants as a PDF or SVG. Free, on your computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Any GEDCOM file.", body: "From Ancestry, MyHeritage, FamilySearch, Geni, Gramps, RootsMagic and others. Search everyone in it and pick who the chart starts from." },
      { title: "Ancestors or descendants.", body: "Up to six generations, with birth and death years and spouses." },
      { title: "Ready to print.", body: "Save a one-page PDF or an SVG that stays sharp at any size." },
    ],
    compare: {
      line: "Family Tree Maker 2024 is $89.95. This one is free for charts from the family tree you already have.",
      sources: "Price from [mackiev.co](https://mackiev.co/pricing-plans.php), checked on 10 December 2026.",
    },
    faq: [
      FREE_FAQ("Family Tree Chart"),
      { q: "How do I get a GEDCOM file?", a: "Every big family tree site and program can export one: look for Export or Download tree, and pick GEDCOM (.ged)." },
      { q: "Can I edit the tree?", a: "No, it draws charts from the file. Change people in your family tree program and export again. The PDF uses standard fonts: names in alphabets other than Latin show correctly in the SVG." },
      STELLA_FAQ,
    ],
    shot: shot("family-tree-chart", "Family Tree Chart drawing four generations of one person’s ancestors from a GEDCOM file, with Save PDF and Save SVG buttons above the chart."),
  },
  {
    id: "renpy-extractor",
    held: true,
    line: "Open a Ren’Py game’s folder and unpack its .rpa archives: images, music, scripts and the rest.",
    metaTitle: "Extract Ren’Py .rpa archives, free",
    metaDescription:
      "Unpack a Ren’Py visual novel’s .rpa archives (RPA-2.0 and 3.0) into a folder: backgrounds, sprites, music and scripts, with a file list and progress. Decompile .rpyc scripts to .rpy too. Free, on your computer.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Every archive at once.", body: "Pick the game’s folder and it finds every .rpa inside, lists the files in them by kind and unpacks them all, or only the ones you search for." },
      { title: "Readable scripts.", body: "Compiled .rpyc scripts turn back into .rpy with unrpyc, when Python 3.9 or newer is on the computer. Scripts the game ships as .rpy are kept as they are." },
      { title: "Nothing runs.", body: "The archives are only read, and the files land in a new folder inside the game’s folder. The game itself doesn’t change." },
    ],
    compare: {
      line: "The usual tools, unrpa and rpatool, are Python scripts run from a terminal. This one is a window with a file list.",
      sources: "",
    },
    faq: [
      FREE_FAQ("Ren’Py Extractor"),
      {
        q: "Which games does it work with?",
        a: "Games made with Ren’Py that keep their files in standard .rpa archives (RPA-1.0, 2.0 and 3.0, and the common 3.2 and 4.0 variants). A game that scrambles its archives with its own format says so instead.",
      },
      { q: "Can I use what I unpack?", a: "For yourself: modding, translating, a wallpaper. The art, music and story still belong to the game’s makers, so ask them before sharing any of it." },
      STELLA_FAQ,
    ],
    shot: shot("renpy-extractor", "Ren’Py Extractor showing a game’s 51 files from three archives, sorted into images, audio and scripts, after unpacking them, with Show the files and Decompile 4 scripts buttons."),
  },  {
    id: "minecraft-shader-checker",
    held: true,
    line: "Find why the Shader Packs button is missing in Minecraft, and fix it: the right Iris and Sodium, from Modrinth.",
    metaTitle: "Minecraft shaders not working? Free Shader Checker",
    metaDescription:
      "Checks your Minecraft and launcher instances for what stops shaders: no Fabric, Iris missing, OptiFine with Sodium, mods for another version. Installs the right Iris and Sodium from Modrinth, with a backup and Undo. Free.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Finds your Minecraft.", body: "The Minecraft Launcher, Prism Launcher, MultiMC, CurseForge, the Modrinth App and ATLauncher, or any folder you pick. It reads the game and loader version and the mods in each." },
      { title: "Says what’s wrong.", body: "No mod loader, Iris or Sodium missing, OptiFine beside Sodium, mods made for another Minecraft version, a shader pack in the wrong folder or zipped twice." },
      { title: "Fixes it with Undo.", body: "It backs up the mods folder, downloads the right Iris and Sodium from Modrinth, checks each file’s checksum, and moves clashing mods into the backup. Undo puts it all back." },
    ],
    compare: {
      line: "The usual fix is matching mod versions by hand on Modrinth’s site. This reads your instance and picks them for you.",
      sources: "",
    },
    faq: [
      FREE_FAQ("Minecraft Shader Checker"),
      { q: "Does it work with OptiFine?", a: "It tells you when OptiFine clashes with Sodium or Iris, and moves it out if you pick that fix. Iris runs most OptiFine shader packs, so you keep your packs." },
      { q: "What about Forge?", a: "Iris runs on Fabric, Quilt and NeoForge. On Forge it says so and how to make a Fabric instance of the same Minecraft version in your launcher." },
      STELLA_FAQ,
    ],
    shot: shot("minecraft-shader-checker", "Minecraft Shader Checker on a Prism Launcher instance of Minecraft 1.21.1, listing four things that keep shaders from working, such as OptiFine beside Sodium and Iris built for 1.20.4, each with its fix ticked above a Fix 4 button."),
  },
  {
    id: "exe-inspector",
    held: true,
    line: "Pick an EXE, DLL or MSI and see who made it and what’s inside, without running it.",
    metaTitle: "Is this EXE safe? Free EXE Inspector",
    metaDescription:
      "See who signed an EXE, DLL or MSI and whether it was changed since, what it’s built with (.NET, Go, Rust, Python, Electron) or packed with, the installer type, links and commands inside, and its VirusTotal lookup. Extract installers too. Free.",
    platforms: ["windows", "mac", "linux"],
    facts: [
      { title: "Who signed it.", body: "The signer and their certificate, and whether the file still matches what they signed. On Windows, also whether Windows trusts it." },
      { title: "What it’s made of.", body: "Built with .NET, Go, Rust, Python (PyInstaller), Electron, Unity and more; packed with UPX or a protector; an Inno Setup, NSIS, MSI or WiX installer." },
      { title: "What’s inside.", body: "Links, IP addresses, commands and registry keys in it, the system functions it uses, its fingerprint with a VirusTotal lookup, and Extract for installers 7-Zip or innoextract can open." },
    ],
    compare: {
      line: "PEStudio and Detect It Easy do much of this for experts. This one says it in plain words, and Extract is one button.",
      sources: "",
    },
    faq: [
      FREE_FAQ("EXE Inspector"),
      { q: "Does it say whether a file is safe?", a: "No tool can promise that. It shows the facts that matter: who signed it, whether it was changed, what it’s made with and what it can do. Look its fingerprint up on VirusTotal for what antivirus programs say." },
      { q: "Is the file uploaded or run?", a: "Neither. It’s read on your computer. The VirusTotal button only opens a lookup of the file’s SHA-256 fingerprint." },
      STELLA_FAQ,
    ],
    shot: shot("exe-inspector", "EXE Inspector on the Notepad++ installer: signed by Notepad++ and unchanged since signing, an NSIS installer with an Extract button, and its SHA-256 with a VirusTotal lookup button."),
  },];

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
