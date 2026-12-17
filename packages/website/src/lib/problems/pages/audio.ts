import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const AUDIO_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "edit-mp3-tags-in-bulk",
    niche: "audio",
    searchPhrases: [
      "edit mp3 tags in bulk",
      "edit mp3 metadata",
      "mp3 tag editor",
      "add album art to mp3",
      "mp3 showing unknown artist",
    ],
    title: "Edit MP3 tags in bulk and add the album art",
    description:
      "MP3s showing Unknown Artist with no cover? Ask Stella (stella.sh) to fill in titles, artists, albums and album art for a whole folder at once.",
    h1: "Edit MP3 tags in bulk (and add the album art)",
    short: "Edit MP3 tags in bulk",
    lede: "Every song showing its title, artist and cover, not Unknown Artist.",
    answer:
      "To edit MP3 tags in bulk, fill them in from the file and folder names and add the cover to every song at once. Stella (stella.sh) does a whole album that way for you.",
    gets: [
      "Titles, artist, album and track numbers in every song",
      "The album cover added to each file",
      "The music itself left exactly as it was",
    ],
    prompt:
      "My Larkspur Trio album shows Unknown Artist and no cover. Fill in the song info from the file names and add the cover from the folder.",
    demo: {
      ack: "Sure. Filling in the album now.",
      task: "Tagging the Larkspur Trio album",
      rows: [
        "Reading the folder and file names",
        "Writing titles, artist and track numbers",
        "Adding cover.jpg to all 12 songs",
      ],
      reply:
        "Done. All 12 songs on Night Ferry now show the artist, year, track numbers and cover. Genre and composer are empty; tell me what to put.",
    },
    faq: [
      ["Why do my MP3s show Unknown Artist?", "The files have no artist tag inside them. Players read the tags stored in each file, not the file name."],
      ["Is there a batch MP3 tag editor?", "Yes. Mp3tag is free on Windows and edits many files at once. On a Mac, the Music app sets artist, album and cover for many songs together."],
    ],
    byHand: [
      "Windows: drag the album into the free [Mp3tag](https://www.mp3tag.de/en/), select all, then Convert, Filename - Tag with a pattern like %track% %title%.",
      "Type the artist, album and year once, right-click the cover box, choose Add cover, then press Ctrl+S.",
      "Mac: in Music, select all the songs, choose Song, Info, and set Artist, Album and Artwork once.",
    ],
    related: ["audio/convert-flac-to-mp3", "audio/transcribe-voice-memos-to-text"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "convert-flac-to-mp3",
    niche: "audio",
    searchPhrases: [
      "convert flac to mp3",
      "flac to mp3",
      "flac to mp3 converter",
      "convert flac to mp3 mac",
      "convert flac to mp3 keep album art",
    ],
    title: "Convert FLAC to MP3 and keep the tags and album art",
    description:
      "Car or phone won't play FLAC? Ask Stella (stella.sh) to turn a whole album into MP3s with the song names, track numbers and album art kept.",
    h1: "Convert FLAC to MP3, keeping the song names and album art",
    short: "Convert FLAC to MP3",
    lede: "Your FLAC album as MP3s that play in the car, names and cover intact.",
    answer:
      "To convert FLAC to MP3 and keep the album art, use a converter that copies the song details, such as the free fre:ac. Stella (stella.sh) converts a whole album and leaves the FLACs untouched.",
    gets: [
      "High-quality MP3s that car stereos play",
      "Song names, track numbers and cover carried over",
      "Your FLACs kept as they were",
    ],
    prompt:
      "Convert my Marisol Vega FLAC album to MP3 so it plays in my car. Keep the song names and album art.",
    demo: {
      ack: "On it. Converting the album to MP3.",
      task: "Converting Coastline Sessions to MP3",
      rows: ["Reading the 10 FLAC songs", "Making 320 kbps MP3s", "Copying names, track numbers and cover"],
      reply:
        "Done. All 10 songs are in **Marisol Vega - Coastline Sessions (MP3)**, next to the album, with names and cover in place. Copy that folder to a USB stick for the car.",
      files: ["Marisol Vega - Coastline Sessions (MP3)"],
    },
    faq: [
      ["Does converting FLAC to MP3 lose quality?", "A little, but at 256 to 320 kbps most people can't hear it in a car. Keep the FLACs for full quality."],
      ["Why does my car show Track 01 instead of song names?", "The converter didn't copy the song details. Convert again with one that does, like fre:ac."],
    ],
    byHand: [
      "Install the free [fre:ac](https://www.freac.org) on Windows, Mac or Linux and add the FLAC files.",
      "Choose the MP3 encoder at 256 or 320 kbps, pick an output folder and start. Tags and cover carry over.",
      "On a Mac, the free XLD does the same. The Music app can't open FLAC.",
    ],
    related: ["audio/edit-mp3-tags-in-bulk", "audio/split-audio-into-equal-parts", "video/extract-audio-from-mp4"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "transcribe-voice-memos-to-text",
    niche: "audio",
    searchPhrases: [
      "transcribe voice memos to text",
      "transcribe audio to text",
      "transcribe audio to text free",
      "transcribe voice memos",
      "transcribe audio on my computer without uploading",
    ],
    title: "Transcribe voice memos to text, free and on your computer",
    description:
      "Want your voice memos as text? Ask Stella (stella.sh) to transcribe a whole folder for free on your own computer, one tidy text file per memo.",
    h1: "Transcribe voice memos to text",
    short: "Transcribe voice memos to text",
    lede: "Your voice memos as text you can read, search and copy.",
    answer:
      "For free voice memo transcripts, open each memo in Voice Memos on a Mac or iPhone. Stella (stella.sh) transcribes a whole folder at once on your computer.",
    gets: ["One text file per memo", "All of them on one page, with a summary of each", "Names marked for you to check"],
    prompt:
      "Turn the voice memos in my Downloads into text I can read, and tell me what each one is about.",
    demo: {
      ack: "Sure. Transcribing your memos now.",
      task: "Transcribing your voice memos",
      rows: [
        "Finding 4 memos in Downloads",
        "Turning speech into text on your computer",
        "Writing a one-line summary of each",
      ],
      reply:
        "Done. Your 4 memos are in **Voice memo transcripts**, one file each, plus a page with all of them. Check the spelling of two names.",
      files: ["Voice memo transcripts"],
    },
    faq: [
      ["Can I transcribe voice memos for free?", "Yes. Voice Memos on macOS 15 and iOS 18 shows a free transcript for each memo. Stella does a whole folder for free on your computer."],
      ["Does my audio get uploaded?", "No. The speech is turned into text on your own computer."],
    ],
    byHand: [
      "Mac (macOS 15) or iPhone (iOS 18): open a memo in Voice Memos, tap the transcript button and copy the text.",
      "With Microsoft 365, use Word for the web: Home, Dictate, Transcribe, Upload audio.",
      "Free Whisper apps run on your own computer and handle many files.",
    ],
    related: ["audio/edit-mp3-tags-in-bulk", "audio/remove-background-music-from-video"],
    platforms: ["windows", "mac", "linux"],
    costNote:
      "Yes. Stella uses a free speech tool on your computer.",
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "make-audiobook-with-chapters",
    niche: "audio",
    searchPhrases: [
      "combine mp3 into audiobook",
      "mp3 to m4b",
      "m4b converter",
      "audiobook maker",
      "how to combine multiple mp3 files into one audiobook",
    ],
    title: "Combine MP3 chapters into one M4B audiobook with chapters",
    description:
      "Audiobook in a pile of chapter MP3s? Ask Stella (stella.sh) to join them into one M4B with named chapters, with the cover and author kept.",
    h1: "Combine MP3 chapters into one audiobook with chapters",
    short: "Make an audiobook with chapters",
    lede: "One audiobook file with chapters that remembers where you stopped.",
    answer:
      "To combine MP3 chapters into an audiobook, join them into one M4B file with a chapter mark where each one starts. Stella (stella.sh) does it from your chapter files, names each chapter and adds the cover.",
    gets: [
      "One M4B file your audiobook app understands",
      "Each chapter named, not just numbered",
      "The cover, title and author included",
    ],
    prompt:
      "My audiobook is a pile of chapter MP3s in Downloads. Make it one audiobook file with chapters so my app remembers my place.",
    demo: {
      ack: "Happy to. Joining the chapters now.",
      task: "Making your audiobook",
      rows: ["Putting 8 chapters in order", "Marking where each chapter starts", "Adding the cover and author"],
      reply:
        "Done. **The Lantern Keeper of Gull Point.m4b** has all 8 chapters, from “The Letter” to “Home”, and the cover. Your chapter MP3s are unchanged.",
      files: ["The Lantern Keeper of Gull Point.m4b"],
    },
    faq: [
      ["What is an M4B file?", "An audio file marked as an audiobook. Apps show its chapters and remember where you stopped."],
      ["Can I combine multiple M4B files into one?", "Yes. Ask Stella to join the parts into one M4B, with a chapter at the start of each."],
    ],
    byHand: [
      "Mac and Windows have no free built-in tool for this. Paid apps like Audiobook Builder take the MP3s and export an M4B.",
      "On iPhone, drag the M4B into Books through Finder or the Apple Devices app.",
      "On Android, open it in an app that reads M4B chapters, such as Smart AudioBook Player.",
    ],
    related: ["audio/edit-mp3-tags-in-bulk", "audio/remove-background-music-from-video", "audio/convert-flac-to-mp3"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "remove-background-music-from-video",
    niche: "audio",
    searchPhrases: [
      "remove background music from video",
      "remove background music from video but keep voice",
      "isolate voice from video",
      "remove music from video keep sound effects",
      "isolate voice from audio",
    ],
    title: "Remove background music from a video and keep the voice",
    description:
      "Want the talking without the song behind it? Ask Stella (stella.sh) to remove the background music from your video and keep every word clear.",
    h1: "Remove the background music from a video, keep the voice",
    short: "Remove background music, keep the voice",
    lede: "The same video with the song gone and every word still there.",
    answer:
      "To remove background music from a video, split the sound into voice and music with an AI separator, then keep only the voice. Stella (stella.sh) does that and puts the clean voice back on your video.",
    gets: [
      "Just the voice, with the music gone",
      "A voice-only audio file as well",
      "The picture untouched and in sync",
    ],
    prompt:
      "Take the background music out of vlog-paris.mp4 in Videos. I want to keep my voice and put a different song on later.",
    demo: {
      ack: "On it. Pulling your voice away from the music.",
      task: "Removing music from vlog-paris",
      rows: [
        "Splitting voice from music",
        "Cleaning traces of music between words",
        "Putting the voice back on the video",
      ],
      reply:
        "Done. **vlog-paris (voice only).mp4** is next to the original, with the music gone and your voice clear. A voice-only WAV is there too, ready to lay a new song under.",
      files: ["vlog-paris (voice only).mp4", "vlog-paris voice.wav"],
    },
    faq: [
      ["Can I remove the music but keep sound effects?", "Yes. Ask to keep the effects and the sound is split into voice, music and everything else. Only the music goes."],
      ["Can I isolate a voice from an audio file?", "Yes. Give it an MP3 or WAV instead of a video and you get the voice on its own."],
    ],
    byHand: [
      "Save the video's sound as a WAV, open it in the free Ultimate Vocal Remover, pick an MDX-Net model and tick Vocals Only.",
      "Online, LALAL.AI and Moises split voice from music, with a few free minutes.",
      "Mute the original sound in CapCut or DaVinci Resolve and lay the voice file back under the picture.",
    ],
    related: ["audio/make-audiobook-with-chapters", "audio/convert-flac-to-mp3", "audio/edit-mp3-tags-in-bulk"],
    lastChecked: "2026-11-24",
  }),
];
