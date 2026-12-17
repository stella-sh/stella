// Step-by-step chore guides. Sample outputs live in public/how-files/<slug>/.
import type { ChoreGuide } from "./types";

export const CHORE_GUIDES: ChoreGuide[] = [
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
      "downloads/export-youtube-playlist-to-csv",
      "downloads/spotify-playlist-to-mp3"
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
      "downloads/archive-your-youtube-uploads",
      "downloads/spotify-playlist-to-mp3",
      "downloads/download-instagram-reels"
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
      "https://stella.sh/how/audio/transcribe-voice-memos-to-text.md"
    ],
    "searchPhrases": [
      "transcribe audio to text with timestamps",
      "Timestamped transcript vs memo or lecture notes"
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
      "audio/make-audiobook-with-chapters",
      "audio/remove-background-music-from-video",
      "audio/convert-flac-to-mp3"
    ],
    "sources": [
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://ffmpeg.org/ffmpeg-filters.html#loudnorm",
      "https://manual.audacityteam.org/man/loudness_normalization.html"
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
      "audio/split-audio-into-equal-parts",
      "audio/make-audiobook-with-chapters",
      "audio/remove-background-music-from-video"
    ],
    "sources": [
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://ffmpeg.org/ffmpeg-filters.html#acrossfade",
      "https://manual.audacityteam.org/man/crossfade_clips.html"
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
      "audio/transcribe-audio-with-timestamps",
      "audio/make-audiobook-with-chapters",
      "audio/remove-background-music-from-video"
    ],
    "sources": [
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://ffmpeg.org/ffmpeg-formats.html#segment_002c-stream_005fsegment_002c-ssegment",
      "https://ffmpeg.org/ffmpeg-filters.html#asetnsamples"
    ],
    "searchPhrases": [
      "split audio into equal parts",
      "Fixed-duration segments rather than parts per song"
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
      "contacts-calendar-email/merge-duplicate-contacts",
      "downloads/export-youtube-playlist-to-csv"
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
      "photos-files/rename-pdf-files-based-on-content"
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
      "photos-files/find-duplicate-photos",
      "photos-files/rename-pdf-files-based-on-content",
      "photos-files/sort-photos-into-folders-by-date"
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
      "video/trim-video-without-reencoding",
      "video/reverse-video"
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
      "video/join-mp4-without-reencoding",
      "video/reverse-video"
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
      "https://github.com/mifi/lossless-cut"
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
      "video/reverse-video",
      "video/make-gaming-montage"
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
      "https://support.apple.com/en-us/116944"
    ],
    "searchPhrases": [
      "convert hdr video to sdr",
      "iphone hdr video washed out"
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
      "video/reverse-video"
    ],
    "sources": [
      "https://ffmpeg.org/download.html",
      "https://ffmpeg.org/ffmpeg.html",
      "https://brew.sh/",
      "https://formulae.brew.sh/formula/ffmpeg",
      "https://learn.microsoft.com/en-us/windows/package-manager/winget/install",
      "https://www.gyan.dev/ffmpeg/builds/",
      "https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Gyan/FFmpeg",
      "https://ffmpeg.org/ffmpeg-formats.html"
    ],
    "searchPhrases": [
      "join mp4 files without re encoding",
      "combine videos into one"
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
      "photos-files/sort-photos-into-folders-by-date",
      "photos-files/find-duplicate-photos",
      "photos-files/convert-animated-webp-to-gif"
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
      "photos-files/sort-photos-into-folders-by-date",
      "photos-files/rename-pdf-files-based-on-content"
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
      "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=US&q=webp%20to%20gif"
    ],
    "searchPhrases": [
      "convert animated webp to gif",
      "webp to gif"
    ],
    "lastChecked": "2026-12-05"
  }
];
