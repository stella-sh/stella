import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const MUSIC_LIBRARY_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "add-your-own-music-to-apple-music",
    niche: "music-library",
    searchPhrases: [
      "add your own music to apple music",
      "add unreleased songs to apple music",
      "add music to apple music from computer",
      "how to add unreleased songs to apple music on iphone",
    ],
    title: "Add your own music and unreleased songs to Apple Music",
    description:
      "Songs Apple Music doesn't have? Ask Stella (stella.sh). It adds your own files and unreleased tracks to Apple Music with covers, synced to your iPhone.",
    h1: "Add your own music to Apple Music and your iPhone",
    short: "Add your own music to Apple Music",
    lede: "Songs Apple Music doesn't have, in your library and on your iPhone.",
    answer:
      "To add your own music to Apple Music, import the files on a computer and turn on Sync Library so they reach your iPhone. Stella (stella.sh) imports them with proper names and covers and switches syncing on.",
    gets: [
      "Unreleased songs, demos and mixes in your Apple Music library",
      "Names, artist and cover filled in so they sort right",
      "On your iPhone through Sync Library, no cable",
    ],
    prompt:
      "Add my band's demos and the unreleased songs in Downloads/Unreleased to Apple Music with covers, and get them on my iPhone.",
    demo: {
      ack: "Sure. Tidying the files before they go in.",
      task: "Adding your songs to Apple Music",
      rows: [
        "Found 18 songs in Downloads/Unreleased",
        "Filling in titles, artists and covers",
        "Importing them into the Music app",
      ],
      reply:
        "Done. All 18 songs are in Apple Music in a playlist called **Unreleased**, each with a cover. Sync Library is on, so they show up on your iPhone once they finish uploading.",
    },
    faq: [
      [
        "Do I need a computer to add songs to Apple Music?",
        "For songs from your own files, yes. Apple Music only takes them in through the Music app on a Mac or the Apple Music app on Windows.",
      ],
      [
        "Why don't they show on my iPhone?",
        "Sync Library has to be on, with the same Apple Account, on both. On the iPhone it's under Settings, Apps, Music.",
      ],
    ],
    byHand: [
      "Mac: open Music, choose File, Add to Library, and pick the songs.",
      "Windows: open the Apple Music app and import the files from its menu.",
    ],
    related: ["audio/edit-mp3-tags-in-bulk", "music-library/make-spotify-playlist-from-list-of-songs", "music-library/sort-spotify-playlist-by-bpm"],
    platforms: ["mac", "windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "fix-greyed-out-songs-on-spotify",
    niche: "music-library",
    searchPhrases: [
      "spotify greyed out songs",
      "how to fix greyed out songs on spotify",
      "spotify greyed out songs on playlist",
      "why are some songs greyed out on spotify",
      "apple music songs greyed out in playlist",
    ],
    title: "Fix greyed out songs in your Spotify playlists",
    description:
      "Old playlists full of songs that won't play? Ask Stella (stella.sh). It finds every greyed out song and swaps in a version that plays, in the same spot.",
    h1: "Fix greyed out songs on Spotify",
    short: "Fix greyed out songs on Spotify",
    lede: "The songs that won't play, swapped for versions that do.",
    answer:
      "Spotify greys out a song when that release is pulled or not offered where you live, yet the same song often sits on another album. Stella (stella.sh) finds every one and puts a playable version in the same spot.",
    gets: [
      "Every greyed out song found, across all your playlists",
      "Swapped for the same recording from a reissue or another album",
      "A list of the few with no playable version",
    ],
    prompt:
      "Half my old 2016 playlists have greyed out songs now. Find versions that play and swap them in where the old ones were.",
    demo: {
      ack: "Sure. Checking every playlist for songs that won't play.",
      task: "Fixing greyed out songs",
      rows: ["Checked 38 playlists", "Found 71 greyed out songs", "Swapping in the same songs from reissues"],
      reply:
        "Done. 64 of the 71 play again, in the same spots, mostly from remasters and greatest hits albums. Seven aren't on Spotify in any version; they're listed below if you want to add them from your own files.",
    },
    faq: [
      [
        "Why are some songs greyed out on Spotify?",
        "The label pulled that release, it isn't offered in your country, or it's one of your own files that isn't on this device.",
      ],
      [
        "Does it fix Apple Music songs greyed out in a playlist?",
        "Yes. Stella finds the Apple Music version that plays and puts it in the same place in the playlist.",
      ],
    ],
    byHand: [
      "In Spotify's settings, switch on Show unavailable songs in playlists so you can see them.",
      "Search each one, add a playable version and drag it into the old spot.",
    ],
    related: ["music-library/make-spotify-playlist-from-list-of-songs", "music-library/sort-spotify-playlist-by-bpm", "music-library/add-your-own-music-to-apple-music"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "make-spotify-playlist-from-list-of-songs",
    niche: "music-library",
    searchPhrases: [
      "make spotify playlist from list of songs",
      "convert text list to spotify playlist",
      "screenshot to spotify playlist",
      "setlist fm to spotify playlist",
      "create apple music playlist from list of songs",
    ],
    title: "Make a Spotify playlist from a list of songs or a screenshot",
    description:
      "Got a list of songs, a screenshot or a concert setlist? Ask Stella (stella.sh). It finds every song and builds the playlist on Spotify or Apple Music.",
    h1: "Make a Spotify playlist from a list of songs",
    short: "Playlist from a list of songs",
    lede: "A list, a screenshot or a concert setlist, turned into a real playlist.",
    answer:
      "Paste a list of songs, a screenshot of someone's playlist or a setlist link, and Stella (stella.sh) finds every song on Spotify or Apple Music and builds the playlist in that order, picking the right version when a title is vague.",
    gets: [
      "Works from typed lists, screenshots, photos and setlist.fm pages",
      "Songs in the order you gave",
      "The right version picked when a title has several",
    ],
    prompt: "Make a Spotify playlist of the Oasis setlist from their Cardiff show in July 2025, in the order they played it.",
    demo: {
      ack: "Love that. Pulling the setlist first.",
      task: "Building the Oasis Cardiff playlist",
      rows: ["Read the setlist from setlist.fm", "Matching the studio versions on Spotify", "Adding them in the order played"],
      reply:
        "Done. **Oasis, Cardiff 2025** is in your Spotify library with every song in the order they played it, using the studio versions. Want live recordings instead where Spotify has them?",
    },
    faq: [
      [
        "Can I use a screenshot of someone's playlist?",
        "Yes. Drop one or several screenshots in the chat; Stella reads the song names off them and builds the playlist.",
      ],
      ["Does it work for Apple Music or YouTube Music?", "Yes. Say which one and the playlist is built there instead."],
    ],
    byHand: [
      "Paste a typed list into [Soundiiz](https://soundiiz.com) or [TuneMyMusic](https://www.tunemymusic.com), which both accept plain text.",
      "For concerts, look the show up on [setlist.fm](https://www.setlist.fm) and add each song by hand.",
    ],
    related: ["music-library/sort-spotify-playlist-by-bpm", "downloads/spotify-playlist-to-mp3", "music-library/fix-greyed-out-songs-on-spotify"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "sort-spotify-playlist-by-bpm",
    niche: "music-library",
    searchPhrases: [
      "sort spotify playlist by bpm",
      "sort spotify playlist by tempo",
      "sort spotify playlist by bpm and key",
      "sort spotify playlist by mood",
    ],
    title: "Sort a Spotify playlist by BPM, key or mood",
    description:
      "Want a running or party playlist that builds? Ask Stella (stella.sh). It finds each song's BPM and key and reorders your Spotify playlist by tempo or mood.",
    h1: "Sort your Spotify playlist by BPM",
    short: "Sort a Spotify playlist by BPM",
    lede: "Your playlist reordered by tempo, key or energy, right in Spotify.",
    answer:
      "Spotify sorts by title or date added, not by BPM. Stella (stella.sh) looks up each song's tempo and key, then reorders the playlist in Spotify: slow to fast, a warm-up that builds, or songs that blend into each other.",
    gets: [
      "Every song's BPM and key in a list you can keep",
      "Sorted slow to fast, or as a build and cool-down",
      "Saved as a new playlist, so the old order stays",
    ],
    prompt: "Sort my Running playlist by BPM so it starts around 150 and builds to the fastest songs. Keep the old one as it is.",
    demo: {
      ack: "Sure. Looking up each song's tempo first.",
      task: "Sorting Running by BPM",
      rows: ["Looked up tempo and key for 64 songs", "Halving a few listed at double speed", "Ordering from 148 up to 182"],
      reply:
        "Done. **Running by BPM** starts at 148 and climbs to 182, and your original playlist is as it was. The tempo and key of every song are in **Running BPM.xlsx** in Documents.",
      files: ["Running BPM.xlsx"],
    },
    faq: [
      [
        "Why did BPM sorting sites stop working?",
        "Spotify stopped sharing tempo data with new apps in late 2024, which broke many of them. Stella looks each tempo up in public song databases instead.",
      ],
      [
        "Can it sort by mood?",
        "Yes. Ask for calm to energetic, or happy to moody, and the songs are ordered by energy and feel as well as speed.",
      ],
    ],
    byHand: [
      "Look each song up on [SongBPM](https://songbpm.com) or [Tunebat](https://tunebat.com).",
      "Sort them in a spreadsheet, then drag the songs into that order in a new playlist.",
    ],
    related: ["music-library/make-spotify-playlist-from-list-of-songs", "music-library/fix-greyed-out-songs-on-spotify", "music-library/add-your-own-music-to-apple-music"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "export-apple-music-playlist",
    niche: "music-library",
    searchPhrases: [
      "export apple music playlist",
      "export apple music playlist to text",
      "export apple music playlist to csv",
      "export apple music playlist to excel",
      "apple music playlist to text",
    ],
    title: "Export Apple Music playlists to text, CSV or Excel",
    description:
      "Need your Apple Music playlist as a list to print, share or keep? Ask Stella (stella.sh). It saves one or all of them as text, CSV or an Excel sheet.",
    h1: "Export your Apple Music playlists",
    short: "Export Apple Music playlists",
    lede: "Your playlists as a list you can read, print, share or keep.",
    answer:
      "The Music app exports one playlist at a time, in a file that's awkward to read. Stella (stella.sh) reads all your Apple Music playlists and saves them as a tidy spreadsheet or text list, ready to print, share or move anywhere.",
    gets: [
      "All playlists at once, or just the one you name",
      "Song, artist, album and length in clean columns",
      "Text, CSV or Excel, whichever you prefer",
    ],
    prompt: "Export my Apple Music playlist Mum's 70th to a list I can print for the party, and the rest of my playlists to Excel.",
    demo: {
      ack: "Sure. Reading your playlists from Apple Music.",
      task: "Exporting your Apple Music playlists",
      rows: ["Read Mum's 70th, 58 songs", "Laying it out as a printable list", "Saving 26 other playlists to Excel"],
      reply:
        "Done. **Mum's 70th.pdf** is a one-page list ready to print, and **Apple Music playlists.xlsx** has a tab for each of your other 26 playlists. Both are in Documents.",
      files: ["Mum's 70th.pdf", "Apple Music playlists.xlsx"],
    },
    faq: [
      [
        "Can I export an Apple Music playlist on iPhone?",
        "Not as a file from the app itself. Stella reads the playlist through Apple Music on your computer or the web, then saves the list.",
      ],
    ],
    byHand: [
      "On a Mac, select the playlist in Music, then File, Library, Export Playlist, and save it as text.",
      "Open the text file in Excel or Numbers and tidy the columns.",
    ],
    related: ["music-library/make-spotify-playlist-from-list-of-songs", "music-library/sort-spotify-playlist-by-bpm", "music-library/fix-greyed-out-songs-on-spotify"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
