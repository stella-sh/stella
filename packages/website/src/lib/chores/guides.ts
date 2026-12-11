// Step-by-step chore guides. Sample outputs live in public/how-files/<slug>/.
import type { ChoreGuide } from "./types";

export const CHORE_GUIDES: ChoreGuide[] = [
  {
    "slug": "download-youtube-subtitles-as-srt",
    "niche": "downloads",
    "title": "Download YouTube subtitles as an SRT file",
    "description": "Save captions from your own YouTube video as a timed .srt file, without downloading the video.",
    "answer": "In YouTube Studio, open the caption track for a video you manage and download it as .srt. You’ll get the words and their timestamps in a file you can reuse.",
    "mac": [
      {
        "text": "Open [YouTube Studio](https://studio.youtube.com/) for your channel. Choose Subtitles, select the video, and find the published caption track for your language."
      },
      {
        "text": "Open the three-dot menu on the language row, then choose Download → .srt. If you see Edit instead, open it and choose Options → Download subtitles."
      },
      {
        "text": "Already have a .vtt? Put it in Downloads as captions.vtt. In Terminal, install FFmpeg with [Homebrew](https://brew.sh/) and convert it:",
        "code": "brew install ffmpeg\ncd \"$HOME/Downloads\"\nffmpeg -hide_banner -loglevel error -i captions.vtt captions.srt"
      }
    ],
    "windows": [
      {
        "text": "Open [YouTube Studio](https://studio.youtube.com/) for your channel. Choose Subtitles, select the video, and find the published caption track for your language."
      },
      {
        "text": "Open the three-dot menu on the language row, then choose Download → .srt. If you see Edit instead, open it and choose Options → Download subtitles."
      },
      {
        "text": "Already have a .vtt? Put it in Downloads as captions.vtt. In PowerShell, install FFmpeg with [WinGet](https://learn.microsoft.com/en-us/windows/package-manager/winget/). Then reopen PowerShell and run the last two lines:",
        "code": "winget install --id Gyan.FFmpeg -e\nSet-Location \"$HOME\\Downloads\"\nffmpeg -hide_banner -loglevel error -i captions.vtt captions.srt"
      }
    ],
    "common": [],
    "prompt": "Save the English captions from this video on my YouTube channel as an SRT file in Downloads without downloading the video.",
    "proof": {
      "text": "The sample SRT was converted from a synthetic VTT on Linux; all three captions kept their original start and end times.",
      "files": [
        {
          "name": "captions.srt",
          "href": "/how-files/download-youtube-subtitles-as-srt/captions.srt",
          "bytes": 174,
          "kind": "SRT subtitles"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "captions.srt",
          "text": "1\n00:00:00,250 --> 00:00:01,500\nThe demo starts here.\n\n2\n00:00:02,125 --> 00:00:03,875\nKeep the timing with the text.\n\n3\n00:00:04,000 --> 00:00:05,250\nNo video file needed."
        }
      ]
    },
    "related": [
      "downloads/download-youtube-playlist",
      "downloads/download-youtube-videos",
      "downloads/archive-your-youtube-uploads"
    ],
    "sources": [
      "https://support.google.com/youtube/answer/2734705?hl=en",
      "https://support.google.com/youtube/answer/2734698?hl=en",
      "https://uit.stanford.edu/accessibility/techniques/captions/caption-youtube",
      "https://cteresources.bc.edu/documentation/universal-design-for-learning/udl-in-practice/accessible-videos/using-youtube-to-caption-a-video/",
      "https://ffmpeg.org/download.html",
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install"
    ],
    "searchPhrases": [
      "download youtube subtitles srt",
      "download youtube subtitles srt youtube studio"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "archive-your-youtube-uploads",
    "niche": "downloads",
    "title": "Download all your YouTube uploads with Google Takeout",
    "description": "Back up videos you uploaded to your own YouTube channel. Use Google Takeout instead of downloading each upload from Studio.",
    "answer": "Use Google Takeout to download all the videos you uploaded. Google delivers them in their original format or as H.264 MP4s. Individual downloads from Studio are limited to 720p or 360p.",
    "mac": [
      {
        "text": "Open [Google Takeout](https://takeout.google.com/?hl=en) on the account that owns the channel. Choose Deselect all, select YouTube and YouTube Music, then open All YouTube data included and select only videos. Choose Next step → Export once → .zip → Create export."
      },
      {
        "text": "When Google emails you, download every ZIP. In Finder, double-click each ZIP to extract it."
      },
      {
        "text": "Open Takeout → YouTube and YouTube Music → videos. Play a sample and move the extracted folders to your backup drive. If the videos are missing, check whether you exported the right channel or Brand Account."
      }
    ],
    "windows": [
      {
        "text": "Open [Google Takeout](https://takeout.google.com/?hl=en) on the account that owns the channel. Choose Deselect all, select YouTube and YouTube Music, then open All YouTube data included and select only videos. Choose Next step → Export once → .zip → Create export."
      },
      {
        "text": "When Google emails you, download every ZIP. In File Explorer, right-click each ZIP and choose Extract All → Extract."
      },
      {
        "text": "Open Takeout → YouTube and YouTube Music → videos. Play a sample and move the extracted folders to your backup drive. If the videos are missing, check whether you exported the right channel or Brand Account."
      }
    ],
    "common": [],
    "prompt": "Back up the videos from my own YouTube channel using Google Takeout and keep the downloaded formats on my backup drive.",
    "proof": {
      "text": "A synthetic 24 KB archive extracted into a 1080p MP4 and a 720p WebM. Both matched the pre-ZIP files byte for byte.",
      "files": [
        {
          "name": "synthetic-takeout-uploads.zip",
          "href": "/how-files/archive-your-youtube-uploads/synthetic-takeout-uploads.zip",
          "bytes": 24164,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "synthetic-takeout-uploads.zip",
          "items": [
            {
              "name": "Takeout/YouTube and YouTube Music/videos/Blue slate.mp4",
              "bytes": 26401
            },
            {
              "name": "Takeout/YouTube and YouTube Music/videos/Green slate.webm",
              "bytes": 19661
            }
          ]
        }
      ]
    },
    "related": [
      "downloads/download-youtube-playlist",
      "downloads/export-youtube-playlist-to-csv",
      "downloads/download-youtube-subtitles-as-srt"
    ],
    "sources": [
      "https://support.google.com/youtube/answer/56100?hl=en",
      "https://support.google.com/accounts/answer/3024190?hl=en",
      "https://takeout.google.com/?hl=en",
      "https://support.apple.com/guide/mac-help/zip-and-unzip-files-and-folders-on-mac-mchlp2528/mac",
      "https://support.microsoft.com/en-us/windows/zip-and-unzip-files-8d28fa72-f2f9-712f-67df-f80cf89fd4e5"
    ],
    "searchPhrases": [
      "download all my uploaded youtube videos original quality",
      "download my youtube videos original quality google takeout"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "export-youtube-playlist-to-csv",
    "niche": "downloads",
    "title": "Export your YouTube playlist to CSV with video links",
    "description": "Get a CSV of your own YouTube playlist from Google Takeout, then add a watch link for each video in LibreOffice Calc.",
    "answer": "Export playlists from Google Takeout, then turn each video ID into a watch link in LibreOffice Calc. The CSV keeps the playlist rows and timestamps, not the video titles or files.",
    "mac": [
      {
        "text": "In [Google Takeout](https://takeout.google.com/?hl=en), choose Deselect all and select YouTube and YouTube Music. Under All YouTube data included, select only playlists. Choose Next step → Export once → .zip → Create export. Download the ZIP when Google emails you."
      },
      {
        "text": "In Finder, double-click the ZIP. In Takeout → YouTube and YouTube Music → playlists, open the playlist’s CSV with a Video ID column, not the playlists.csv index."
      },
      {
        "text": "Install [LibreOffice](https://www.libreoffice.org/download/download-libreoffice/) and open the CSV in Calc. Choose Comma, leave Detect special numbers off, and put Watch URL in C1. In C2, enter:",
        "code": "=\"https://www.youtube.com/watch?v=\"&A2"
      },
      {
        "text": "Select C2 through the last video row, then choose Sheet → Fill Cells → Fill Down. Choose File → Save As → Text CSV and name it playlist-links.csv."
      }
    ],
    "windows": [
      {
        "text": "In [Google Takeout](https://takeout.google.com/?hl=en), choose Deselect all and select YouTube and YouTube Music. Under All YouTube data included, select only playlists. Choose Next step → Export once → .zip → Create export. Download the ZIP when Google emails you."
      },
      {
        "text": "In File Explorer, right-click the ZIP → Extract All → Extract. In Takeout → YouTube and YouTube Music → playlists, open the playlist’s CSV with a Video ID column, not the playlists.csv index."
      },
      {
        "text": "Install [LibreOffice](https://www.libreoffice.org/download/download-libreoffice/) and open the CSV in Calc. Choose Comma, leave Detect special numbers off, and put Watch URL in C1. In C2, enter:",
        "code": "=\"https://www.youtube.com/watch?v=\"&A2"
      },
      {
        "text": "Select C2 through the last video row, then choose Sheet → Fill Cells → Fill Down. Choose File → Save As → Text CSV and name it playlist-links.csv."
      }
    ],
    "common": [],
    "prompt": "Turn my YouTube Takeout playlist CSV into a CSV of watch links in the same order without downloading any videos.",
    "proof": {
      "text": "The sample adds three watch links to a synthetic Takeout CSV without changing the video IDs, timestamps, or row order.",
      "files": [
        {
          "name": "playlist-links.csv",
          "href": "/how-files/export-youtube-playlist-to-csv/playlist-links.csv",
          "bytes": 284,
          "kind": "CSV"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "playlist-links.csv",
          "text": "Video ID,Playlist Video Creation Timestamp,Watch URL\nClipDemo001,2026-12-01T12:00:00Z,https://www.youtube.com/watch?v=ClipDemo001\nClipDemo002,2026-12-02T12:00:00Z,https://www.youtube.com/watch?v=ClipDemo002\nClipDemo003,2026-12-03T12:00:00Z,https://www.youtube.com/watch?v=ClipDemo003"
        }
      ]
    },
    "related": [
      "downloads/download-youtube-playlist",
      "downloads/archive-your-youtube-uploads",
      "music-library/backup-spotify-playlists"
    ],
    "sources": [
      "https://takeout.google.com/?hl=en",
      "https://support.google.com/accounts/answer/3024190?hl=en",
      "https://opentubex.org/docs/google-takeout/",
      "https://exitbigtech.org/guides/youtube-daten-exportieren/",
      "https://www.libreoffice.org/download/download-libreoffice/",
      "https://help.libreoffice.org/latest/en-US/text/scalc/guide/csv_files.html",
      "https://help.libreoffice.org/latest/en-US/text/scalc/01/02140100.html",
      "https://support.apple.com/guide/mac-help/zip-and-unzip-files-and-folders-on-mac-mchlp2528/mac",
      "https://support.microsoft.com/en-us/windows/zip-and-unzip-files-8d28fa72-f2f9-712f-67df-f80cf89fd4e5"
    ],
    "searchPhrases": [
      "export youtube playlist to csv",
      "export youtube playlist csv google takeout video ids"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "export-podcast-subscriptions-opml",
    "niche": "downloads",
    "title": "Export and restore podcast subscriptions with OPML",
    "description": "Save your followed podcasts to an OPML file and import the feeds into gPodder on a Mac or Windows PC.",
    "answer": "Export your podcast subscriptions as an OPML file, then import that file into your new podcast app. It carries the feed URLs, not downloaded episodes or listening progress.",
    "mac": [
      {
        "text": "Download the macOS ZIP from the [gPodder releases](https://github.com/gpodder/gpodder/releases/latest) page. Unzip it, move gPodder to Applications, and open it. If macOS offers to install Rosetta, follow its prompt."
      },
      {
        "text": "In gPodder, choose Subscriptions → Export to OPML file. Save podcast-subscriptions.opml somewhere you back up. If you’re switching from another app, start with the .opml file that app exports instead."
      },
      {
        "text": "On the destination computer, open gPodder and choose Subscriptions → Import from OPML file. Open your .opml, select the feeds you want, and click Add."
      }
    ],
    "windows": [
      {
        "text": "Download and run the Windows installer from the [gPodder releases](https://github.com/gpodder/gpodder/releases/latest) page, then open gPodder from Start."
      },
      {
        "text": "In gPodder, choose Subscriptions → Export to OPML file. Save podcast-subscriptions.opml somewhere you back up. If you’re switching from another app, start with the .opml file that app exports instead."
      },
      {
        "text": "On the destination computer, open gPodder and choose Subscriptions → Import from OPML file. Open your .opml, select the feeds you want, and click Add."
      }
    ],
    "common": [],
    "prompt": "Export my gPodder subscriptions to an OPML file so I can import the feeds on another computer.",
    "proof": {
      "text": "gPodder exported two synthetic feeds and reimported both into a fresh profile, retaining their names and URLs.",
      "files": [
        {
          "name": "podcast-subscriptions.opml",
          "href": "/how-files/export-podcast-subscriptions-opml/podcast-subscriptions.opml",
          "bytes": 552,
          "kind": "OPML"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "podcast-subscriptions.opml",
          "text": "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<opml version=\"2.0\">\n    <head>\n        <title>gPodder subscriptions</title>\n        <dateCreated>Sat, 05 Dec 2026 23:24:06 -0700</dateCreated>\n    </head>\n    <body>\n        <outline title=\"Audio\" text=\"Audio\">\n            <outline title=\"Field notes\" text=\"Synthetic podcast fixture.\" xmlUrl=\"http://127.0.0.1:38465/field.xml\" type=\"rss\"/>\n            <outline title=\"Studio notes\" text=\"Synthetic podcast fixture.\" xmlUrl=\"http://127.0.0.1:38465/studio.xml\" type=\"rss\"/>\n        </outline>\n    </body>\n</opml>"
        }
      ]
    },
    "related": [
      "downloads/download-all-podcast-episodes",
      "downloads/download-youtube-playlist",
      "downloads/export-youtube-playlist-to-csv"
    ],
    "sources": [
      "https://github.com/gpodder/gpodder/releases/latest",
      "https://github.com/gpodder/gpodder/blob/3.11.5/share/gpodder/ui/gtk/menus.ui",
      "https://github.com/gpodder/gpodder/blob/3.11.5/bin/gpo",
      "https://support.pocketcasts.com/knowledge-base/opml-export/",
      "https://support.apple.com/en-us/102527"
    ],
    "searchPhrases": [
      "export podcast subscriptions opml"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "transcribe-audio-with-timestamps",
    "niche": "audio",
    "title": "Transcribe an audio recording with timestamps",
    "description": "Make a timestamped SRT transcript of a local recording on Mac or Windows.",
    "answer": "Save the Whisper transcript as an SRT. The start and end times let you jump straight to each passage.",
    "mac": [
      {
        "text": "With [Homebrew](https://brew.sh/) installed, open Terminal and install [FFmpeg](https://formulae.brew.sh/formula/ffmpeg) and [Whisper](https://formulae.brew.sh/formula/whisper.cpp).",
        "code": "brew install ffmpeg whisper.cpp"
      },
      {
        "text": "Save the [English model](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin) beside your recording. In Terminal, type `cd` and a space, drag in your audio folder from Finder, then press Return."
      },
      {
        "text": "Use your M4A filename in place of `recording.m4a`.",
        "code": "ffmpeg -n -i \"recording.m4a\" -ac 1 -ar 16000 -c:a pcm_s16le \"recording.wav\"\nwhisper-cli -ng -t 4 -m \"ggml-base.en.bin\" -l en -f \"recording.wav\" -osrt -of \"recording\""
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [FFmpeg](https://www.gyan.dev/ffmpeg/builds/) with WinGet, then close that window.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "On x64 Windows, install the [x64 C++ runtime](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist). Download `whisper-bin-x64.zip` from the [Whisper release](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.8.4), choose **Extract All**, and open its `Release` folder."
      },
      {
        "text": "Put the recording and [English model](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin) there. Type `powershell` in the Explorer address bar, press Enter, and run these commands with your M4A filename.",
        "code": "ffmpeg -n -i \"recording.m4a\" -ac 1 -ar 16000 -c:a pcm_s16le \"recording.wav\"\n.\\whisper-cli.exe -ng -t 4 -m \"ggml-base.en.bin\" -l en -f \"recording.wav\" -osrt -of \"recording\""
      }
    ],
    "common": [
      {
        "text": "Open `recording.srt` in a text editor. Use the time above each passage to jump back in the audio."
      }
    ],
    "prompt": "Transcribe recording.m4a into an SRT file with start and end times for each passage and save it beside the recording.",
    "proof": {
      "text": "A 22-second synthetic recording yielded three passages. The SRT matched the script, with starts at 0:00, 0:07.400 and 0:16.000.",
      "files": [
        {
          "name": "recording.srt",
          "href": "/how-files/transcribe-audio-with-timestamps/recording.srt",
          "bytes": 335,
          "kind": "SRT subtitles"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "recording.srt",
          "text": "1\n00:00:00,000 --> 00:00:07,400\n The reading room is open every Saturday. Bring your library card to the desk.\n\n2\n00:00:07,400 --> 00:00:16,000\n A box of maps sits beside the window. The blue map shows the river trail.\n\n3\n00:00:16,000 --> 00:00:23,000\n The trail ends at the old wooden bridge. Meet back at the library before sunset."
        }
      ]
    },
    "related": [
      "audio/transcribe-voice-memos-to-text",
      "audio/convert-m4a-to-mp3",
      "audio/split-audio-into-equal-parts"
    ],
    "sources": [
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://formulae.brew.sh/formula/whisper.cpp",
      "https://github.com/ggml-org/whisper.cpp/releases/tag/v1.8.4",
      "https://github.com/ggml-org/whisper.cpp/blob/v1.8.4/examples/cli/README.md",
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin",
      "https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist",
      "https://stella.sh/how/audio/transcribe-voice-memos-to-text.md",
      "https://stella.sh/how/study/lecture-recording-to-notes.md"
    ],
    "searchPhrases": [
      "transcribe audio to text with timestamps",
      "Timestamped transcript vs memo or lecture notes"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "convert-m4a-to-mp3",
    "niche": "audio",
    "title": "Convert M4A to MP3, keeping the same names",
    "description": "Convert M4A recordings to MP3 on Mac or Windows without uploading them. Keep the same filenames and leave the originals in place.",
    "answer": "Convert the audio inside each M4A to MP3 and save the new file beside the original. Changing the extension alone leaves the sound in the old format.",
    "mac": [
      {
        "text": "With [Homebrew](https://brew.sh/) installed, open Terminal and install [FFmpeg](https://formulae.brew.sh/formula/ffmpeg).",
        "code": "brew install ffmpeg"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in your audio folder from Finder, then press Return."
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [FFmpeg](https://www.gyan.dev/ffmpeg/builds/) with WinGet, then close that window.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "In File Explorer, open your audio folder, type `powershell` in the address bar, and press Enter."
      }
    ],
    "common": [
      {
        "text": "Replace `Library Hours` with your file’s name in both places, leaving the quotes.",
        "code": "ffmpeg -n -i \"Library Hours.m4a\" -map 0:a:0 -c:a libmp3lame -b:a 128k \"Library Hours.mp3\""
      },
      {
        "text": "Repeat for each recording. Open the MP3 to check it plays; the M4A stays where it was."
      }
    ],
    "prompt": "Convert the M4A recordings in my Voice Memos folder to MP3, keeping each filename and leaving the originals in place.",
    "proof": {
      "text": "Two synthetic M4As became 128 kbps MP3s, with the same names and durations of 5.57 and 5.99 seconds. The ZIP contains both originals and both conversions.",
      "files": [
        {
          "name": "m4a-to-mp3-samples.zip",
          "href": "/how-files/convert-m4a-to-mp3/m4a-to-mp3-samples.zip",
          "bytes": 293065,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "m4a-to-mp3-samples.zip",
          "items": [
            {
              "name": "Library Hours.m4a",
              "bytes": 64316
            },
            {
              "name": "Library Hours.mp3",
              "bytes": 90839
            },
            {
              "name": "Trail Maps.m4a",
              "bytes": 71038
            },
            {
              "name": "Trail Maps.mp3",
              "bytes": 97526
            }
          ]
        }
      ]
    },
    "related": [
      "audio/convert-flac-to-mp3",
      "audio/merge-mp3-files",
      "audio/transcribe-voice-memos-to-text"
    ],
    "sources": [
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://ffmpeg.org/ffmpeg-codecs.html#libmp3lame",
      "https://ffmpeg.org/ffmpeg.html",
      "https://stella.sh/how/audio/convert-m4a-to-mp3.md"
    ],
    "searchPhrases": [
      "convert m4a to mp3",
      "m4a to mp3",
      "convert voice memo to mp3",
      "wav to mp3",
      "ogg to mp3",
      "M4A-to-MP3 canonical"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "match-voice-volume-across-recordings",
    "niche": "audio",
    "title": "Make separate voice recordings the same volume",
    "description": "Match the loudness of quiet and loud voice clips on Mac or Windows. Save new WAVs that sound more even when played one after another.",
    "answer": "Normalize each voice file to the same loudness target. That matches how loud the recordings sound as a whole, rather than matching just the loudest instant in each clip.",
    "mac": [
      {
        "text": "With [Homebrew](https://brew.sh/) installed, open Terminal and install [FFmpeg](https://formulae.brew.sh/formula/ffmpeg).",
        "code": "brew install ffmpeg"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in your audio folder from Finder, then press Return."
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [FFmpeg](https://www.gyan.dev/ffmpeg/builds/) with WinGet, then close that window.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "In File Explorer, open your audio folder, type `powershell` in the address bar, and press Enter."
      }
    ],
    "common": [
      {
        "text": "For mono voice recordings, use the same target for every file. Replace both filenames for each recording.",
        "code": "ffmpeg -n -i \"quiet.wav\" -af \"loudnorm=I=-19:TP=-2:LRA=7\" -ar 48000 \"quiet-matched.wav\""
      },
      {
        "text": "Play the new WAVs back-to-back to check the level. The original clips are unchanged."
      }
    ],
    "prompt": "Match the loudness of the mono voice clips in my Narration folder and save a separate matched WAV for each one.",
    "proof": {
      "text": "Two synthetic voice clips started 12.5 LUFS apart. After matching, they measured −18.8 and −19.3 LUFS, with true peaks at or below −2.0 dBFS. The ZIP has both before-and-after pairs.",
      "files": [
        {
          "name": "voice-clips-before-and-after.zip",
          "href": "/how-files/match-voice-volume-across-recordings/voice-clips-before-and-after.zip",
          "bytes": 977812,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "voice-clips-before-and-after.zip",
          "items": [
            {
              "name": "quiet.wav",
              "bytes": 200220
            },
            {
              "name": "loud.wav",
              "bytes": 221774
            },
            {
              "name": "quiet-matched.wav",
              "bytes": 435762
            },
            {
              "name": "loud-matched.wav",
              "bytes": 482682
            }
          ]
        }
      ]
    },
    "related": [
      "audio/master-podcast-loudness",
      "audio/mix-two-person-podcast",
      "audio/remove-background-noise-from-audio"
    ],
    "sources": [
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://ffmpeg.org/ffmpeg-filters.html#loudnorm",
      "https://manual.audacityteam.org/man/loudness_normalization.html",
      "https://stella.sh/how/audio/master-podcast-loudness.md",
      "https://stella.sh/how/audio/mix-two-person-podcast.md"
    ],
    "searchPhrases": [
      "normalize audio files",
      "audacity normalize multiple",
      "normalize audio volume",
      "Match separate recordings rather than master a podcast"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "join-audio-with-crossfade",
    "niche": "audio",
    "title": "Join two audio clips with a smooth crossfade",
    "description": "Join two audio clips into one WAV on Mac or Windows. Fade one clip out as the next fades in instead of cutting straight between them.",
    "answer": "Overlap the end of the first clip with the start of the second, then fade one out while the other fades in. That overlap is a crossfade.",
    "mac": [
      {
        "text": "With [Homebrew](https://brew.sh/) installed, open Terminal and install [FFmpeg](https://formulae.brew.sh/formula/ffmpeg).",
        "code": "brew install ffmpeg"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in your audio folder from Finder, then press Return."
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [FFmpeg](https://www.gyan.dev/ffmpeg/builds/) with WinGet, then close that window.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "In File Explorer, open your audio folder, type `powershell` in the address bar, and press Enter."
      }
    ],
    "common": [
      {
        "text": "Put the two audio filenames in order. `d=1` makes a one-second overlap; use `d=0.2` for a quicker change.",
        "code": "ffmpeg -n -i \"first.wav\" -i \"second.wav\" -filter_complex \"[0:a:0][1:a:0]acrossfade=d=1[out]\" -map \"[out]\" \"joined.wav\""
      },
      {
        "text": "Listen at the join in `joined.wav`. For speech, shorten the overlap if words play over each other."
      }
    ],
    "prompt": "Join first.wav and second.wav in order with a one-second crossfade and save the result as joined.wav.",
    "proof": {
      "text": "Two four-second test tones became one seven-second WAV. Both tones are present in the overlap from second 3 to second 4.",
      "files": [
        {
          "name": "joined.wav",
          "href": "/how-files/join-audio-with-crossfade/joined.wav",
          "bytes": 672078,
          "kind": "WAV audio"
        }
      ],
      "previews": [
        {
          "kind": "audio",
          "src": "/how-files/join-audio-with-crossfade/joined.wav",
          "name": "joined.wav"
        }
      ]
    },
    "related": [
      "audio/merge-mp3-files",
      "audio/split-audio-into-equal-parts",
      "audio/make-extended-mix"
    ],
    "sources": [
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://ffmpeg.org/ffmpeg-filters.html#acrossfade",
      "https://manual.audacityteam.org/man/crossfade_clips.html",
      "https://stella.sh/how/audio/merge-mp3-files.md",
      "https://stella.sh/how/audio/make-extended-mix.md",
      "https://stella.sh/how/audio/make-mashup-of-two-songs.md"
    ],
    "searchPhrases": [
      "audacity crossfade",
      "crossfade audio",
      "Crossfade rather than merge end to end"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "split-audio-into-equal-parts",
    "niche": "audio",
    "title": "Split a recording into equal-length audio files",
    "description": "Split a long voice recording into numbered WAVs of any chosen length on Mac or Windows. Cut on the clock instead of looking for quiet gaps.",
    "answer": "Split the recording at a fixed time interval, such as every five minutes. You get numbered files of that length, with a shorter final file if there’s time left over.",
    "mac": [
      {
        "text": "With [Homebrew](https://brew.sh/) installed, open Terminal and install [FFmpeg](https://formulae.brew.sh/formula/ffmpeg).",
        "code": "brew install ffmpeg"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in your audio folder from Finder, then press Return."
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [FFmpeg](https://www.gyan.dev/ffmpeg/builds/) with WinGet, then close that window.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "In File Explorer, open your audio folder, type `powershell` in the address bar, and press Enter."
      }
    ],
    "common": [
      {
        "text": "Create a fresh folder named `parts` for the new files.",
        "code": "mkdir parts"
      },
      {
        "text": "Replace `recording.m4a` with your filename. This example makes speech-ready WAVs in five-second pieces; change `5` after `-segment_time` to `300` for five minutes.",
        "code": "ffmpeg -n -i \"recording.m4a\" -map 0:a:0 -af \"aresample=16000,asetnsamples=n=1600:p=0\" -c:a pcm_s16le -f segment -segment_time 5 -reset_timestamps 1 \"parts/part-%02d.wav\""
      },
      {
        "text": "Open `parts` and play the files in number order, starting at `part-00.wav`."
      }
    ],
    "prompt": "Split recording.m4a into five-minute WAVs in a new folder, number them in order, and keep the final shorter piece.",
    "proof": {
      "text": "A 22.11-second synthetic voice recording became four 5.00-second WAVs and a final 2.11-second WAV. The ZIP has all five parts and their start times.",
      "files": [
        {
          "name": "recording-split-into-parts.zip",
          "href": "/how-files/split-audio-into-equal-parts/recording-split-into-parts.zip",
          "bytes": 410410,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "recording-split-into-parts.zip",
          "items": [
            {
              "name": "part-00.wav",
              "bytes": 160078
            },
            {
              "name": "part-01.wav",
              "bytes": 160078
            },
            {
              "name": "part-02.wav",
              "bytes": 160078
            },
            {
              "name": "part-03.wav",
              "bytes": 160078
            },
            {
              "name": "part-04.wav",
              "bytes": 67710
            },
            {
              "name": "part-times.csv",
              "bytes": 203
            }
          ]
        }
      ]
    },
    "related": [
      "audio/split-audio-into-tracks",
      "audio/merge-mp3-files",
      "audio/transcribe-audio-with-timestamps"
    ],
    "sources": [
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://ffmpeg.org/ffmpeg-formats.html#segment_002c-stream_005fsegment_002c-ssegment",
      "https://ffmpeg.org/ffmpeg-filters.html#asetnsamples",
      "https://stella.sh/how/audio/split-audio-into-tracks.md"
    ],
    "searchPhrases": [
      "split audio into equal parts",
      "Fixed-duration segments rather than parts per song"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "bank-statement-pdf-to-csv",
    "niche": "money-household",
    "title": "Convert a bank statement PDF to CSV",
    "description": "Turn a bank statement with selectable text into a CSV of transactions without uploading the PDF.",
    "answer": "If your bank offers a CSV download, use it. If you just have the PDF and can select the transaction text, use Tabula to extract the table into a CSV on your computer.",
    "mac": [
      {
        "text": "Install [Temurin 21](https://adoptium.net/temurin/releases/?version=21) using the macOS `.pkg` for your Mac, then open Terminal.",
        "code": "cd \"$HOME/Downloads\""
      }
    ],
    "windows": [
      {
        "text": "Install [Temurin 21](https://adoptium.net/temurin/releases/?version=21) using the Windows `.msi` and leave **Add to PATH** enabled. Open a new PowerShell window.",
        "code": "Set-Location \"$HOME\\Downloads\""
      }
    ],
    "common": [
      {
        "text": "[Download Tabula](https://github.com/tabulapdf/tabula-java/releases/download/v1.0.5/tabula-1.0.5-jar-with-dependencies.jar) to Downloads and save a copy of your statement there as `statement.pdf`."
      },
      {
        "text": "For a table with visible grid lines, run:",
        "code": "java -jar tabula-1.0.5-jar-with-dependencies.jar -p all -l -f CSV -o statement.csv statement.pdf"
      },
      {
        "text": "For a table without grid lines, use `-g -t` in place of `-l`. Open `statement.csv`, check the totals against the PDF and keep only the first header if it repeats across pages."
      }
    ],
    "prompt": "Turn this bank statement PDF into a CSV with one row per transaction and check the amounts against the statement totals.",
    "proof": {
      "text": "Five transactions came out of both sample PDFs, with and without grid lines. The closing balance matches: 1,491.24.",
      "files": [
        {
          "name": "statement.csv",
          "href": "/how-files/bank-statement-pdf-to-csv/statement.csv",
          "bytes": 240,
          "kind": "CSV"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "statement.csv",
          "text": "Date,Description,Amount,Balance\n2026-11-01,Payroll,1250.00,1560.25\n2026-11-02,\"Coffee, North Market\",-4.75,1555.50\n2026-11-08,Grocery Co-op,-38.42,1517.08\n2026-11-16,Transit pass,-27.00,1490.08\n2026-11-30,Interest credit,1.16,1491.24"
        }
      ]
    },
    "related": [
      "files-folders/combine-csv-files-into-one",
      "files-folders/keep-leading-zeros-in-csv",
      "money-household/convert-ofx-to-excel",
      "planning/make-a-notion-budget-from-your-bank-statement"
    ],
    "sources": [
      "https://github.com/tabulapdf/tabula-java/releases/download/v1.0.5/tabula-1.0.5-jar-with-dependencies.jar",
      "https://github.com/tabulapdf/tabula-java",
      "https://adoptium.net/installation/macOS",
      "https://adoptium.net/installation/windows",
      "https://adoptium.net/temurin/releases/?version=21"
    ],
    "searchPhrases": [
      "bank statement pdf to csv",
      "convert bank statement pdf to excel"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "combine-csv-files-into-one",
    "niche": "files-folders",
    "title": "Combine multiple CSV files into one",
    "description": "Stack CSV files into one CSV with a single header, matching columns by name even when their order changes.",
    "answer": "Stack the rows from each CSV under one header. When the same columns are in a different order, match them by name so values land in the right place.",
    "mac": [
      {
        "text": "[Install Python 3](https://www.python.org/downloads/), then open Terminal from Applications → Utilities.",
        "code": "cd \"$HOME/Downloads\""
      },
      {
        "text": "Save [merge-csv.py](/how-files/combine-csv-files-into-one/merge-csv.py) in Downloads beside the CSVs. The example uses `january.csv` and `february.csv`; replace those names with yours. Put quotes around names with spaces."
      },
      {
        "text": "Run this in Terminal:",
        "code": "python3 merge-csv.py combined.csv january.csv february.csv"
      }
    ],
    "windows": [
      {
        "text": "[Install Python 3](https://www.python.org/downloads/), then open PowerShell from Start.",
        "code": "Set-Location \"$HOME\\Downloads\""
      },
      {
        "text": "Save [merge-csv.py](/how-files/combine-csv-files-into-one/merge-csv.py) in Downloads beside the CSVs. The example uses `january.csv` and `february.csv`; replace those names with yours. Put quotes around names with spaces."
      },
      {
        "text": "Run this in PowerShell:",
        "code": "py merge-csv.py combined.csv january.csv february.csv"
      }
    ],
    "common": [
      {
        "text": "List files in the order you want them joined. Open the new `combined.csv` from Downloads. It has the first file’s column order and one header."
      }
    ],
    "prompt": "Combine these CSVs into one CSV with a single header, matching columns by name and keeping the rows in file order.",
    "proof": {
      "text": "Two sample exports became four rows under one header. Order ID 0003 stayed under Order ID even though February’s columns were in a different order.",
      "files": [
        {
          "name": "combined.csv",
          "href": "/how-files/combine-csv-files-into-one/combined.csv",
          "bytes": 172,
          "kind": "CSV"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "combined.csv",
          "text": "Order ID,Item,Note\n0001,Café set,\"Local, pickup\"\n0002,Tea strainer,\"Gift message:\nHappy birthday!\"\n0003,\"Two \"\"blue\"\" cups\",Leave at side door\n0004,Paper filters,"
        }
      ]
    },
    "related": [
      "files-folders/keep-leading-zeros-in-csv",
      "money-household/bank-statement-pdf-to-csv",
      "files-folders/extract-multiple-zip-files-at-once"
    ],
    "sources": [
      "https://www.python.org/downloads/",
      "https://docs.python.org/3/using/mac.html",
      "https://docs.python.org/3/using/windows.html",
      "https://docs.python.org/3/library/csv.html"
    ],
    "searchPhrases": [
      "combine csv files into one",
      "merge csv files into one",
      "combine multiple csv files into one"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "keep-leading-zeros-in-csv",
    "niche": "files-folders",
    "title": "Open a CSV without losing leading zeros",
    "description": "Keep ZIP codes and long IDs intact when opening a CSV, then save a workbook that opens correctly in Excel.",
    "answer": "Import ZIP codes and IDs as text before opening the CSV as a sheet. This keeps the original digits while leaving quantities and prices as numbers.",
    "mac": [
      {
        "text": "Install [LibreOffice](https://www.libreoffice.org/download/download-libreoffice/) for your Mac. Open LibreOffice Calc, choose **File → Open**, and select the original CSV."
      }
    ],
    "windows": [
      {
        "text": "Install [LibreOffice](https://www.libreoffice.org/download/download-libreoffice/) with the Windows installer. Open LibreOffice Calc from Start, choose **File → Open**, and select the original CSV."
      }
    ],
    "common": [
      {
        "text": "In **Text Import**, choose **Separated by → Comma**. In the preview, click the ZIP column and set **Column type → Text**. Repeat for each ID column, then click **OK**."
      },
      {
        "text": "Choose **File → Save As** and select **Excel 2007–365 (.xlsx)** so the workbook remembers which columns are text."
      }
    ],
    "prompt": "Open this CSV and save an Excel workbook with ZIP and ID columns kept as text and quantities kept as numbers.",
    "proof": {
      "text": "In the sample workbook, ZIP 02108 and ID 000000123456789012 stayed exactly as written. Quantity 2 is still a number.",
      "files": [
        {
          "name": "orders.xlsx",
          "href": "/how-files/keep-leading-zeros-in-csv/orders.xlsx",
          "bytes": 5732,
          "kind": "Excel workbook"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "orders.xlsx",
          "text": "ZIP,Order ID,Quantity\n02108,000000123456789012,2\n00501,000007,15",
          "sheet": true
        }
      ]
    },
    "related": [
      "files-folders/combine-csv-files-into-one",
      "contacts-calendar-email/convert-csv-to-vcf",
      "money-household/bank-statement-pdf-to-csv"
    ],
    "sources": [
      "https://www.libreoffice.org/download/download-libreoffice/",
      "https://help.libreoffice.org/latest/en-US/text/shared/00/00000208.html",
      "https://help.libreoffice.org/latest/en-US/text/shared/guide/csv_params.html",
      "https://support.microsoft.com/en-us/excel/keeping-leading-zeros-and-large-numbers",
      "https://support.microsoft.com/en-us/excel/set-automatic-data-conversions"
    ],
    "searchPhrases": [
      "excel import csv without losing leading zeros",
      "excel to csv keep leading zeros",
      "keeping leading zeros and large numbers"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "convert-vcf-to-csv",
    "niche": "contacts-calendar-email",
    "title": "Convert VCF contacts to CSV",
    "description": "Turn a vCard file into a CSV on your computer, with one row per contact and names, phones and emails in columns.",
    "answer": "Read the vCards with a contacts converter and write one row per person to CSV. A contact’s extra phone numbers or emails can share a cell, so they stay with the right person.",
    "mac": [
      {
        "text": "[Install Python 3](https://www.python.org/downloads/), then open Terminal from Applications → Utilities.",
        "code": "cd \"$HOME/Downloads\""
      },
      {
        "text": "Save [vcf-to-csv.py](/how-files/convert-vcf-to-csv/vcf-to-csv.py) in Downloads. Put your vCard file there as `contacts.vcf`."
      },
      {
        "text": "Install the vCard reader in a folder beside the script, then convert:",
        "code": "python3 -m venv .vcf-env\n.vcf-env/bin/python -m pip install vobject==0.9.10\n.vcf-env/bin/python vcf-to-csv.py contacts.vcf contacts.csv"
      }
    ],
    "windows": [
      {
        "text": "[Install Python 3](https://www.python.org/downloads/), then open PowerShell from Start.",
        "code": "Set-Location \"$HOME\\Downloads\""
      },
      {
        "text": "Save [vcf-to-csv.py](/how-files/convert-vcf-to-csv/vcf-to-csv.py) in Downloads. Put your vCard file there as `contacts.vcf`."
      },
      {
        "text": "Install the vCard reader in a folder beside the script, then convert:",
        "code": "py -m venv .vcf-env\n.\\.vcf-env\\Scripts\\python.exe -m pip install vobject==0.9.10\n.\\.vcf-env\\Scripts\\python.exe vcf-to-csv.py contacts.vcf contacts.csv"
      }
    ],
    "common": [
      {
        "text": "Open `contacts.csv` from Downloads. If you open it in a spreadsheet, import the Phone column as **Text** to keep plus signs and leading zeros."
      }
    ],
    "prompt": "Convert this VCF file to a CSV with one row per contact, keeping every name, email and phone number.",
    "proof": {
      "text": "Three sample vCards became three rows. Café Desk kept its accent, both phone numbers and both email addresses.",
      "files": [
        {
          "name": "contacts.csv",
          "href": "/how-files/convert-vcf-to-csv/contacts.csv",
          "bytes": 232,
          "kind": "CSV"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "contacts.csv",
          "text": "Name,Email,Phone,Organization\nCafé Desk,desk@example.test | backup@example.test,+1 202-555-0101 | +1 202-555-0102,Sample Team / Customer Support\nShipping Desk,shipping@example.test,,\"Shipping, Inc.\"\nPhone Desk,,02079460900,"
        }
      ]
    },
    "related": [
      "contacts-calendar-email/convert-csv-to-vcf",
      "contacts-calendar-email/merge-duplicate-contacts",
      "files-folders/keep-leading-zeros-in-csv"
    ],
    "sources": [
      "https://www.python.org/downloads/",
      "https://docs.python.org/3/using/mac.html",
      "https://docs.python.org/3/using/windows.html",
      "https://docs.python.org/3/library/venv.html",
      "https://pypi.org/project/vobject/",
      "https://support.google.com/contacts/answer/7199294?hl=en"
    ],
    "searchPhrases": [
      "convert vcf to csv",
      "vcf to csv"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "convert-mbox-to-eml",
    "niche": "chats-data-exports",
    "title": "Convert a Gmail MBOX to individual EML files",
    "description": "Split a Google Takeout MBOX into one EML per email, with attachments kept inside the messages.",
    "answer": "Split the MBOX locally into one `.eml` file for each email. This keeps the sender, subject, body and attachments together in files you can open individually.",
    "mac": [
      {
        "text": "[Install Python 3](https://www.python.org/downloads/), then open Terminal from Applications → Utilities.",
        "code": "cd \"$HOME/Downloads\""
      },
      {
        "text": "Save [mbox-to-eml.py](/how-files/convert-mbox-to-eml/mbox-to-eml.py) and a copy of the `.mbox` in Downloads. Name the copy `archive.mbox`."
      },
      {
        "text": "Run this in Terminal:",
        "code": "python3 mbox-to-eml.py archive.mbox Messages"
      }
    ],
    "windows": [
      {
        "text": "[Install Python 3](https://www.python.org/downloads/), then open PowerShell from Start.",
        "code": "Set-Location \"$HOME\\Downloads\""
      },
      {
        "text": "Save [mbox-to-eml.py](/how-files/convert-mbox-to-eml/mbox-to-eml.py) and a copy of the `.mbox` in Downloads. Name the copy `archive.mbox`."
      },
      {
        "text": "Run this in PowerShell:",
        "code": "py mbox-to-eml.py archive.mbox Messages"
      }
    ],
    "common": [
      {
        "text": "Need the archive first? In [Google Takeout](https://takeout.google.com/), select **Mail**, create the export, and unzip the download to find the `.mbox` in the Mail folder."
      },
      {
        "text": "Look in the new `Messages` folder for `000001.eml`, `000002.eml` and the rest, in archive order."
      }
    ],
    "prompt": "Split this Gmail MBOX into one EML file per message, keeping each message’s headers and attachments together.",
    "proof": {
      "text": "Three emails became three EML files, including two with the same subject. The attached text file is still inside the second email.",
      "files": [
        {
          "name": "messages.zip",
          "href": "/how-files/convert-mbox-to-eml/messages.zip",
          "bytes": 1195,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "messages.zip",
          "items": [
            {
              "name": "Messages/000001.eml",
              "bytes": 311
            },
            {
              "name": "Messages/000002.eml",
              "bytes": 639
            },
            {
              "name": "Messages/000003.eml",
              "bytes": 331
            }
          ]
        }
      ]
    },
    "related": [
      "chats-data-exports/read-facebook-messages-from-data-download",
      "chats-data-exports/export-chrome-bookmarks-to-csv",
      "contacts-calendar-email/merge-duplicate-contacts"
    ],
    "sources": [
      "https://www.python.org/downloads/",
      "https://docs.python.org/3/using/mac.html",
      "https://docs.python.org/3/using/windows.html",
      "https://docs.python.org/3/library/mailbox.html",
      "https://takeout.google.com/",
      "https://support.google.com/mail/answer/10016932?hl=en",
      "https://support.google.com/accounts/answer/3024190?hl=en"
    ],
    "searchPhrases": [
      "mbox to eml",
      "google takeout mbox",
      "open mbox file"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "export-chrome-bookmarks-to-csv",
    "niche": "chats-data-exports",
    "title": "Export Chrome bookmarks to CSV",
    "description": "Make a spreadsheet of Chrome bookmarks with a title, URL and folder path for every saved link.",
    "answer": "Chrome exports bookmarks as an HTML file. Convert it to CSV to get one row per bookmark, with the title, link and folder path in separate columns.",
    "mac": [
      {
        "text": "In Chrome, open **⋮ → Bookmarks and lists → Bookmark Manager**. In its own **⋮** menu, choose **Export Bookmarks** and save `bookmarks.html` in Downloads."
      },
      {
        "text": "[Install Python 3](https://www.python.org/downloads/), then open Terminal from Applications → Utilities.",
        "code": "cd \"$HOME/Downloads\""
      },
      {
        "text": "Save [bookmarks-to-csv.py](/how-files/export-chrome-bookmarks-to-csv/bookmarks-to-csv.py) in the same folder."
      },
      {
        "text": "Run this in Terminal:",
        "code": "python3 bookmarks-to-csv.py bookmarks.html bookmarks.csv"
      }
    ],
    "windows": [
      {
        "text": "In Chrome, open **⋮ → Bookmarks and lists → Bookmark Manager**. In its own **⋮** menu, choose **Export Bookmarks** and save `bookmarks.html` in Downloads."
      },
      {
        "text": "[Install Python 3](https://www.python.org/downloads/), then open PowerShell from Start.",
        "code": "Set-Location \"$HOME\\Downloads\""
      },
      {
        "text": "Save [bookmarks-to-csv.py](/how-files/export-chrome-bookmarks-to-csv/bookmarks-to-csv.py) in the same folder."
      },
      {
        "text": "Run this in PowerShell:",
        "code": "py bookmarks-to-csv.py bookmarks.html bookmarks.csv"
      }
    ],
    "common": [
      {
        "text": "Open `bookmarks.csv` from Downloads in your spreadsheet app. Sort or filter the Folder column to see links from a particular folder."
      }
    ],
    "prompt": "Export my Chrome bookmarks to a CSV with the title, URL and full folder path on each row.",
    "proof": {
      "text": "Five sample bookmarks became five rows. Trail maps kept its full path: Bookmarks bar / Reading / Maps.",
      "files": [
        {
          "name": "bookmarks.csv",
          "href": "/how-files/export-chrome-bookmarks-to-csv/bookmarks.csv",
          "bytes": 357,
          "kind": "CSV"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "bookmarks.csv",
          "text": "Title,URL,Folder\n\"Café, menus & hours\",https://example.test/menu?a=1&b=2,Bookmarks bar\nLocal guides,https://example.test/guides,Bookmarks bar / Reading\nTrail maps,https://example.test/trails,Bookmarks bar / Reading / Maps\nAfter Maps,https://example.test/after-maps,Bookmarks bar / Reading\nUnsorted notes,https://example.test/notes,Other bookmarks"
        }
      ]
    },
    "related": [
      "files-folders/keep-leading-zeros-in-csv",
      "files-folders/combine-csv-files-into-one",
      "chats-data-exports/see-your-spotify-listening-history"
    ],
    "sources": [
      "https://support.google.com/chrome/answer/96816?hl=en",
      "https://chromium.googlesource.com/chromium/src/+/refs/heads/main/chrome/browser/bookmarks/bookmark_html_writer.cc",
      "https://www.python.org/downloads/",
      "https://docs.python.org/3/using/mac.html",
      "https://docs.python.org/3/using/windows.html",
      "https://docs.python.org/3/library/html.parser.html"
    ],
    "searchPhrases": [
      "export chrome bookmarks to csv",
      "bookmarks to csv",
      "export Chrome bookmarks as HTML"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "check-free-disk-space",
    "niche": "pc-cleanup",
    "title": "Check how much free space is left on a drive",
    "description": "See how much room is left on a Mac, Windows PC or USB drive, and check whether your folder will fit before you copy it.",
    "answer": "Open the destination drive’s information and look for Available on a Mac or Free space on Windows. Compare that number with the size of the folder you want to copy.",
    "mac": [
      {
        "text": "In Finder, select the destination drive under Locations and press Command–I. Read Available. For the startup drive, open Apple menu → System Settings → General → Storage."
      },
      {
        "text": "Select the folder you plan to copy and press Command–I again. Compare its Size with the drive’s Available space."
      }
    ],
    "windows": [
      {
        "text": "Open File Explorer → This PC. Under Devices and drives, find the destination drive. For an exact number, right-click it, choose Properties, and read Free space."
      },
      {
        "text": "Right-click the folder you plan to copy and choose Properties. Compare its Size with the drive’s Free space."
      }
    ],
    "common": [],
    "prompt": "Tell me how much free space is left on my plugged-in drive and whether my Course Files folder will fit before copying anything.",
    "proof": {
      "text": "The 12 MiB sample folder fit on a drive with 64 MiB free. After the copy, 52 MiB remained, and both copied files matched their originals.",
      "files": [
        {
          "name": "check-free-disk-space.txt",
          "href": "/how-files/check-free-disk-space/check-free-disk-space.txt",
          "bytes": 593,
          "kind": "Text"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "check-free-disk-space.txt",
          "text": "Storage check — isolated 64 MiB Linux volume\n\n$ du -sk \"Course Files\"\n12288\tCourse Files\n\n$ df -Pk \"Demo Drive\"   # before copy; mount path shortened\nFilesystem     1024-blocks  Used Available Capacity Mounted on\ntmpfs                65536     0     65536       0% Demo Drive\n\n$ cp -R \"Course Files\" \"Demo Drive/\"\n\n$ df -Pk \"Demo Drive\"   # after copy; mount path shortened\nFilesystem     1024-blocks  Used Available Capacity Mounted on\ntmpfs                65536 12288     53248      19% Demo Drive\n\n$ diff -qr \"Course Files\" \"Demo Drive/Course Files\"\nBoth copied files match their source.",
          "log": true
        }
      ]
    },
    "related": [
      "pc-cleanup/find-large-files-taking-up-space",
      "pc-cleanup/free-up-space-on-mac",
      "pc-cleanup/onedrive-taking-up-space"
    ],
    "sources": [
      "https://support.apple.com/guide/mac-help/storage-space-mac-syspf9b375b9/mac",
      "https://support.apple.com/en-mide/guide/mac-help/mchlp1774/mac",
      "https://support.apple.com/en-us/102624",
      "https://support.microsoft.com/en-us/windows/free-up-drive-space-in-windows-85529ccb-c365-490d-b548-831022bc9b32"
    ],
    "searchPhrases": [
      "check available disk space",
      "check storage space on external hard drive",
      "check free disk space mac windows"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "find-duplicate-photos",
    "niche": "photos-files",
    "title": "Find duplicate photos, including resized copies",
    "description": "Find exact and resized copies in a photo folder on Mac or Windows, compare the matches, and keep the versions you want.",
    "answer": "Use a similar-image scan, not a filename check. It groups photos that look the same even if one was resized, renamed or saved at lower quality.",
    "mac": [
      {
        "text": "On an Apple silicon Mac, install Czkawka with [Homebrew](https://brew.sh/). On an Intel Mac, save `mac_czkawka_cli_x86_64` from [Czkawka 11.0.0](https://github.com/qarmin/czkawka/releases/tag/11.0.0) to Downloads instead.",
        "code": "brew install czkawka"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in your photo folder from Finder, then press Return."
      },
      {
        "text": "Run the scan from that folder. It lists matches without moving or deleting anything.",
        "code": "czkawka_cli image -d \"$PWD\" -T 4 -m 1 -H -W -z Lanczos3"
      },
      {
        "text": "On an Intel Mac, run the downloaded tool with the same options instead. If macOS says it can't be opened, click Open Anyway in System Settings > Privacy & Security, as [Apple explains](https://support.apple.com/en-us/102445), then run it again.",
        "code": "chmod +x ~/Downloads/mac_czkawka_cli_x86_64\n~/Downloads/mac_czkawka_cli_x86_64 image -d \"$PWD\" -T 4 -m 1 -H -W -z Lanczos3"
      }
    ],
    "windows": [
      {
        "text": "Save `windows_czkawka_cli.exe` from the [Czkawka release](https://github.com/qarmin/czkawka/releases/tag/12.0.2) to Downloads. Open your photo folder in File Explorer, type `powershell` in the address bar, and press Enter."
      },
      {
        "text": "Run the scan. It lists matches without moving or deleting anything.",
        "code": "& \"$env:USERPROFILE\\Downloads\\windows_czkawka_cli.exe\" image -d (Get-Location).Path -T 4 -m 1 -H -W -z Lanczos3"
      }
    ],
    "common": [
      {
        "text": "Open the files in each group and check for edits or crops you want to keep. The scan lists dimensions so you can spot a smaller copy."
      }
    ],
    "prompt": "Group exact and resized copies in my Pictures folder, list their paths and dimensions, and leave the files where they are.",
    "proof": {
      "text": "On a Mac, the scan grouped a 2,400 × 1,800 photo, its exact copy and a 720 × 540 version. A fourth, different photo stayed out of the group.",
      "files": [
        {
          "name": "find-duplicate-photos.txt",
          "href": "/how-files/find-duplicate-photos/find-duplicate-photos.txt",
          "bytes": 804,
          "kind": "Text"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "find-duplicate-photos.txt",
          "text": "Similar photo scan — native macOS 26.7.3 (Intel Mac), Czkawka 11.0.0 command-line tool (mac_czkawka_cli_x86_64), no files moved\n\nSample folder (<folder>): source.jpg (2400x1800), exact.jpg (a copy of it), scaled.jpg (made 720 pixels wide with sips), distractor.jpg (a different photo)\n\n$ cd <folder>\n$ czkawka_cli image -d \"$PWD\" -T 4 -m 1 -H -W -z Lanczos3\nResults of searching [\"<folder>\"] with reference paths [], excluded paths [] and excluded items []\n(Before optimizations - included paths: [\"<folder>\"], excluded paths: [], reference paths: [])\n1 images which have similar friends\n\nFound 3 images which have similar friends\n\"<folder>/exact.jpg\" - 2400x1800 - 208.78 KiB - Original\n\"<folder>/source.jpg\" - 2400x1800 - 208.78 KiB - Original\n\"<folder>/scaled.jpg\" - 720x540 - 25.72 KiB - Very High",
          "log": true
        }
      ]
    },
    "related": [
      "photos-files/sort-photos-into-folders-by-date",
      "pc-cleanup/delete-duplicate-photos-in-icloud",
      "pc-cleanup/transfer-photos-from-old-laptop"
    ],
    "sources": [
      "https://github.com/qarmin/czkawka/tree/12.0.2",
      "https://github.com/qarmin/czkawka/releases/tag/12.0.2",
      "https://formulae.brew.sh/formula/czkawka",
      "https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_parsing",
      "https://github.com/qarmin/czkawka/releases/tag/11.0.0",
      "https://support.apple.com/en-us/102445"
    ],
    "searchPhrases": [
      "find duplicate photos",
      "duplicate photo finder windows free",
      "find duplicate photos including resized",
      "remove duplicate photos from pc",
      "find similar photos different size",
      "find similar photos in folder",
      "find duplicate photos folder windows",
      "find duplicate files"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "rename-photos-by-date-taken",
    "niche": "photos-files",
    "title": "Batch rename photos by the date they were taken",
    "description": "Rename a folder of JPEGs by capture date, not the date you copied them. Preview the new names and keep photos taken in the same second.",
    "answer": "Rename the JPEGs using the capture time saved inside each photo. Start the name with year, month and day so the files sort in shooting order.",
    "mac": [
      {
        "text": "Install the [ExifTool macOS package](https://exiftool.org/install.html#MacOS). Open Terminal, type `cd` and a space, drag in your photo folder from Finder, then press Return."
      },
      {
        "text": "Preview the names first. The extension is saved in lowercase.",
        "code": "exiftool -ext jpg -ext jpeg -d \"%Y-%m-%d_%H-%M-%S%%-c.%%le\" \"-TestName<DateTimeOriginal\" ."
      },
      {
        "text": "Apply the names. Each run saves its list of old and new names in a new `renamed-` file with a unique ID in its name, so an earlier list is never overwritten. Photos from the same second get a suffix like `-1`; photos without a capture timestamp keep their names.",
        "code": "exiftool -v0 -ext jpg -ext jpeg -d \"%Y-%m-%d_%H-%M-%S%%-c.%%le\" \"-FileName<DateTimeOriginal\" . > \"renamed-$(uuidgen).txt\""
      }
    ],
    "windows": [
      {
        "text": "Download and unzip [ExifTool for Windows](https://exiftool.org/install.html#Windows). Put `exiftool(-k).exe` and its `exiftool_files` folder directly in `Downloads/ExifTool`, then rename the executable to `exiftool.exe`."
      },
      {
        "text": "Open the photo folder in File Explorer, type `powershell` in the address bar, and press Enter. Run this once in that window before pasting the commands below.",
        "code": "Set-Alias exiftool \"$env:USERPROFILE\\Downloads\\ExifTool\\exiftool.exe\""
      },
      {
        "text": "Preview the names first. The extension is saved in lowercase.",
        "code": "exiftool -ext jpg -ext jpeg -d \"%Y-%m-%d_%H-%M-%S%%-c.%%le\" \"-TestName<DateTimeOriginal\" ."
      },
      {
        "text": "Apply the names. Each run saves its list of old and new names in a new `renamed-` file with a unique ID in its name, so an earlier list is never overwritten. Photos from the same second get a suffix like `-1`; photos without a capture timestamp keep their names.",
        "code": "exiftool -v0 -ext jpg -ext jpeg -d \"%Y-%m-%d_%H-%M-%S%%-c.%%le\" \"-FileName<DateTimeOriginal\" . > \"renamed-$([guid]::NewGuid()).txt\""
      }
    ],
    "common": [],
    "prompt": "Rename the JPEGs in my Camera Import folder by date taken, leave undated photos unchanged, and save an undo list in that folder.",
    "proof": {
      "text": "On a Mac, three of four photos got their capture date as a name, including two taken in the same second. The undated photo kept its name. Running the apply command again renamed nothing and left the first list of names untouched.",
      "files": [
        {
          "name": "rename-photos-by-date-taken.txt",
          "href": "/how-files/rename-photos-by-date-taken/rename-photos-by-date-taken.txt",
          "bytes": 2526,
          "kind": "Text"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "rename-photos-by-date-taken.txt",
          "text": "Rename JPEGs by capture date — native macOS 26.7.3 (x86_64), zsh 5.9, ExifTool 13.65\n\n# check: sample photos and their capture dates\nDSC_4021.JPG\t2024:09:18 14:32:05\nDSC_4027.jpeg\t2024:09:18 14:45:12\nIMG_0008.jpg\t2024:09:18 14:32:05\nundated.jpg\t-\n\n$ exiftool -ext jpg -ext jpeg -d \"%Y-%m-%d_%H-%M-%S%%-c.%%le\" \"-TestName<DateTimeOriginal\" .\nWarning: No writable tags set from ./undated.jpg\n'./DSC_4021.JPG' --> './2024-09-18_14-32-05.jpg'\n'./DSC_4027.jpeg' --> './2024-09-18_14-45-12.jpeg'\n'./IMG_0008.jpg' --> './2024-09-18_14-32-05-1.jpg'\n    1 directories scanned\n    0 image files updated\n    4 image files unchanged\n\n$ exiftool -v0 -ext jpg -ext jpeg -d \"%Y-%m-%d_%H-%M-%S%%-c.%%le\" \"-FileName<DateTimeOriginal\" . > \"renamed-$(uuidgen).txt\"\nWarning: No writable tags set from ./undated.jpg\n\n# check: folder after the first run\n2024-09-18_14-32-05-1.jpg\n2024-09-18_14-32-05.jpg\n2024-09-18_14-45-12.jpeg\nrenamed-47FFD431-789B-47EE-B03F-2CB82B487B1A.txt\nundated.jpg\n\n# check: renamed-47FFD431-789B-47EE-B03F-2CB82B487B1A.txt\n======== ./DSC_4021.JPG\n'./DSC_4021.JPG' --> './2024-09-18_14-32-05.jpg'\n======== ./DSC_4027.jpeg\n'./DSC_4027.jpeg' --> './2024-09-18_14-45-12.jpeg'\n======== ./IMG_0008.jpg\n'./IMG_0008.jpg' --> './2024-09-18_14-32-05-1.jpg'\n======== ./undated.jpg\nNothing changed in ./undated.jpg\n    1 directories scanned\n    3 image files updated\n    1 image files unchanged\n\n# Running the same apply command again, straight away (no pause):\n$ exiftool -v0 -ext jpg -ext jpeg -d \"%Y-%m-%d_%H-%M-%S%%-c.%%le\" \"-FileName<DateTimeOriginal\" . > \"renamed-$(uuidgen).txt\"\nWarning: No writable tags set from ./undated.jpg\n\n# check: first run finished at 23:36:29, second at 23:36:29\n# check: folder after the second run\n2024-09-18_14-32-05-1.jpg\n2024-09-18_14-32-05.jpg\n2024-09-18_14-45-12.jpeg\nrenamed-47FFD431-789B-47EE-B03F-2CB82B487B1A.txt\nrenamed-5FCDFCB5-D413-49A8-BA05-33B53F327DB1.txt\nundated.jpg\n\n# check: renamed-5FCDFCB5-D413-49A8-BA05-33B53F327DB1.txt\n======== ./2024-09-18_14-32-05-1.jpg\n======== ./2024-09-18_14-45-12.jpeg\n======== ./undated.jpg\nNothing changed in ./undated.jpg\n======== ./2024-09-18_14-32-05.jpg\n    1 directories scanned\n    0 image files updated\n    4 image files unchanged\n\n# check: renamed-47FFD431-789B-47EE-B03F-2CB82B487B1A.txt is unchanged after the second run (SHA-256 95607b8f59ef44e23dc210d08f959f0219a3a066ba18f7ab7cdf3d089dfb3349)\n# check: all four photo hashes are unchanged\n# check: 1,000 list names made back to back (23:36:29 to 23:36:37) are all different: 1000 unique",
          "log": true
        }
      ]
    },
    "related": [
      "files-folders/rename-multiple-files-at-once",
      "photos-files/sort-photos-into-folders-by-date",
      "photos-files/find-duplicate-photos"
    ],
    "sources": [
      "https://exiftool.org/install.html",
      "https://exiftool.org/filename.html",
      "https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.utility/set-alias",
      "https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_parsing"
    ],
    "searchPhrases": [
      "rename photos by date taken",
      "batch rename photos by date taken",
      "rename photos by date taken exiftool"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "find-large-files-taking-up-space",
    "niche": "pc-cleanup",
    "title": "Find the largest folders taking up space on your computer",
    "description": "See which folders use the most disk space on Mac or Windows, including folders full of small files that a largest-file search misses.",
    "answer": "Rank folders by the combined space their contents use. A folder with hundreds of small files can take up more room than the biggest file you can see.",
    "mac": [
      {
        "text": "Open Terminal. Type `cd` and a space, drag in the folder you want to check from Finder, and press Return."
      },
      {
        "text": "Run this to list the largest folders directly inside it, including hidden ones. The row marked `.` is the total. Numbers are in KiB.",
        "code": "du -k -d 1 . | sort -rn | head -n 11"
      }
    ],
    "windows": [
      {
        "text": "Install and open [WinDirStat](https://windirstat.net/). Select a drive to scan, or use the folder picker to scan a location like Downloads."
      },
      {
        "text": "Expand the folder tree and click Physical Size to rank the folders from largest to smallest. If the smallest is first, click the heading again."
      }
    ],
    "common": [],
    "prompt": "List the ten largest subfolders in my Downloads folder by total disk space used, including hidden folders, without deleting anything.",
    "proof": {
      "text": "Project Notes ranked first at 11.25 MiB on disk, even though it contained only 48 KiB files. The hidden render cache ranked second at 6 MiB.",
      "files": [
        {
          "name": "find-large-folders.txt",
          "href": "/how-files/find-large-files-taking-up-space/find-large-folders.txt",
          "bytes": 262,
          "kind": "Text"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "find-large-folders.txt",
          "text": "Largest folders — allocated KiB (GNU du on Linux)\n\n$ du -k -d 1 . | sort -rn | head -n 11\n21760\t.\n11520\t./Project Notes\n6144\t./.render-cache\n3072\t./Photos\n1024\t./Downloads\n\nFiles per folder in the fixture\n240\tProject Notes\n1\t.render-cache\n1\tPhotos\n1\tDownloads",
          "log": true
        }
      ]
    },
    "related": [
      "pc-cleanup/check-free-disk-space",
      "pc-cleanup/free-up-space-on-mac",
      "pc-cleanup/system-and-reserved-storage-huge"
    ],
    "sources": [
      "https://keith.github.io/xcode-man-pages/du.1.html",
      "https://github.com/apple-oss-distributions/file_cmds/blob/main/du/du.1",
      "https://windirstat.net/",
      "https://github.com/windirstat/windirstat/blob/master/windirstat/res/langs/lang_en.txt"
    ],
    "searchPhrases": [
      "what is taking up space on my pc",
      "find large files windows 11",
      "find large files on mac",
      "disk space analyzer",
      "folder size",
      "find largest folders",
      "find largest folders windows"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "restore-files-from-trash",
    "niche": "files-folders",
    "title": "Restore deleted files from Trash or the Recycle Bin",
    "description": "Put a deleted file back where it was on Mac or Windows, and know which backup to check if the bin is empty.",
    "answer": "Open Trash on a Mac or the Recycle Bin on Windows. Select the file and use Put Back or Restore to return it to its original folder.",
    "mac": [
      {
        "text": "Click Trash in the Dock, select the file, and choose File → Put Back. To put it somewhere else, drag it out of Trash into a folder you choose."
      },
      {
        "text": "If the file is no longer in Trash and you use Time Machine, open the original folder in Finder, browse Time Machine backups, select the file, and click Restore."
      }
    ],
    "windows": [
      {
        "text": "Open Recycle Bin from the desktop. Right-click the file and choose Restore. Open its original folder to find it."
      },
      {
        "text": "If you had File History set up, right-click the original folder and choose Restore previous versions. Pick a version from before the deletion, then choose Open → Open in File History to copy out the file you need."
      }
    ],
    "common": [],
    "prompt": "Restore workshop-notes.txt from Trash or the Recycle Bin to its original folder.",
    "proof": {
      "text": "A sample note went into an isolated Linux Trash and came back to its original Documents folder with the same SHA-256 hash.",
      "files": [
        {
          "name": "restore-files-from-trash.txt",
          "href": "/how-files/restore-files-from-trash/restore-files-from-trash.txt",
          "bytes": 625,
          "kind": "Text"
        }
      ],
      "previews": [
        {
          "kind": "text",
          "name": "restore-files-from-trash.txt",
          "text": "Restore from Trash — synthetic text file, isolated Linux Trash\n\n2.90.1\ntrash-restore 0.26.9.29\n\n$ sha256sum workshop-notes.txt   # before placing in Trash\n77c17295005f8aee54ebcc59b8b8db8842acd63b59018f00ce3022b6031ad159  workshop-notes.txt\n\n$ gio trash workshop-notes.txt\nAbsent from Documents; present in the isolated Trash.\n\n$ trash-restore .   # selected entry 0\n   0 2026-12-06 06:26:50 Documents/workshop-notes.txt\nWhat file to restore [0..0]: \n$ sha256sum workshop-notes.txt   # after restore\n77c17295005f8aee54ebcc59b8b8db8842acd63b59018f00ce3022b6031ad159  workshop-notes.txt\nRestored to Documents; contents match.",
          "log": true
        }
      ]
    },
    "related": [
      "files-folders/find-files-containing-text",
      "photos-files/find-duplicate-photos",
      "files-folders/move-files-from-subfolders-into-one-folder"
    ],
    "sources": [
      "https://support.apple.com/guide/mac-help/delete-files-and-folders-on-mac-mchlp1093/mac",
      "https://support.apple.com/guide/mac-help/restore-files-mh11422/mac",
      "https://support.microsoft.com/en-us/windows/experience/storage-filemanagement/find-the-recycle-bin-in-windows",
      "https://www.lifewire.com/how-to-restore-deleted-files-from-the-recycle-bin-2624515",
      "https://support.microsoft.com/en-us/windows/back-up-and-restore-with-file-history-7bf065bf-f1ea-0a78-c1cf-7dcf51cc8bfc",
      "https://github.com/andreafrancia/trash-cli"
    ],
    "searchPhrases": [
      "restore files from recycle bin",
      "recover deleted files from trash"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "extract-multiple-zip-files-at-once",
    "niche": "files-folders",
    "title": "Extract multiple ZIP files at once, each into its own folder",
    "description": "Unzip a whole batch on Mac or Windows. Give each archive its own folder so files with the same name don’t get mixed together.",
    "answer": "Extract each ZIP into a folder named after the archive. That keeps files like `notes.txt` from different ZIPs separate.",
    "mac": [
      {
        "text": "Put the ZIPs together in one folder. Open Terminal, type `cd` and a space, drag that folder in from Finder, and press Return."
      },
      {
        "text": "Paste this to create one folder per ZIP. If an output folder already exists, this leaves it alone.",
        "code": "for z in ./*.[zZ][iI][pP](N); do\n  mkdir \"${z%.*}\" && unzip -n \"$z\" -d \"${z%.*}\"\ndone"
      }
    ],
    "windows": [
      {
        "text": "Install [7-Zip](https://www.7-zip.org/download.html). Put the ZIPs together in a fresh folder in File Explorer and select them all."
      },
      {
        "text": "Right-click; on Windows 11, choose Show more options if needed. Open the 7-Zip menu and choose `Extract to \"*\\\"` to create one folder per archive, not Extract Here."
      }
    ],
    "common": [],
    "prompt": "Extract every ZIP in my Course Downloads folder into its own folder named after the archive and leave all the ZIPs intact.",
    "proof": {
      "text": "Two archives produced two folders and four files. Each folder kept its own `notes.txt`, and both extraction methods produced identical contents.",
      "files": [
        {
          "name": "extracted-course-files.zip",
          "href": "/how-files/extract-multiple-zip-files-at-once/extracted-course-files.zip",
          "bytes": 608,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "extracted-course-files.zip",
          "items": [
            {
              "name": "Week 1/handouts/checklist.txt",
              "bytes": 22
            },
            {
              "name": "Week 1/notes.txt",
              "bytes": 25
            },
            {
              "name": "Week 2/handouts/checklist.txt",
              "bytes": 22
            },
            {
              "name": "Week 2/notes.txt",
              "bytes": 25
            }
          ]
        }
      ]
    },
    "related": [
      "files-folders/open-rar-file",
      "files-folders/zip-file-too-large-to-email",
      "files-folders/move-files-from-subfolders-into-one-folder"
    ],
    "sources": [
      "https://support.apple.com/guide/mac-help/zip-and-unzip-files-and-folders-on-mac-mchlp2528/mac",
      "https://github.com/apple-oss-distributions/zip",
      "https://keith.github.io/xcode-man-pages/unzip.1.html",
      "https://www.7-zip.org/download.html",
      "https://7-zip.opensource.jp/chm/cmdline/switches/output_dir.htm",
      "https://www.xda-developers.com/how-extract-multiple-zip-files-windows-11/"
    ],
    "searchPhrases": [
      "extract multiple zip files at once",
      "unzip multiple files at once",
      "extract multiple zip files at once windows 11",
      "extract multiple zip files at once mac",
      "how to extract all zip files at once"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "convert-mkv-to-mp4",
    "niche": "video",
    "title": "Convert MKV to MP4 without losing quality",
    "description": "Copy H.264 video and AAC audio from MKV into an MP4 without re-encoding. Follow the local FFmpeg steps on Mac or Windows.",
    "answer": "If your MKV already contains H.264 video and AAC audio, use FFmpeg to copy those tracks into an MP4. The file format changes, but the picture and sound stay the same.",
    "mac": [
      {
        "text": "Install [Homebrew](https://brew.sh/) if needed. In Terminal, install FFmpeg and open Downloads.",
        "code": "brew install ffmpeg\ncd \"$HOME/Downloads\""
      }
    ],
    "windows": [
      {
        "text": "On x64 Windows, open PowerShell. Install FFmpeg with [WinGet](https://learn.microsoft.com/en-us/windows/package-manager/winget/install), included in App Installer.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "Close and reopen PowerShell, then open Downloads.",
        "code": "Set-Location \"$HOME/Downloads\""
      }
    ],
    "common": [
      {
        "text": "Put a copy named video.mkv in Downloads. Check the first video and audio tracks for h264 and aac.",
        "code": "ffprobe -v error -show_entries stream=index,codec_type,codec_name -of csv=p=0 \"video.mkv\""
      },
      {
        "text": "Copy those tracks into a new MP4. For captions that always show, burn them in separately.",
        "code": "ffmpeg -n -i \"video.mkv\" -map 0:v:0 -map \"0:a:0?\" -c copy -movflags +faststart \"video-remuxed.mp4\""
      }
    ],
    "prompt": "Convert the MKVs in my Videos folder to MP4 by copying compatible picture and sound tracks, and keep the originals.",
    "proof": {
      "text": "The example MKV became an MP4 with identical H.264 video and AAC audio packets.",
      "files": [
        {
          "name": "video-remuxed.mp4",
          "href": "/how-files/convert-mkv-to-mp4/video-remuxed.mp4",
          "bytes": 208374,
          "kind": "MP4 video"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/convert-mkv-to-mp4/video-remuxed-frame.jpg",
          "width": 320,
          "height": 180,
          "alt": "A frame from video-remuxed.mp4",
          "frame": true
        }
      ]
    },
    "related": [
      "video/burn-subtitles-into-video",
      "downloads/hevc-video-wont-play",
      "video/join-mp4-without-reencoding"
    ],
    "sources": [
      "https://ffmpeg.org/download.html",
      "https://ffmpeg.org/ffmpeg.html",
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://stella.sh/how/video/convert-mkv-to-mp4"
    ],
    "searchPhrases": [
      "convert mkv to mp4",
      "mkv won't play on tv",
      "convert mkv to mp4 without losing quality",
      "convert mkv to mp4 with subtitles",
      "tv says format not supported mkv",
      "mkv to mp4 without",
      "mkv to mp4 without re encoding"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "extract-audio-from-mp4",
    "niche": "video",
    "title": "Extract audio from an MP4 on Mac or Windows",
    "description": "Save just the sound from an MP4 as M4A without losing quality, or make an MP3. Both FFmpeg recipes work locally.",
    "answer": "Use FFmpeg to save just the audio from an MP4. If the sound is AAC, copy it to M4A without changing the quality. Choose MP3 if you need that format instead.",
    "mac": [
      {
        "text": "Install [Homebrew](https://brew.sh/) if needed. In Terminal, install FFmpeg and open Downloads.",
        "code": "brew install ffmpeg\ncd \"$HOME/Downloads\""
      }
    ],
    "windows": [
      {
        "text": "On x64 Windows, open PowerShell. Install FFmpeg with [WinGet](https://learn.microsoft.com/en-us/windows/package-manager/winget/install), included in App Installer.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "Close and reopen PowerShell, then open Downloads.",
        "code": "Set-Location \"$HOME/Downloads\""
      }
    ],
    "common": [
      {
        "text": "Put a copy named video.mp4 in Downloads. To copy its first AAC audio track as-is, run:",
        "code": "ffmpeg -n -i \"video.mp4\" -map 0:a:0 -c:a copy \"sound.m4a\""
      },
      {
        "text": "For an MP3 instead, run this to convert the first audio track:",
        "code": "ffmpeg -n -i \"video.mp4\" -map 0:a:0 -c:a libmp3lame -q:a 2 \"sound.mp3\""
      }
    ],
    "prompt": "Extract the sound from the MP4 in my Downloads into an audio file beside the video without changing the original.",
    "proof": {
      "text": "The example MP4 yielded a 4-second M4A with the exact same AAC audio and no picture.",
      "files": [
        {
          "name": "sound.m4a",
          "href": "/how-files/extract-audio-from-mp4/sound.m4a",
          "bytes": 50120,
          "kind": "M4A audio"
        },
        {
          "name": "sound.mp3",
          "href": "/how-files/extract-audio-from-mp4/sound.mp3",
          "bytes": 18291,
          "kind": "MP3 audio"
        }
      ],
      "previews": [
        {
          "kind": "audio",
          "src": "/how-files/extract-audio-from-mp4/sound.m4a",
          "name": "sound.m4a"
        },
        {
          "kind": "audio",
          "src": "/how-files/extract-audio-from-mp4/sound.mp3",
          "name": "sound.mp3"
        }
      ]
    },
    "related": [
      "audio/convert-m4a-to-mp3",
      "video/trim-video-without-reencoding",
      "downloads/fix-audio-out-of-sync-with-video"
    ],
    "sources": [
      "https://ffmpeg.org/download.html",
      "https://ffmpeg.org/ffmpeg.html",
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg"
    ],
    "searchPhrases": [
      "extract audio from mp4"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "trim-video-without-reencoding",
    "niche": "video",
    "title": "Trim a video without re-encoding",
    "description": "Save just the part of an MP4 you want without re-encoding it. Find the clean starting points and copy a clip using FFmpeg on Mac or Windows.",
    "answer": "To trim an MP4 without losing picture quality, copy the part you want instead of re-encoding it. Pick a keyframe, a picture the player can start from on its own, as the start of your clip.",
    "mac": [
      {
        "text": "Install [Homebrew](https://brew.sh/) if needed. In Terminal, install FFmpeg and open Downloads.",
        "code": "brew install ffmpeg\ncd \"$HOME/Downloads\""
      }
    ],
    "windows": [
      {
        "text": "On x64 Windows, open PowerShell. Install FFmpeg with [WinGet](https://learn.microsoft.com/en-us/windows/package-manager/winget/install), included in App Installer.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "Close and reopen PowerShell, then open Downloads.",
        "code": "Set-Location \"$HOME/Downloads\""
      }
    ],
    "common": [
      {
        "text": "Put a copy named video.mp4 in Downloads. List the keyframe times in seconds.",
        "code": "ffprobe -v error -select_streams v:0 -skip_frame nokey -show_entries frame=best_effort_timestamp_time -of csv=p=0 \"video.mp4\""
      },
      {
        "text": "Choose a listed start time for -ss and a clip length for -t. This saves about two seconds from the keyframe at 2; a copied clip can run a few frames longer than -t. Play the clip to check the end; for an exact cut at any frame, use an editor that re-encodes.",
        "code": "ffmpeg -n -ss 2 -i \"video.mp4\" -t 2 -map 0:v:0 -map \"0:a:0?\" -c copy \"clip.mp4\""
      }
    ],
    "prompt": "Save the 12-second section of my recording starting nearest 30 seconds as a separate clip without re-encoding it.",
    "proof": {
      "text": "The example cut started at 2.000 seconds. All 48 video packets in the new two-second clip matched the original.",
      "files": [
        {
          "name": "clip.mp4",
          "href": "/how-files/trim-video-without-reencoding/clip.mp4",
          "bytes": 110843,
          "kind": "MP4 video"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/trim-video-without-reencoding/clip-frame.jpg",
          "width": 320,
          "height": 180,
          "alt": "A frame from clip.mp4",
          "frame": true
        }
      ]
    },
    "related": [
      "video/cut-out-part-of-video",
      "video/join-mp4-without-reencoding",
      "video/convert-mkv-to-mp4"
    ],
    "sources": [
      "https://ffmpeg.org/download.html",
      "https://ffmpeg.org/ffmpeg.html",
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://ffmpeg.org/ffprobe.html",
      "https://github.com/mifi/lossless-cut",
      "https://stella.sh/how/video/cut-out-part-of-video"
    ],
    "searchPhrases": [
      "trim video without re",
      "trim video",
      "trim video without re encoding"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "convert-hdr-video-to-sdr",
    "niche": "video",
    "title": "Convert HDR phone video to SDR",
    "description": "Fix washed-out colors when sharing HLG HDR phone footage. Make an SDR MP4 with FFmpeg on Mac or Windows and keep the HDR original.",
    "answer": "If an SDR player makes your HDR phone clip look washed out, save a separate SDR copy that maps the colors and brightness into the range that player expects. For HLG footage, FFmpeg can do it locally.",
    "mac": [
      {
        "text": "Install [Homebrew](https://brew.sh/) if needed. In Terminal, install FFmpeg Full and use it for this window.",
        "code": "brew install ffmpeg-full\nexport PATH=\"$(brew --prefix ffmpeg-full)/bin:$PATH\"\ncd \"$HOME/Downloads\""
      }
    ],
    "windows": [
      {
        "text": "On x64 Windows, open PowerShell. Install FFmpeg with [WinGet](https://learn.microsoft.com/en-us/windows/package-manager/winget/install), included in App Installer.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "Close and reopen PowerShell, then open Downloads.",
        "code": "Set-Location \"$HOME/Downloads\""
      }
    ],
    "common": [
      {
        "text": "Put a copy named hdr.mov in Downloads. Check that the output lists arib-std-b67 and bt2020 for this HLG recipe.",
        "code": "ffprobe -v error -select_streams v:0 -show_entries stream=color_transfer,color_primaries,color_space -of default=nw=1 \"hdr.mov\""
      },
      {
        "text": "Make the SDR MP4. Open sdr.mp4 in the player where the original looked washed out.",
        "code": "ffmpeg -n -i \"hdr.mov\" -map 0:v:0 -map \"0:a:0?\" -vf \"zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=709,tonemap=mobius,zscale=t=709:m=709:r=limited,format=yuv420p\" -c:v libx264 -colorspace bt709 -color_trc bt709 -color_primaries bt709 -c:a aac -movflags +faststart \"sdr.mp4\""
      }
    ],
    "prompt": "Make an SDR MP4 copy of the HDR phone clip in Downloads so its colors look right in a standard video player.",
    "proof": {
      "text": "The example 10-bit HLG MOV became a 4-second SDR MP4 with BT.709 picture and AAC sound.",
      "files": [
        {
          "name": "sdr.mp4",
          "href": "/how-files/convert-hdr-video-to-sdr/sdr.mp4",
          "bytes": 145059,
          "kind": "MP4 video"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/convert-hdr-video-to-sdr/sdr-frame.png",
          "width": 320,
          "height": 180,
          "alt": "A frame from sdr.mp4",
          "frame": true
        }
      ]
    },
    "related": [
      "downloads/hevc-video-wont-play",
      "video/compress-video-for-discord",
      "video/burn-subtitles-into-video"
    ],
    "sources": [
      "https://ffmpeg.org/download.html",
      "https://ffmpeg.org/ffmpeg.html",
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/ffmpeg-full",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://ffmpeg.org/ffmpeg-filters.html",
      "https://ffmpeg.org/ffprobe.html",
      "https://support.apple.com/en-us/116944",
      "https://stella.sh/how/downloads/hevc-video-wont-play"
    ],
    "searchPhrases": [
      "convert hdr video to sdr",
      "iphone hdr video washed out"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "burn-subtitles-into-video",
    "niche": "video",
    "title": "Burn SRT subtitles into an MP4",
    "description": "Make subtitles stay visible when you share an MP4. Burn an SRT file into the picture locally with FFmpeg on Mac or Windows.",
    "answer": "Burn the SRT into the picture with FFmpeg to make the subtitles always visible. The new MP4 shows them without a subtitle file or a setting the viewer has to turn on.",
    "mac": [
      {
        "text": "Install [Homebrew](https://brew.sh/) if needed. In Terminal, install FFmpeg Full and use it for this window.",
        "code": "brew install ffmpeg-full\nexport PATH=\"$(brew --prefix ffmpeg-full)/bin:$PATH\"\ncd \"$HOME/Downloads\""
      }
    ],
    "windows": [
      {
        "text": "On x64 Windows, open PowerShell. Install FFmpeg with [WinGet](https://learn.microsoft.com/en-us/windows/package-manager/winget/install), included in App Installer.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "Close and reopen PowerShell, then open Downloads.",
        "code": "Set-Location \"$HOME/Downloads\""
      }
    ],
    "common": [
      {
        "text": "Put copies named video.mp4 and captions.srt in Downloads. Save the SRT as UTF-8, then make a copy of the video with the captions on the picture.",
        "code": "ffmpeg -n -i \"video.mp4\" -vf \"subtitles=captions.srt\" -c:v libx264 -c:a copy \"captioned.mp4\""
      },
      {
        "text": "Open captioned.mp4 and check a spot where a subtitle should appear."
      }
    ],
    "prompt": "Burn the SRT beside the video in my Downloads into a new MP4 so the subtitles always show.",
    "proof": {
      "text": "The example MP4 shows the second caption at 2.5 seconds without a subtitle track.",
      "files": [
        {
          "name": "captioned.mp4",
          "href": "/how-files/burn-subtitles-into-video/captioned.mp4",
          "bytes": 166945,
          "kind": "MP4 video"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/burn-subtitles-into-video/caption-on-frame.png",
          "width": 320,
          "height": 180,
          "alt": "A frame from captioned.mp4",
          "frame": true
        }
      ]
    },
    "related": [
      "video/convert-mkv-to-mp4",
      "video/trim-video-without-reencoding"
    ],
    "sources": [
      "https://ffmpeg.org/download.html",
      "https://ffmpeg.org/ffmpeg.html",
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/ffmpeg-full",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://ffmpeg.org/ffmpeg-filters.html",
      "https://stella.sh/ai/fix-srt-subtitle-drift"
    ],
    "searchPhrases": [
      "burn subtitles into video",
      "add subtitles to video"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "join-mp4-without-reencoding",
    "niche": "video",
    "title": "Join MP4 clips without re-encoding",
    "description": "Put matching MP4 clips from the same recording into one file without converting the picture or sound. Local FFmpeg steps for Mac and Windows.",
    "answer": "To join MP4 clips without losing quality, list the files in order and have FFmpeg copy them into one MP4. This works for matching clips, such as parts from one recorder with the same recording settings.",
    "mac": [
      {
        "text": "Install [Homebrew](https://brew.sh/) if needed. In Terminal, install FFmpeg and open Downloads.",
        "code": "brew install ffmpeg\ncd \"$HOME/Downloads\""
      }
    ],
    "windows": [
      {
        "text": "On x64 Windows, open PowerShell. Install FFmpeg with [WinGet](https://learn.microsoft.com/en-us/windows/package-manager/winget/install), included in App Installer.",
        "code": "winget install --id Gyan.FFmpeg --exact"
      },
      {
        "text": "Close and reopen PowerShell, then open Downloads.",
        "code": "Set-Location \"$HOME/Downloads\""
      }
    ],
    "common": [
      {
        "text": "Put copies named 01.mp4 and 02.mp4 in Downloads in the order you want. Save these two lines as clips.txt there. Use TextEdit → Format → Make Plain Text on Mac or Save As → ANSI in Notepad on Windows.",
        "code": "file '01.mp4'\nfile '02.mp4'"
      },
      {
        "text": "Run this and play across the join to check picture and sound.",
        "code": "ffmpeg -n -f concat -i \"clips.txt\" -c copy -movflags +faststart \"joined.mp4\""
      }
    ],
    "prompt": "Join the numbered MP4 clips from the same recording in order into one file without re-encoding them.",
    "proof": {
      "text": "Two four-second clips became one eight-second video; all 192 pictures matched the originals in order.",
      "files": [
        {
          "name": "joined.mp4",
          "href": "/how-files/join-mp4-without-reencoding/joined.mp4",
          "bytes": 416547,
          "kind": "MP4 video"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/join-mp4-without-reencoding/joined-frame.jpg",
          "width": 320,
          "height": 180,
          "alt": "A frame from joined.mp4",
          "frame": true
        }
      ]
    },
    "related": [
      "video/trim-video-without-reencoding",
      "video/cut-out-part-of-video",
      "video/convert-mkv-to-mp4"
    ],
    "sources": [
      "https://ffmpeg.org/download.html",
      "https://ffmpeg.org/ffmpeg.html",
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://ffmpeg.org/ffmpeg-formats.html",
      "https://stella.sh/how/video/cut-out-part-of-video"
    ],
    "searchPhrases": [
      "join mp4 files without re encoding",
      "combine videos into one"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "merge-pdf-files",
    "niche": "files-folders",
    "title": "Merge PDF files into one, in the right order",
    "description": "Combine PDFs into one file without uploading them. Put the pages in the right order with Preview on Mac or PDF24 Creator on Windows.",
    "answer": "To merge PDFs, add them to a new PDF in the order you want them to appear. Preview on Mac and PDF24 Creator on Windows do it without uploading your files.",
    "mac": [
      {
        "text": "Open the PDF that should go first in Preview. Choose File > Duplicate, then View > Thumbnails on the copy."
      },
      {
        "text": "Drag the next PDF from Finder below the last thumbnail. Repeat in order, then choose File > Save and name the combined file."
      }
    ],
    "windows": [
      {
        "text": "Install PDF24 Creator from PDF24 and open PDF24 Toolbox from Start. Choose Merge PDF."
      },
      {
        "text": "Add your PDFs, drag the file cards into the right order, then merge and save the new PDF."
      }
    ],
    "common": [],
    "prompt": "Combine cover.pdf, forms.pdf and directions.pdf from my Downloads folder into merged-packet.pdf in that order, leaving the originals untouched.",
    "proof": {
      "text": "Three sample PDFs became one four-page packet: Registration, Supply list, Session schedule, then Site directions. The text stayed selectable.",
      "files": [
        {
          "name": "merged-packet.pdf",
          "href": "/how-files/merge-pdf-files/merged-packet.pdf",
          "bytes": 3584,
          "kind": "PDF"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/merge-pdf-files/merged-packet-page-1.png",
          "width": 557,
          "height": 720,
          "alt": "Page 1 of merged-packet.pdf",
          "page": 1
        },
        {
          "kind": "image",
          "src": "/how-files/merge-pdf-files/merged-packet-page-2.png",
          "width": 557,
          "height": 720,
          "alt": "Page 2 of merged-packet.pdf",
          "page": 2
        },
        {
          "kind": "image",
          "src": "/how-files/merge-pdf-files/merged-packet-page-3.png",
          "width": 557,
          "height": 720,
          "alt": "Page 3 of merged-packet.pdf",
          "page": 3
        },
        {
          "kind": "image",
          "src": "/how-files/merge-pdf-files/merged-packet-page-4.png",
          "width": 557,
          "height": 720,
          "alt": "Page 4 of merged-packet.pdf",
          "page": 4
        }
      ]
    },
    "related": [
      "files-folders/extract-pages-from-pdf",
      "files-folders/rotate-pdf-page",
      "files-folders/compress-pdf-under-2mb"
    ],
    "sources": [
      "https://support.apple.com/guide/preview/combine-pdfs-prvw43696/mac",
      "https://tools.pdf24.org/en/creator",
      "https://tools.pdf24.org/en/merge-pdf",
      "https://qpdf.readthedocs.io/en/stable/cli.html#page-selection"
    ],
    "searchPhrases": [
      "merge pdf files",
      "combine pdf files into one",
      "merge pdf files in order",
      "combine pdfs for rental application",
      "merge pdf without uploading",
      "merge pdf files offline"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "extract-pages-from-pdf",
    "niche": "files-folders",
    "title": "Extract specific pages from a PDF",
    "description": "Save just the pages you need, even if they aren't next to each other. Make a new PDF on Mac or Windows without changing the original.",
    "answer": "To extract pages from a PDF, select the pages you want and save them as one new PDF. They don't have to be next to each other: you can keep page 2 and pages 4–5, for example.",
    "mac": [
      {
        "text": "Open report.pdf in Preview, choose File > Duplicate, and then View > Thumbnails on the copy."
      },
      {
        "text": "For a six-page report, hold Command and click the thumbnails for pages 1, 3 and 6. Press Delete, then choose File > Save and name the copy selected.pdf."
      }
    ],
    "windows": [
      {
        "text": "Install PDF24 Creator. Open PDF24 Toolbox and choose Extract PDF pages."
      },
      {
        "text": "Add report.pdf. Click the thumbnails for 2, 4 and 5, then extract and save them together as selected.pdf."
      }
    ],
    "common": [],
    "prompt": "Save pages 2 and 4–5 of report.pdf in Downloads as selected.pdf and leave report.pdf unchanged.",
    "proof": {
      "text": "The six-page test report became a three-page PDF with Materials, Budget and Venue, in that order. All three pages kept their selectable text.",
      "files": [
        {
          "name": "selected.pdf",
          "href": "/how-files/extract-pages-from-pdf/selected.pdf",
          "bytes": 2286,
          "kind": "PDF"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/extract-pages-from-pdf/selected-page-1.png",
          "width": 557,
          "height": 720,
          "alt": "Page 1 of selected.pdf",
          "page": 1
        },
        {
          "kind": "image",
          "src": "/how-files/extract-pages-from-pdf/selected-page-2.png",
          "width": 557,
          "height": 720,
          "alt": "Page 2 of selected.pdf",
          "page": 2
        },
        {
          "kind": "image",
          "src": "/how-files/extract-pages-from-pdf/selected-page-3.png",
          "width": 557,
          "height": 720,
          "alt": "Page 3 of selected.pdf",
          "page": 3
        }
      ]
    },
    "related": [
      "files-folders/merge-pdf-files",
      "files-folders/rotate-pdf-page",
      "files-folders/make-scanned-pdf-searchable"
    ],
    "sources": [
      "https://support.apple.com/guide/preview/add-delete-or-move-pdf-pages-prvw11793/mac",
      "https://support.apple.com/guide/preview/combine-pdfs-prvw43696/mac",
      "https://tools.pdf24.org/en/creator",
      "https://tools.pdf24.org/en/extract-pdf-pages",
      "https://qpdf.readthedocs.io/en/stable/cli.html#page-selection"
    ],
    "searchPhrases": [
      "extract pages from pdf",
      "extract specific pages from pdf"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "compress-pdf-under-2mb",
    "niche": "files-folders",
    "title": "Compress a PDF under 2 MB",
    "description": "Shrink a PDF to fit a 2 MB upload limit. Compress images on your Mac or Windows PC, then check the size and readability before sending.",
    "answer": "To get a PDF under 2 MB, save a compressed copy with smaller images, then check its actual size. Start at 150 DPI so you can see how the result looks before compressing it further.",
    "mac": [
      {
        "text": "Install Homebrew, open Terminal, and install Ghostscript.",
        "code": "brew install ghostscript"
      },
      {
        "text": "Put the input in Downloads as application.pdf. Run this to make small.pdf using Ghostscript’s 150 DPI setting for large images.",
        "code": "cd ~/Downloads\ngs -sDEVICE=pdfwrite -dPDFSETTINGS=/ebook -dNOPAUSE -dBATCH -sOutputFile=small.pdf application.pdf"
      },
      {
        "text": "In Finder, select small.pdf and press Command-I. If it's still too big, try /screen in place of /ebook and reopen the result to check the small print."
      }
    ],
    "windows": [
      {
        "text": "Install PDF24 Creator. In PDF24 Toolbox, choose Compress PDF and add the original. Set DPI to 150, click Compress, and save a new copy."
      },
      {
        "text": "Right-click the new file and choose Properties to check its size. If it's still over the limit, lower DPI or image quality in PDF24 and check that the smallest text still reads clearly."
      }
    ],
    "common": [],
    "prompt": "Save application.pdf from Downloads as a readable copy under 2 MB, keep the original, and tell me the new file size.",
    "proof": {
      "text": "The three-page sample shrank from 7.39 MB to 0.97 MB (86.9% smaller), with all pages and selectable text intact.",
      "files": [
        {
          "name": "small.pdf",
          "href": "/how-files/compress-pdf-under-2mb/small.pdf",
          "bytes": 971243,
          "kind": "PDF"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/compress-pdf-under-2mb/small-page-1.png",
          "width": 557,
          "height": 720,
          "alt": "Page 1 of small.pdf",
          "page": 1
        },
        {
          "kind": "image",
          "src": "/how-files/compress-pdf-under-2mb/small-page-2.png",
          "width": 557,
          "height": 720,
          "alt": "Page 2 of small.pdf",
          "page": 2
        },
        {
          "kind": "image",
          "src": "/how-files/compress-pdf-under-2mb/small-page-3.png",
          "width": 557,
          "height": 720,
          "alt": "Page 3 of small.pdf",
          "page": 3
        }
      ]
    },
    "related": [
      "files-folders/extract-pages-from-pdf",
      "files-folders/merge-pdf-files",
      "files-folders/pdf-to-jpg"
    ],
    "sources": [
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/ghostscript",
      "https://ghostscript.readthedocs.io/en/latest/VectorDevices.html#controls-and-features-specific-to-postscript-and-pdf-input",
      "https://tools.pdf24.org/en/creator",
      "https://tools.pdf24.org/en/compress-pdf"
    ],
    "searchPhrases": [
      "compress pdf",
      "compress pdf under 2mb"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "pdf-to-jpg",
    "niche": "files-folders",
    "title": "Convert PDF pages to JPG images",
    "description": "Save each page of a PDF as its own numbered JPG at a readable resolution, using Poppler on Mac or PDF24 Creator on Windows.",
    "answer": "Convert a PDF to JPG by saving a picture of each whole page. The pictures keep the layout, headings and graphics together, in numbered files you can share separately.",
    "mac": [
      {
        "text": "Install Homebrew, open Terminal, then install Poppler.",
        "code": "brew install poppler"
      },
      {
        "text": "Put leaflet.pdf in Downloads. Run these lines to save pages as leaflet-1.jpg, leaflet-2.jpg and so on in the jpg-pages folder.",
        "code": "cd ~/Downloads\nmkdir -p jpg-pages\npdftoppm -jpeg -r 150 leaflet.pdf jpg-pages/leaflet"
      }
    ],
    "windows": [
      {
        "text": "Install PDF24 Creator and open PDF24 Toolbox. Choose PDF to Images and add your PDF."
      },
      {
        "text": "Select JPG and set DPI to 150. Convert, then save the JPGs. Open the first and last image to check the page order and size."
      }
    ],
    "common": [],
    "prompt": "Save each page of leaflet.pdf in Downloads as a numbered JPG at 150 DPI in a folder named jpg-pages.",
    "proof": {
      "text": "A two-page sample became leaflet-1.jpg and leaflet-2.jpg. Both are 1,275 × 1,650 pixels at 150 DPI. The download contains the two JPGs.",
      "files": [
        {
          "name": "jpg-pages.zip",
          "href": "/how-files/pdf-to-jpg/jpg-pages.zip",
          "bytes": 35882,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "jpg-pages.zip",
          "items": [
            {
              "name": "leaflet-1.jpg",
              "bytes": 53566
            },
            {
              "name": "leaflet-2.jpg",
              "bytes": 50155
            }
          ]
        },
        {
          "kind": "image",
          "src": "/how-files/pdf-to-jpg/inside-leaflet-1.jpg",
          "width": 1275,
          "height": 1650,
          "alt": "leaflet-1.jpg from jpg-pages.zip",
          "inside": "leaflet-1.jpg"
        },
        {
          "kind": "image",
          "src": "/how-files/pdf-to-jpg/inside-leaflet-2.jpg",
          "width": 1275,
          "height": 1650,
          "alt": "leaflet-2.jpg from jpg-pages.zip",
          "inside": "leaflet-2.jpg"
        }
      ]
    },
    "related": [
      "files-folders/extract-pages-from-pdf",
      "files-folders/compress-pdf-under-2mb",
      "files-folders/make-scanned-pdf-searchable"
    ],
    "sources": [
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/poppler",
      "https://manpages.debian.org/stable/poppler-utils/pdftoppm.1.en.html",
      "https://tools.pdf24.org/en/creator",
      "https://tools.pdf24.org/en/pdf-to-images"
    ],
    "searchPhrases": [
      "pdf to jpg",
      "convert pdf to jpg"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "make-scanned-pdf-searchable",
    "niche": "files-folders",
    "title": "Make a scanned PDF searchable",
    "description": "Add a searchable text layer to a scanned PDF without changing its page layout. Run OCR locally on Mac or Windows, then find and copy words from the result.",
    "answer": "Run text recognition (OCR) on the scan to add a text layer over the page images. Save a new PDF, then search it for a word you can see on the page.",
    "mac": [
      {
        "text": "Install Homebrew. Open Terminal and install OCRmyPDF, which pulls in the text recognition tools.",
        "code": "brew install ocrmypdf"
      },
      {
        "text": "Put scan.pdf in Downloads and run the command for an English scan. Open searchable.pdf and press Command-F to find a word from the page.",
        "code": "cd ~/Downloads\nocrmypdf -l eng --output-type pdf --optimize 0 scan.pdf searchable.pdf"
      }
    ],
    "windows": [
      {
        "text": "Install PDF24 Creator. Open PDF24 Toolbox, choose PDF OCR, and add scan.pdf."
      },
      {
        "text": "Choose the document's language, start OCR and save the new PDF as searchable.pdf. Reopen it and use Ctrl-F to check a word from the scan."
      }
    ],
    "common": [],
    "prompt": "Make scan.pdf in Downloads searchable with English text recognition and save a searchable.pdf copy without replacing the original.",
    "proof": {
      "text": "The original scan had no selectable text on either page. In the new PDF, you can find ‘24 amber crates’ on page 1 and ‘twelve lanterns passed inspection’ on page 2.",
      "files": [
        {
          "name": "searchable.pdf",
          "href": "/how-files/make-scanned-pdf-searchable/searchable.pdf",
          "bytes": 119454,
          "kind": "PDF"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/make-scanned-pdf-searchable/searchable-page-1.png",
          "width": 557,
          "height": 720,
          "alt": "Page 1 of searchable.pdf",
          "page": 1
        },
        {
          "kind": "image",
          "src": "/how-files/make-scanned-pdf-searchable/searchable-page-2.png",
          "width": 557,
          "height": 720,
          "alt": "Page 2 of searchable.pdf",
          "page": 2
        }
      ]
    },
    "related": [
      "files-folders/rotate-pdf-page",
      "files-folders/extract-pages-from-pdf",
      "files-folders/compress-pdf-under-2mb"
    ],
    "sources": [
      "https://brew.sh/",
      "https://ocrmypdf.readthedocs.io/en/latest/installation.html",
      "https://ocrmypdf.readthedocs.io/en/latest/cookbook.html",
      "https://tools.pdf24.org/en/creator",
      "https://tools.pdf24.org/en/ocr-pdf"
    ],
    "searchPhrases": [
      "make scanned pdf searchable",
      "ocr pdf offline"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "rotate-pdf-page",
    "niche": "files-folders",
    "title": "Rotate one PDF page and save it that way",
    "description": "Fix the one sideways or upside-down page in a PDF. Save the rotation on Mac or Windows so the page stays upright when someone else opens it.",
    "answer": "To make a rotation stick, rotate the page itself and save a new PDF. Rotating the view only changes how the file looks on your screen right now.",
    "mac": [
      {
        "text": "Open sideways.pdf in Preview and choose File > Duplicate. In the copy, choose View > Thumbnails and click the sideways page, not the main preview."
      },
      {
        "text": "Choose Tools > Rotate Left or Tools > Rotate Right. Save as upright.pdf and reopen it to check that just the selected page turned."
      }
    ],
    "windows": [
      {
        "text": "Install PDF24 Creator. Open PDF24 Toolbox, choose Rotate PDF pages and add sideways.pdf."
      },
      {
        "text": "Use the rotate arrow on the sideways page's thumbnail. Save as upright.pdf, then reopen it to confirm the page stays upright."
      }
    ],
    "common": [],
    "prompt": "Rotate only page 2 of sideways.pdf in Downloads 90 degrees clockwise and save a new copy as upright.pdf.",
    "proof": {
      "text": "Page 2 went from sideways to upright; pages 1 and 3 stayed put. Reopening the new PDF showed the saved rotation with the same selectable text.",
      "files": [
        {
          "name": "upright.pdf",
          "href": "/how-files/rotate-pdf-page/upright.pdf",
          "bytes": 2523,
          "kind": "PDF"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/rotate-pdf-page/upright-page-1.png",
          "width": 557,
          "height": 720,
          "alt": "Page 1 of upright.pdf",
          "page": 1
        },
        {
          "kind": "image",
          "src": "/how-files/rotate-pdf-page/upright-page-2.png",
          "width": 557,
          "height": 720,
          "alt": "Page 2 of upright.pdf",
          "page": 2
        },
        {
          "kind": "image",
          "src": "/how-files/rotate-pdf-page/upright-page-3.png",
          "width": 557,
          "height": 720,
          "alt": "Page 3 of upright.pdf",
          "page": 3
        }
      ]
    },
    "related": [
      "files-folders/merge-pdf-files",
      "files-folders/extract-pages-from-pdf",
      "files-folders/make-scanned-pdf-searchable"
    ],
    "sources": [
      "https://support.apple.com/guide/preview/crop-or-rotate-a-pdf-prvw11537/mac",
      "https://tools.pdf24.org/en/creator",
      "https://tools.pdf24.org/en/rotate-pdf-pages",
      "https://qpdf.readthedocs.io/en/stable/cli.html#option-rotate"
    ],
    "searchPhrases": [
      "rotate pdf and save",
      "rotate one page in pdf"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "convert-heic-to-jpg",
    "niche": "photos-files",
    "title": "Convert HEIC photos to JPG in bulk",
    "description": "Convert a folder of iPhone HEIC photos to full-size JPGs on Mac or Windows without uploading them or replacing the originals.",
    "answer": "Convert the HEIC files in your folder to full-size JPG copies with ImageMagick. The commands below save the copies in a new folder and leave the HEIC originals in place.",
    "mac": [
      {
        "text": "In Terminal, install ImageMagick with [Homebrew](https://brew.sh/).",
        "code": "brew install imagemagick"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in the folder from Finder, then press Return."
      },
      {
        "text": "Run this once in a folder of HEIC photos to create `JPG copies`:",
        "code": "mkdir \"JPG copies\" && for f in ./*.[hH][eE][iI][cC](N); do\n  name=${f##*/}\n  magick \"${f}[0]\" -auto-orient -quality 92 \"jpg:JPG copies/${name%.*}.jpg\"\ndone"
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [ImageMagick](https://imagemagick.org/script/download.php#windows); close and reopen PowerShell after installation.",
        "code": "winget install --id ImageMagick.Q16-HDRI -e"
      },
      {
        "text": "Open the image folder in File Explorer, type `powershell` in its address bar and press Enter."
      },
      {
        "text": "Run this once in a folder of HEIC photos to create `JPG copies`:",
        "code": "New-Item -ItemType Directory \"JPG copies\" -ErrorAction Stop | Out-Null\nGet-ChildItem -File -Filter \"*.heic\" | ForEach-Object {\n  magick \"$($_.FullName)[0]\" -auto-orient -quality 92 \"jpg:JPG copies/$($_.BaseName).jpg\"\n}"
      }
    ],
    "common": [],
    "prompt": "Convert the HEIC photos in this folder to full-size JPGs in a new JPG copies folder, keeping their capture dates and leaving the originals alone.",
    "proof": {
      "text": "Two sample HEICs became real JPGs at the same sizes (720 × 540 and 640 × 480), with both capture dates intact.",
      "files": [
        {
          "name": "jpeg-copies.zip",
          "href": "/how-files/convert-heic-to-jpg/jpeg-copies.zip",
          "bytes": 31373,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "jpeg-copies.zip",
          "items": [
            {
              "name": "Lake walk.jpg",
              "bytes": 28587
            },
            {
              "name": "Shore walk.jpg",
              "bytes": 15140
            }
          ]
        },
        {
          "kind": "image",
          "src": "/how-files/convert-heic-to-jpg/inside-lake-walk.jpg",
          "width": 720,
          "height": 540,
          "alt": "Lake walk.jpg from jpeg-copies.zip",
          "inside": "Lake walk.jpg"
        },
        {
          "kind": "image",
          "src": "/how-files/convert-heic-to-jpg/inside-shore-walk.jpg",
          "width": 640,
          "height": 480,
          "alt": "Shore walk.jpg from jpeg-copies.zip",
          "inside": "Shore walk.jpg"
        }
      ]
    },
    "related": [
      "photos-files/convert-webp-to-jpg",
      "photos-files/resize-images-in-bulk",
      "photos-files/remove-exif-data"
    ],
    "sources": [
      "https://imagemagick.org/script/download.php",
      "https://imagemagick.org/script/command-line-options.php",
      "https://imagemagick.org/script/formats.php",
      "https://formulae.brew.sh/formula/imagemagick",
      "https://brew.sh/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.management/get-childitem",
      "https://www.gnu.org/software/bash/manual/html_node/Shell-Parameter-Expansion.html",
      "https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html",
      "https://stella.sh/how/photos-files/convert-heic-to-jpg.md",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=convert%20heic%20to%20jpg",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=batch%20convert%20heic%20to%20jpg"
    ],
    "searchPhrases": [
      "heic to jpg",
      "convert heic to jpg windows",
      "heic to jpg batch converter windows",
      "convert iphone photos to jpg",
      "heic to jpg bulk free",
      "convert heic to jpg",
      "batch convert heic to jpg"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "resize-images-in-bulk",
    "niche": "photos-files",
    "title": "Resize JPG images in bulk",
    "description": "Resize a folder of JPG photos on Mac or Windows. Set a maximum pixel size, keep the proportions, and save smaller copies.",
    "answer": "Fit each JPG inside a 1,600 × 1,600 pixel box. Wide photos stay wide, tall photos stay tall, and photos that already fit keep their dimensions.",
    "mac": [
      {
        "text": "In Terminal, install ImageMagick with [Homebrew](https://brew.sh/).",
        "code": "brew install imagemagick"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in the folder from Finder, then press Return."
      },
      {
        "text": "Create an empty folder named `Smaller` inside the image folder.",
        "code": "mkdir \"Smaller\""
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [ImageMagick](https://imagemagick.org/script/download.php#windows); close and reopen PowerShell after installation.",
        "code": "winget install --id ImageMagick.Q16-HDRI -e"
      },
      {
        "text": "Open the image folder in File Explorer, type `powershell` in its address bar and press Enter."
      },
      {
        "text": "Create an empty folder named `Smaller` inside the image folder.",
        "code": "New-Item -ItemType Directory \"Smaller\""
      }
    ],
    "common": [
      {
        "text": "Run this for `.jpg` files; for `.jpeg` files change the last pattern to `*.[jJ][pP][eE][gG]`. Change both `1600`s to set a different pixel limit.",
        "code": "magick mogrify -path \"Smaller\" -format jpg -auto-orient -resize \"1600x1600>\" -quality 86 \"*.[jJ][pP][gG]\""
      },
      {
        "text": "For an upload limit in KB, also check the resulting file size: pixel dimensions alone don’t guarantee it."
      }
    ],
    "prompt": "Fit every JPG in this folder inside 1,600 by 1,600 pixels without cropping or enlarging it, and save the copies in a separate folder.",
    "proof": {
      "text": "The 2,400 × 1,800 and 1,800 × 2,400 samples became 1,600 × 1,200 and 1,200 × 1,600; the 640 × 480 sample stayed that size.",
      "files": [
        {
          "name": "smaller-jpegs.zip",
          "href": "/how-files/resize-images-in-bulk/smaller-jpegs.zip",
          "bytes": 66659,
          "kind": "ZIP"
        }
      ],
      "previews": [
        {
          "kind": "list",
          "name": "smaller-jpegs.zip",
          "items": [
            {
              "name": "Already small.jpg",
              "bytes": 20365
            },
            {
              "name": "Tall.jpg",
              "bytes": 53090
            },
            {
              "name": "Wide.jpg",
              "bytes": 58776
            }
          ]
        },
        {
          "kind": "image",
          "src": "/how-files/resize-images-in-bulk/inside-already-small.jpg",
          "width": 640,
          "height": 480,
          "alt": "Already small.jpg from smaller-jpegs.zip",
          "inside": "Already small.jpg"
        },
        {
          "kind": "image",
          "src": "/how-files/resize-images-in-bulk/inside-tall.jpg",
          "width": 1200,
          "height": 1600,
          "alt": "Tall.jpg from smaller-jpegs.zip",
          "inside": "Tall.jpg"
        },
        {
          "kind": "image",
          "src": "/how-files/resize-images-in-bulk/inside-wide.jpg",
          "width": 1600,
          "height": 1200,
          "alt": "Wide.jpg from smaller-jpegs.zip",
          "inside": "Wide.jpg"
        }
      ]
    },
    "related": [
      "photos-files/convert-heic-to-jpg",
      "photos-files/convert-webp-to-jpg",
      "photos-files/change-image-dpi-to-300"
    ],
    "sources": [
      "https://imagemagick.org/script/download.php",
      "https://imagemagick.org/script/command-line-options.php",
      "https://imagemagick.org/script/formats.php",
      "https://formulae.brew.sh/formula/imagemagick",
      "https://brew.sh/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://imagemagick.org/script/mogrify.php",
      "https://stella.sh/how/photos-files/resize-images-in-bulk.md",
      "https://ads.google.com/home/tools/keyword-planner/",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=batch%20resize%20jpeg",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=resize%20images%20in%20bulk"
    ],
    "searchPhrases": [
      "resize images in bulk",
      "batch resize images",
      "batch resize images mac",
      "reduce image size for website",
      "resize photos to under 300kb",
      "batch resize jpeg"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "remove-exif-data",
    "niche": "photos-files",
    "title": "Remove EXIF data from a photo",
    "description": "Remove a JPG’s GPS location, camera details and capture date locally on Mac or Windows. Save a clean copy that still looks upright.",
    "answer": "Make an upright copy of your JPG, then strip its embedded tags before you share it. Doing it in that order keeps the photo from turning sideways when you remove its rotation tag.",
    "mac": [
      {
        "text": "In Terminal, install ImageMagick with [Homebrew](https://brew.sh/).",
        "code": "brew install imagemagick"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in the folder from Finder, then press Return."
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [ImageMagick](https://imagemagick.org/script/download.php#windows); close and reopen PowerShell after installation.",
        "code": "winget install --id ImageMagick.Q16-HDRI -e"
      },
      {
        "text": "Open the image folder in File Explorer, type `powershell` in its address bar and press Enter."
      }
    ],
    "common": [
      {
        "text": "Replace `photo.jpg` with your file name and run this. Share `photo-clean.jpg`, not the original.",
        "code": "magick \"photo.jpg\" -auto-orient -strip -quality 92 \"photo-clean.jpg\""
      },
      {
        "text": "This re-saves the JPEG and removes its embedded color profile too. It won’t remove anything visible in the picture."
      }
    ],
    "prompt": "Make clean JPG copies of these photos with their embedded GPS, capture dates and camera tags removed, keep them upright, and leave the originals as they are.",
    "proof": {
      "text": "ExifTool found no EXIF, IPTC or XMP tags in the output JPG; the source’s GPS, capture date and rotation tag were gone, and the copy stayed upright.",
      "files": [
        {
          "name": "photo-clean.jpg",
          "href": "/how-files/remove-exif-data/photo-clean.jpg",
          "bytes": 33045,
          "kind": "JPG"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/remove-exif-data/photo-clean.jpg",
          "width": 800,
          "height": 600,
          "alt": "photo-clean.jpg, the output file"
        }
      ]
    },
    "related": [
      "photos-files/convert-heic-to-jpg",
      "photos-files/resize-images-in-bulk",
      "photos-files/change-image-dpi-to-300"
    ],
    "sources": [
      "https://imagemagick.org/script/download.php",
      "https://imagemagick.org/script/command-line-options.php",
      "https://imagemagick.org/script/formats.php",
      "https://formulae.brew.sh/formula/imagemagick",
      "https://brew.sh/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://exiftool.org/",
      "https://ads.google.com/home/tools/keyword-planner/",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=remove%20exif%20data",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=remove%20exif%20data%20from%20jpg",
      "https://stella.sh/ai/free-metadata-fixer-alternative.md"
    ],
    "searchPhrases": [
      "remove exif data",
      "remove exif data from jpg"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "change-image-dpi-to-300",
    "niche": "photos-files",
    "title": "Change a JPG to 300 DPI without resizing",
    "description": "Set a JPG’s print resolution to 300 DPI on Mac or Windows without resampling or recompressing it. Check what size it will print.",
    "answer": "Set the JPG’s print-resolution tag to 300 pixels per inch without adding pixels. At 300 DPI, a 1,200 × 900 pixel photo prints 4 × 3 inches at its native size.",
    "mac": [
      {
        "text": "In Terminal, install ExifTool with [Homebrew](https://brew.sh/).",
        "code": "brew install exiftool"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in the folder from Finder, then press Return."
      },
      {
        "text": "Replace `photo.jpg` with your file name and run this:",
        "code": "exiftool -o \"photo-300dpi.jpg\" -IFD0:XResolution=300 -IFD0:YResolution=300 -IFD0:ResolutionUnit=inches -JFIF:XResolution=300 -JFIF:YResolution=300 -JFIF:ResolutionUnit=inches \"photo.jpg\""
      }
    ],
    "windows": [
      {
        "text": "Download the Windows ZIP from [ExifTool](https://exiftool.org/), extract it, and rename `exiftool(-k).exe` to `exiftool.exe`. Put your JPG in the folder next to that file and its `exiftool_files` folder."
      },
      {
        "text": "Open the image folder in File Explorer, type `powershell` in its address bar and press Enter."
      },
      {
        "text": "Replace `photo.jpg` with your file name and run this:",
        "code": ".\\exiftool.exe -o \"photo-300dpi.jpg\" -IFD0:XResolution=300 -IFD0:YResolution=300 -IFD0:ResolutionUnit=inches -JFIF:XResolution=300 -JFIF:YResolution=300 -JFIF:ResolutionUnit=inches \"photo.jpg\""
      }
    ],
    "common": [
      {
        "text": "Use `photo-300dpi.jpg` for printing. Divide each pixel dimension by 300 to check its print size in inches."
      }
    ],
    "prompt": "Make a 300 DPI copy of this JPG without resizing or re-encoding it, and tell me the print dimensions at 300 pixels per inch.",
    "proof": {
      "text": "The sample changed from 72 to 300 DPI in both JPG resolution fields; it remained 1,200 × 900 pixels and its encoded image bytes were identical.",
      "files": [
        {
          "name": "photo-300dpi.jpg",
          "href": "/how-files/change-image-dpi-to-300/photo-300dpi.jpg",
          "bytes": 67451,
          "kind": "JPG"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/change-image-dpi-to-300/photo-300dpi.jpg",
          "width": 1200,
          "height": 900,
          "alt": "photo-300dpi.jpg, the output file"
        }
      ]
    },
    "related": [
      "photos-files/resize-images-in-bulk",
      "photos-files/remove-exif-data",
      "etsy-cricut/printable-wall-art-sizes"
    ],
    "sources": [
      "https://exiftool.org/",
      "https://exiftool.org/install.html",
      "https://exiftool.org/exiftool_pod.html",
      "https://exiftool.org/TagNames/EXIF.html",
      "https://exiftool.org/TagNames/JFIF.html",
      "https://formulae.brew.sh/formula/exiftool",
      "https://brew.sh/",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=change%20image%20dpi%20to%20300",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=change%20dpi%20without%20changing%20pixels",
      "https://stella.sh/how/etsy-cricut/printable-wall-art-sizes.md"
    ],
    "searchPhrases": [
      "change image dpi to 300",
      "change dpi without changing pixels"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "convert-svg-to-png",
    "niche": "photos-files",
    "title": "Convert an SVG to a transparent PNG",
    "description": "Export an SVG logo or icon as a PNG with a transparent background at the width you need, using Inkscape on Mac or Windows.",
    "answer": "Export the SVG as a PNG at the width you need, with the export background set to transparent. If the white background is a shape in the SVG, hide or remove that shape before exporting.",
    "mac": [
      {
        "text": "Download [Inkscape](https://inkscape.org/release/) for Apple silicon or Intel. Open the DMG and drag Inkscape into Applications."
      }
    ],
    "windows": [
      {
        "text": "Download and run the [Inkscape](https://inkscape.org/release/) Windows installer for your PC."
      }
    ],
    "common": [
      {
        "text": "Open the SVG in Inkscape. Choose File → Export, then choose Single File and Page to export the whole page."
      },
      {
        "text": "In Image Size, set Width to `1200` px or your required width. At Background Color, set the alpha (A) to zero."
      },
      {
        "text": "Select PNG in the format list, choose a new name such as `logo.png`, then click Export."
      }
    ],
    "prompt": "Export this SVG as a 1,200-pixel-wide PNG with a transparent background and leave the SVG unchanged.",
    "proof": {
      "text": "Inkscape exported the 600 × 360 sample SVG as a 1,200 × 720 PNG, with fully transparent corners and an opaque logo.",
      "files": [
        {
          "name": "logo.png",
          "href": "/how-files/convert-svg-to-png/logo.png",
          "bytes": 39514,
          "kind": "PNG"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/convert-svg-to-png/logo.png",
          "width": 1200,
          "height": 720,
          "alt": "logo.png, the output file"
        }
      ]
    },
    "related": [
      "etsy-cricut/convert-png-to-svg-for-cricut",
      "photos-files/convert-webp-to-jpg",
      "photos-files/resize-images-in-bulk"
    ],
    "sources": [
      "https://inkscape.org/release/",
      "https://inkscape.org/release/1.4.4/mac-os-x/",
      "https://inkscape.org/release/1.4.4/windows/",
      "https://wiki.inkscape.org/wiki/Release_notes/1.2#Export",
      "https://inkscape.org/doc/inkscape-man.html",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=svg%20to%20png",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=convert%20svg%20to%20png%20transparent",
      "https://stella.sh/how/etsy-cricut/convert-png-to-svg-for-cricut.md"
    ],
    "searchPhrases": [
      "svg to png",
      "convert svg to png transparent"
    ],
    "lastChecked": "2026-12-05"
  },
  {
    "slug": "convert-animated-webp-to-gif",
    "niche": "photos-files",
    "title": "Convert an animated WebP to GIF",
    "description": "Make a looping GIF from an animated WebP without uploading it. Convert all the frames and keep their timing on Mac or Windows.",
    "answer": "Convert the whole WebP animation to GIF, not just its first image. ImageMagick rebuilds each frame so the movement stays intact and can make the GIF loop continuously.",
    "mac": [
      {
        "text": "In Terminal, install ImageMagick with [Homebrew](https://brew.sh/).",
        "code": "brew install imagemagick"
      },
      {
        "text": "In Terminal, type `cd` and a space, drag in the folder from Finder, then press Return."
      }
    ],
    "windows": [
      {
        "text": "In PowerShell, install [ImageMagick](https://imagemagick.org/script/download.php#windows); close and reopen PowerShell after installation.",
        "code": "winget install --id ImageMagick.Q16-HDRI -e"
      },
      {
        "text": "Open the image folder in File Explorer, type `powershell` in its address bar and press Enter."
      }
    ],
    "common": [
      {
        "text": "Replace `clip.webp` with your file name and run this to create `clip.gif` in the same folder:",
        "code": "magick \"clip.webp\" -coalesce -loop 0 \"clip.gif\""
      },
      {
        "text": "Open the GIF in a browser to check playback. GIFs can be larger and have fewer colors than WebP."
      }
    ],
    "prompt": "Convert this animated WebP to a looping GIF that keeps every frame and its timing, and leave the original WebP untouched.",
    "proof": {
      "text": "A three-frame WebP became a looping 240 × 144 GIF with the same frame delays: 0.18, 0.36 and 0.54 seconds.",
      "files": [
        {
          "name": "clip.gif",
          "href": "/how-files/convert-animated-webp-to-gif/clip.gif",
          "bytes": 7122,
          "kind": "GIF"
        }
      ],
      "previews": [
        {
          "kind": "image",
          "src": "/how-files/convert-animated-webp-to-gif/clip.gif",
          "width": 240,
          "height": 144,
          "alt": "clip.gif, the output file"
        }
      ]
    },
    "related": [
      "photos-files/convert-webp-to-jpg",
      "video/make-gif-from-video",
      "photos-files/convert-svg-to-png"
    ],
    "sources": [
      "https://imagemagick.org/script/download.php",
      "https://imagemagick.org/script/command-line-options.php",
      "https://imagemagick.org/script/formats.php",
      "https://formulae.brew.sh/formula/imagemagick",
      "https://brew.sh/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://imagemagick.org/script/command-line-options.php#coalesce",
      "https://imagemagick.org/script/command-line-options.php#loop",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=convert%20animated%20webp%20to%20gif",
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=webp%20to%20gif",
      "https://stella.sh/how/photos-files/convert-webp-to-jpg.md",
      "https://stella.sh/how/video/make-gif-from-video.md"
    ],
    "searchPhrases": [
      "convert animated webp to gif",
      "webp to gif"
    ],
    "lastChecked": "2026-12-05"
  }
];
