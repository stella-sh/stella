import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const MUSIC_LIBRARY_PAGES: ProblemPage[] = [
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
    related: ["music-library/sort-spotify-playlist-by-bpm", "audio/edit-mp3-tags-in-bulk"],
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
    related: ["music-library/make-spotify-playlist-from-list-of-songs", "audio/edit-mp3-tags-in-bulk"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
