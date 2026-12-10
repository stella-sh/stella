import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const DOWNLOADS_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "download-youtube-videos",
    niche: "downloads",
    searchPhrases: [
      "how to download youtube videos",
      "save youtube video to computer",
      "download youtube videos windows",
      "yt-dlp how to download",
      "save youtube video as file",
    ],
    title: "Download YouTube videos to your computer, in full quality",
    description:
      "Want a YouTube video saved on your computer? Paste the link to Stella (stella.sh). It saves the video in the best quality, as an MP4 that plays anywhere.",
    h1: "Download YouTube videos to your computer",
    short: "Download YouTube videos",
    lede: "Paste a link, get the video saved as a file that plays anywhere.",
    answer:
      "The cleanest way to download YouTube videos is yt-dlp, the free tool most download sites quietly run. Stella (stella.sh) sets it up on your computer and saves the video in the best quality YouTube offers, as an MP4.",
    gets: ["The video at full resolution, up to 4K", "An MP4 your phone, TV and editor all play", "No ad-filled converter sites"],
    prompt:
      "Download this YouTube video in the best quality and put it in my Videos folder: youtube.com/watch?v=dQw4w9WgXcQ",
    demo: {
      ack: "Sure. Grabbing the best version YouTube has.",
      task: "Saving your YouTube video",
      rows: ["Setting up yt-dlp", "Fetching the 1080p picture and sound", "Joining them into one MP4"],
      reply:
        "Done. The video is in **Videos** at 1080p with full sound, named after its title. Send me any other link the same way.",
      files: ["Never Gonna Give You Up.mp4"],
    },
    faq: [
      ["How do I use yt-dlp to download a video?", "Install yt-dlp and ffmpeg, then give yt-dlp the video's link. Stella installs both, picks the best quality and keeps them up to date."],
      ["Why are my YouTube downloads only 360p or have no sound?", "YouTube keeps high quality picture and sound apart. A good download fetches both and joins them; cheap sites skip that step."],
    ],
    byHand: [
      "Install [yt-dlp](https://github.com/yt-dlp/yt-dlp), ffmpeg and Deno, which yt-dlp now needs for YouTube. On a Mac: brew install yt-dlp ffmpeg deno.",
      "Run yt-dlp -t mp4 followed by the link, from the folder you want it in.",
      "If it suddenly fails, update it with yt-dlp -U: YouTube changes often.",
    ],
    related: ["downloads/spotify-playlist-to-mp3", "downloads/download-instagram-reels", "downloads/download-youtube-subtitles-as-srt"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "download-instagram-reels",
    niche: "downloads",
    searchPhrases: [
      "download instagram reels to computer",
      "how to download instagram reels on mac",
      "download instagram reels chrome extension",
      "save instagram reel with sound",
      "download instagram reels in bulk",
    ],
    title: "Download Instagram Reels to your computer, with sound",
    description:
      "Want an Instagram Reel saved on your PC or Mac? Ask Stella (stella.sh). It saves the Reel in full quality with its sound, from a link or a whole profile.",
    h1: "Download Instagram Reels to your computer",
    short: "Download Instagram Reels",
    lede: "Reels saved as normal video files, sound and all.",
    answer:
      "Instagram has no download button for Reels on a computer, so most extensions screen-record or grab a blurry copy. Stella (stella.sh) saves the original file with its sound, using your own Instagram sign-in in the browser when a Reel needs it.",
    gets: ["The Reel in its original quality", "Sound included, not a silent clip", "One link, or all Reels from a profile"],
    prompt:
      "Save all the Reels from my bakery's Instagram page to a folder on my Mac so I have a backup of them.",
    demo: {
      ack: "On it. Opening your bakery's profile.",
      task: "Backing up your Instagram Reels",
      rows: ["Found 34 Reels on the profile", "Saving each with its sound", "Adding the caption to each name"],
      reply:
        "Done. All 34 Reels are in **Movies/Instagram Reels**, full quality with sound, named by date and caption. Ask again anytime to add the newest ones.",
    },
    faq: [
      ["How do I download Instagram Reels on Mac?", "Paste the Reel's link to Stella and it lands in Movies. By hand, yt-dlp works on a Mac too."],
      ["Why do downloaded Reels have no sound?", "Some tools save only the picture, which Instagram keeps apart from the audio. Saving both and joining them fixes it."],
    ],
    byHand: [
      "Install [yt-dlp](https://github.com/yt-dlp/yt-dlp) and ffmpeg, then run yt-dlp with the Reel's link.",
      "If Instagram asks for a login, add --cookies-from-browser chrome (or firefox, safari).",
    ],
    related: ["downloads/spotify-playlist-to-mp3", "downloads/download-youtube-videos", "downloads/download-youtube-subtitles-as-srt"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "spotify-playlist-to-mp3",
    niche: "downloads",
    searchPhrases: [
      "spotify playlist to mp3 files",
      "download spotify playlist to mp3 player",
      "get my spotify playlist as files",
      "spotify playlist to mp3 with album art",
      "move spotify playlist to usb",
    ],
    title: "Get your Spotify playlist as MP3 files, with covers",
    description:
      "Want your Spotify playlist on an MP3 player, USB stick or in the car? Ask Stella (stella.sh). You get every song as an MP3 with its title, artist and cover.",
    h1: "Get your Spotify playlist as MP3 files",
    short: "Spotify playlist to MP3 files",
    lede: "Your playlist as real song files for an MP3 player, USB or car.",
    answer:
      "Spotify keeps its offline songs locked inside the app, so they won't copy to anything else. Stella (stella.sh) reads your playlist, fetches each song as an MP3 and labels it with the right title, artist and album cover.",
    gets: ["Every song as an MP3, in playlist order", "Title, artist, album and cover on each", "A playlist file your player understands"],
    prompt:
      "Get my Spotify playlist Gym 2026 as MP3 files with covers, so I can put it on my running MP3 player.",
    demo: {
      ack: "Sure. Reading the playlist first.",
      task: "Turning Gym 2026 into MP3s",
      rows: ["Found 52 songs in Gym 2026", "Fetching each song as an MP3", "Adding titles, artists and covers"],
      reply:
        "Done. All 52 songs are in **Music/Gym 2026** as MP3s, numbered in playlist order with covers, plus a playlist file. Copy the folder to your player and they show up right.",
    },
    faq: [
      ["Why can't I copy Spotify downloads to a USB stick?", "Spotify's offline songs are scrambled and only open inside the Spotify app. You need regular MP3s instead."],
      ["Can I do my Liked Songs too?", "Yes. Liked Songs works like any other playlist once you're signed in to Spotify in your browser."],
    ],
    byHand: [
      "The free [spotDL](https://github.com/spotDL/spotify-downloader) reads a Spotify playlist and finds each song on YouTube Music.",
      "Install it with pip install spotdl, then run spotdl followed by the playlist link.",
      "Add --m3u to also get a playlist file for your player.",
    ],
    related: ["audio/edit-mp3-tags-in-bulk", "chats-data-exports/see-your-spotify-listening-history", "downloads/download-instagram-reels"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
