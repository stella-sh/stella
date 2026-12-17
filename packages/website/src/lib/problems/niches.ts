import type { Niche } from "./types";

export const NICHES: Niche[] = [
  {
    slug: "game-mods",
    recommended: "claude",
    needsTopModel: true,
    name: "Game mods",
    h1: "Game mods, checked, installed and working.",
    title: "Game mods: get them in your game, fixed or made for you",
    description:
      "Mods for GTA, Skyrim, Minecraft, Sims 4 and more: found, checked for malware, installed, fixed or made for you by Stella (stella.sh) on your PC.",
    intro:
      "Pick your game, say what you want, and play it. In a browser, Claude, Gemini or ChatGPT can only write out steps. Stella (stella.sh) puts that same AI on your PC to find mods, check them for malware before anything runs, install them, fix clashes and make your own.",
    planBody:
      "In a browser tab they can only write out steps. Stella puts that same AI on your PC: it finds mods, checks them for malware before anything runs, installs them, fixes clashes and makes new ones for you.",
    sections: [
      { title: "Grand Theft Auto and Red Dead.", slugs: ["mod-rdr2"] },
      { title: "Skyrim, Fallout and Starfield.", slugs: ["mod-skyrim", "install-skse"] },
      { title: "Big adventures.", slugs: ["cyberpunk-mods-not-working-after-2-5"] },
      { title: "Minecraft.", slugs: ["install-minecraft-mods", "install-sodium-iris-minecraft-1-21-fabric", "install-minecraft-shaders", "make-a-minecraft-mod", "install-minecraft-resource-pack", "back-up-minecraft-worlds"] },
      { title: "Mod managers and making your own.", slugs: ["ai-mod-maker"] },
    ],
  },
  {
    slug: "video",
    recommended: "claude",
    name: "Videos for TikTok and YouTube",
    h1: "Finished videos from your raw clips.",
    title: "Video editing made easy: TikToks, Reels, Shorts and YouTube",
    description:
      "Turn raw clips into finished TikToks, Reels, Shorts and YouTube videos: cuts, captions, music, B-roll and vertical crops. Just ask Stella (stella.sh).",
    intro:
      "Drop in your clips and say what you want. Stella (stella.sh) edits it into a finished video.",
    sections: [
      { title: "Finished TikToks, Reels and Shorts.", slugs: ["auto-reframe-video", "sync-video-to-music-beat"] },
      { title: "Convert, trim and join video files.", slugs: ["extract-audio-from-mp4", "trim-video-without-reencoding", "join-mp4-without-reencoding", "convert-hdr-video-to-sdr"] },
      { title: "Cuts, captions and sound.", slugs: ["reverse-video"] },
    ],
  },
  {
    slug: "emulation",
    recommended: "gemini",
    needsTopModel: true,
    name: "Emulators and retro games",
    h1: "Console and retro games, on your computer.",
    title: "Emulators made easy: Switch, PS2, PS3, 3DS, GameCube, RetroArch",
    description:
      "Set up Switch, PS2, PS3, 3DS, GameCube and RetroArch emulators, fix stutter and controllers, patch ROMs and move saves. Just ask Stella (stella.sh).",
    intro:
      "Say which console and which game. Stella (stella.sh) sets up the emulator, the controller and the saves.",
    sections: [
      { title: "Nintendo Switch and 3DS.", slugs: ["set-up-azahar-3ds-emulator"] },
      { title: "PlayStation.", slugs: ["pcsx2-stuttering-fix"] },
    ],
  },
  {
    slug: "pc-gaming",
    recommended: "claude",
    needsTopModel: true,
    name: "PC and gaming fixes",
    h1: "A PC that runs games smoothly.",
    title: "PC gaming fixes: FPS drops, stutter, crashes, drivers, temps",
    description:
      "Fix FPS drops, stutter, crashes and black screens, update graphics drivers, cool a hot PC and sort monitors, sound and controllers. Just ask Stella (stella.sh).",
    intro:
      "Say what's wrong with your PC or your game. Stella (stella.sh) finds the cause and fixes it.",
    sections: [
      { title: "FPS drops, stutter and crashes.", slugs: ["black-screen-when-launching-games"] },
    ],
  },
  {
    slug: "streaming",
    recommended: "claude",
    name: "Streaming and OBS",
    h1: "Go live looking and sounding right.",
    title: "Streaming made easy: OBS setup, audio, scenes and dropped frames",
    description:
      "Set up OBS scenes, split game and Discord audio, make your mic sound good and fix dropped frames or lag on Twitch, YouTube and Kick. Just ask Stella (stella.sh).",
    intro:
      "Say what you stream and what's wrong. Stella (stella.sh) sets up OBS and fixes it.",
    sections: [
      { title: "Go live.", slugs: ["capture-card-obs-setup"] },
    ],
  },
  {
    slug: "make-games",
    recommended: "claude",
    needsTopModel: true,
    name: "Make your own game",
    h1: "Your own game, from your idea.",
    title: "Make your own game without coding: Roblox, Ren'Py, browser games",
    description:
      "Make a Roblox game, a visual novel, a small browser game or a Minecraft datapack from your idea, and change it by asking. Just ask Stella (stella.sh).",
    intro:
      "Describe the game you want to play. Stella (stella.sh) makes it and changes it when you ask.",
    sections: [
      { title: "Roblox and browser games.", slugs: ["xqc-claude-swarm-it"] },
      { title: "Fortnite and Minecraft.", slugs: ["make-a-fortnite-map"] },
    ],
  },
  {
    slug: "sideloading",
    recommended: "gemini",
    needsTopModel: true,
    name: "Phone, VR and console mods",
    h1: "Apps and mods on your phone, headset and console.",
    title: "Sideloading made easy: iPhone, Android, Quest and handhelds",
    description:
      "Sideload apps on iPhone with AltStore or SideStore, patch Android apps, add Quest mods with SideQuest and set up handhelds. Just ask Stella (stella.sh).",
    intro:
      "Say what you want on your device. Stella (stella.sh) sets it up from your computer.",
    sections: [
      { title: "iPhone and iPad.", slugs: ["sidestore-setup"] },
      { title: "Android.", slugs: ["youtube-revanced"] },
      { title: "Consoles and handhelds.", slugs: ["how-to-mod-3ds"] },
    ],
  },
  {
    slug: "downloads",
    recommended: "gemini",
    name: "Download and convert media",
    h1: "Save the video, the playlist, the song.",
    title: "Download videos and music made easy: YouTube, TikTok, Twitch",
    description:
      "Save YouTube videos and playlists, TikToks, Twitch VODs and podcasts, rip CDs and DVDs, and fix files that won't play. Just ask Stella (stella.sh).",
    intro:
      "Paste the link or say what you want to keep. Stella (stella.sh) saves it in a format that plays.",
    sections: [
      { title: "YouTube.", slugs: ["export-youtube-playlist-to-csv", "archive-your-youtube-uploads"] },
    ],
  },
  {
    slug: "ebooks",
    recommended: "claude",
    name: "Kindle and fanfic",
    h1: "Your library, on your Kindle.",
    title: "Kindle made easy: fanfic to EPUB, Calibre, covers and reading stats",
    description:
      "Save AO3 fanfic as EPUBs with covers, send books to Kindle, tidy a Calibre library and see your reading stats. Just ask Stella (stella.sh).",
    intro:
      "Say what you want to read and where. Stella (stella.sh) gets it there, tidy and with covers.",
    sections: [
      { title: "Fanfic.", slugs: ["ao3-to-kindle"] },
      { title: "A tidy library.", slugs: ["export-kindle-library-list"] },
    ],
  },
  {
    slug: "music-library",
    recommended: "claude",
    name: "Spotify and Apple Music",
    h1: "Your music, in the app you use.",
    title: "Music library made easy: Spotify, Apple Music and local files",
    description:
      "Move playlists between Spotify, Apple Music and YouTube Music, add local files and unreleased tracks, and tidy your library. Just ask Stella (stella.sh).",
    intro:
      "Say which app and which music. Stella (stella.sh) moves it, adds it and tidies it.",
    sections: [
      { title: "Fixing and building playlists.", slugs: ["make-spotify-playlist-from-list-of-songs", "sort-spotify-playlist-by-bpm"] },
    ],
  },
  {
    slug: "photos-files",
    name: "Photos and files",
    h1: "Photos and files, put in order.",
    title: "Photos and files: convert, resize, de-duplicate, sort, rename",
    description:
      "Convert HEIC, WebP, TIFF or RAW to JPG, remove backgrounds, split scans, watermark or date-stamp photos, fix dates and duplicates. Just ask Stella (stella.sh).",
    intro:
      "Convert, sort, fix and tidy hundreds of photos in one go. Just ask Stella (stella.sh).",
  },
  {
    slug: "files-folders",
    name: "Files and folders",
    h1: "Files and folders, opened and tidied.",
    title: "Files and folders: open RAR and 7z, unzip, rename, search",
    description:
      "Open RAR and 7z files, unzip many zips at once, merge PDFs, rename files in bulk, search inside documents and split folders for email. Just ask Stella (stella.sh).",
    intro:
      "Open it, rename it, find it, shrink it. Tell Stella (stella.sh) what you need done with your files.",
  },
  {
    slug: "audio",
    recommended: "claude",
    name: "Podcasts, audio and music",
    h1: "Podcasts and recordings that sound finished.",
    title: "Audio made easy: podcast editing, clean-up, stems and music files",
    description:
      "Edit and mix a podcast, clean up noisy recordings, split vocals and stems, convert and tag music, and make ringtones or audiobooks. Just ask Stella (stella.sh).",
    intro:
      "Bring the recording and say what it needs. Stella (stella.sh) edits it, cleans it up and hands it back.",
    sections: [
      { title: "Convert, split and join audio files.", slugs: ["transcribe-audio-with-timestamps", "split-audio-into-equal-parts", "join-audio-with-crossfade", "match-voice-volume-across-recordings"] },
      { title: "Convert and tag music files.", slugs: ["convert-flac-to-mp3", "edit-mp3-tags-in-bulk"] },
      { title: "Split, join, ringtones and audiobooks.", slugs: ["make-audiobook-with-chapters"] },
    ],
  },
  {
    slug: "contacts-calendar-email",
    name: "Contacts, calendars and email",
    h1: "Contacts, calendars and email, converted.",
    title: "Contacts, calendar and email files: VCF, CSV, ICS, EML",
    description:
      "Convert contacts between CSV and VCF, merge duplicate contacts, turn a calendar into a spreadsheet and saved emails into one PDF. Just ask Stella (stella.sh).",
    intro:
      "Contacts, calendars and emails moved, cleaned up or turned into a file by Stella (stella.sh).",
  },
  {
    slug: "chats-data-exports",
    name: "Chats and data exports",
    h1: "Read the data apps give you.",
    title: "Chat and data exports: WhatsApp, Messenger, Instagram, Spotify",
    description:
      "Turn a WhatsApp or Messenger export into a readable PDF, see who doesn't follow you back on Instagram, or your all-time Spotify stats, from your own data download.",
    intro:
      "Your chats and account downloads, turned into something you can read by Stella (stella.sh).",
  },
  {
    slug: "study",
    recommended: "claude",
    name: "College and study",
    h1: "Coursework, deadlines and revision, handled.",
    title: "College made easy: syllabus to calendar, Anki, citations, charts",
    description:
      "Put every deadline in your calendar, turn lectures into Anki decks, format APA or MLA, chart lab data and track applications. Just ask Stella (stella.sh).",
    intro:
      "Syllabi, lectures, sources and deadlines, turned into what you need by Stella (stella.sh).",
    sections: [
      { title: "Lectures, notes and revision.", slugs: ["print-flashcards-double-sided"] },
    ],
  },
  {
    slug: "hobbies",
    name: "Hobbies",
    h1: "Hobby files, rewritten or ready to print.",
    title: "Hobby how-tos: transpose chords, scale recipes, family trees",
    description:
      "Transpose a folder of chord sheets, scale recipes for a crowd and print a family tree chart from a GEDCOM file. Just ask Stella (stella.sh).",
    intro:
      "Chord sheets, recipes and family records, tidied up by Stella (stella.sh).",
  },
  {
    slug: "torrenting",
    recommended: "gemini",
    needsTopModel: true,
    name: "Torrenting",
    h1: "Torrents, set up, fixed and automated.",
    title: "Torrenting made easy: set up, fixed and sorted",
    description:
      "Set up qBittorrent, fix stuck or slow torrents, get new releases by themselves and sort it all for Plex. Just ask Stella (stella.sh).",
    intro:
      "Say what you want to download, or what's stuck. Stella (stella.sh) does the rest on your computer.",
  },
  {
    slug: "reverse-engineering",
    recommended: "gemini",
    needsTopModel: true,
    name: "Reverse engineering",
    h1: "Programs, games and files, taken apart.",
    title: "Reverse engineering made easy: just ask",
    description:
      "See what's inside a program, app, game or old file, or change it. Decompile, edit, patch and extract by asking Stella (stella.sh).",
    intro:
      "See what's inside a program, app or game, or change it. Give it to Stella (stella.sh) and ask.",
    sections: [
      {
        title: "Programs.",
        slugs: ["decompile-exe-to-source-code"],
      },
      { title: "Android, Java and scripts.", slugs: ["decompile-apk", "decompile-jar-file", "decompile-lua"] },
      { title: "Games.", slugs: ["decompile-unity-game", "extract-renpy-rpa", "extract-pak-files"] },
    ],
  },
];

export function getNiche(slug: string) {
  return NICHES.find((niche) => niche.slug === slug);
}
