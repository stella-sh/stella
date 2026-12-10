import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const VIDEO_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "reverse-video",
    niche: "video",
    searchPhrases: [
      "reverse video",
      "how to reverse a video",
      "play video backwards",
      "reverse video iphone",
      "reverse video on mac",
    ],
    title: "Reverse a video so it plays backwards (stays upright)",
    description:
      "Want a video to play backwards, like jumping out of a pool? Ask Stella (stella.sh) to make a reversed copy, picture and sound, that stays upright.",
    h1: "Reverse a video so it plays backwards",
    short: "Reverse a video",
    lede: "Your clip playing backwards, still the right way up.",
    answer:
      "To reverse a video, play the picture and sound from the end back to the start and save that as a copy. Stella (stella.sh) makes the reversed video for you, upright even from a phone.",
    gets: ["A reversed video, picture and sound", "Still upright, the same shape", "Original kept as it was"],
    prompt:
      "Make a reversed version of the video of the kids jumping into the pool, so it looks like they're flying out of the water.",
    demo: {
      ack: "Fun. Reversing it now.",
      task: "Reversing the pool jump",
      rows: ["Playing it from end to start", "Keeping it upright", "Saving the reversed copy"],
      reply:
        "Done. The reversed copy starts on the splash and ends with the kids back on the edge. The sound runs backwards too; say if you'd rather mute it.",
      files: ["Pool jump (reversed).mp4"],
    },
    faq: [
      ["How do I make a reversed video on iPhone?", "The Photos app can't. CapCut and several free editors have a Reverse button, or ask Stella on your computer."],
      ["Why does my reversed video play sideways?", "Phones save a flag saying how to turn the video, and some reversers drop it. Stella's copy stays upright."],
    ],
    byHand: [
      "Mac: in iMovie, select the clip, click the speedometer and tick Reverse, then File, Share, File.",
      "Windows: Clipchamp can't reverse, but the free Shotcut can, with Reverse in its Properties panel.",
      "For a long video, cut out the moment first and reverse just that.",
    ],
    related: ["video/make-gaming-montage", "video/auto-reframe-video", "video/sync-video-to-music-beat"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "sync-video-to-music-beat",
    niche: "video",
    searchPhrases: [
      "sync video to music beat",
      "sync video to music",
      "cut video to beat",
      "beat sync video",
      "how to edit clips to the beat of a song",
    ],
    title: "Sync video clips to the beat of a song",
    description:
      "Want cuts that land on the beat? Ask Stella (stella.sh) to sync your clips to any song so every cut hits, with the biggest moment on the drop.",
    h1: "Sync your video to the beat of the music",
    short: "Sync clips to the beat",
    lede: "Every cut lands on the beat, and the best shot lands on the drop.",
    answer:
      "To sync video to music, mark where the beats fall and change shot exactly there. Stella (stella.sh) finds the beats in your song, fits your clips between them and saves your best moment for the drop.",
    gets: [
      "Cuts exactly on the beat",
      "Slow shots for the verse, fast ones for the chorus",
      "Your best moment on the drop",
    ],
    prompt:
      "Cut my skate clips to the song in this folder. Change clip on every second beat, go faster at the chorus, and put the kickflip right on the drop.",
    demo: {
      ack: "Got it. Listening for the beats.",
      task: "Cutting your skate clips to the song",
      rows: ["Marking every beat and the drop", "Matching clips to the music's energy", "Putting the kickflip on the drop"],
      reply:
        "Your skate edit is 48 seconds with 37 cuts on the beat. The kickflip lands on the drop at 0:31, in slow motion until the board touches down.",
      files: ["Skate edit.mp4"],
    },
    faq: [
      ["Should I cut on every beat?", "Every second or fourth beat feels natural. Save every-beat cutting for the chorus."],
      ["Can my clips keep their own sound?", "Yes. Board noise, cheers or a laugh can come through where the music dips."],
    ],
    byHand: [
      "In CapCut on a computer, select the song, turn on beat markers and drag each clip's edge to a marker.",
      "In DaVinci Resolve, play the song and tap M on each beat to leave a marker.",
      "Look for the tallest spikes in the sound wave: those are usually the drums.",
    ],
    related: ["video/make-gaming-montage", "video/reverse-video", "video/auto-reframe-video"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "make-gaming-montage",
    niche: "video",
    searchPhrases: [
      "how to make a gaming montage",
      "gaming montage maker",
      "valorant montage maker",
      "fortnite montage maker",
      "highlight reel maker for games",
    ],
    title: "Make a gaming montage from your recordings",
    description:
      "Hours of recordings, a handful of great plays. Ask Stella (stella.sh) to find your best moments and make a gaming montage cut to your song.",
    h1: "How to make a gaming montage from your recordings",
    short: "Gaming highlight montage",
    lede: "Your best plays pulled out of hours of footage and set to music.",
    answer:
      "To make a gaming montage, pull the best plays from your recordings, trim the run-up and cut them to a song. Stella (stella.sh) goes through the files, finds the big moments and builds it.",
    gets: [
      "Clutches and kills found for you",
      "Slow motion on the best shot",
      "Cuts that hit with your song",
      "A list of where each play came from",
    ],
    prompt:
      "Go through my Valorant recordings from this month and make a 90 second montage of my best kills, cut to the song in my Downloads. Save the ace for last.",
    demo: {
      ack: "Nice. Hunting for the good rounds.",
      task: "Making your Valorant montage",
      rows: ["Checking 22 recordings", "Spotting kills, clutches and the ace", "Cutting to your song", "Slowing down the final shot"],
      reply:
        "Your montage is in Videos: 1:30, 17 plays, with the Ascent ace last in slow motion. I also kept the 17 plays as separate clips for posting.",
      files: ["Valorant montage.mp4"],
    },
    faq: [
      ["How long should a gaming montage be?", "One to two minutes, about one song. Put a great play first and the best one last."],
      ["Where does Windows save game clips?", "Xbox Game Bar saves to Videos, Captures. The NVIDIA app and Medal use the folder chosen in their settings."],
    ],
    byHand: [
      "Scrub through each recording and cut out every play with two seconds before it.",
      "Line the kills up with the drums of your song in CapCut or DaVinci Resolve.",
      "Slow the best shot to half speed for a second before the hit.",
    ],
    related: ["video/sync-video-to-music-beat", "video/reverse-video", "video/auto-reframe-video"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "auto-reframe-video",
    niche: "video",
    searchPhrases: [
      "auto reframe video",
      "auto reframe video free",
      "auto crop video ai",
      "smart reframe davinci resolve free",
      "reframe video to follow the speaker",
    ],
    title: "Auto reframe a video so it follows whoever's talking",
    description:
      "Two people on screen, one tall frame? Ask Stella (stella.sh) to auto reframe your video so the shot follows whoever is talking, shot by shot.",
    h1: "Auto reframe a video to follow the face",
    short: "Auto reframe to follow faces",
    lede: "A wide interview turned tall, with the shot always on the right person.",
    answer:
      "Auto reframe moves the frame through the video so the face that matters stays in it. Stella (stella.sh) tracks every face, works out who's speaking and glides or cuts between them.",
    gets: [
      "The frame follows the speaker",
      "Split screen when two people talk at once",
      "Tall, square and wide copies from one file",
    ],
    prompt:
      "Reframe my two person interview for Shorts. Follow whoever is talking, stack us on top of each other when we talk over each other, and make a square copy for LinkedIn too.",
    demo: {
      ack: "Sure. Finding both faces first.",
      task: "Reframing your interview",
      rows: ["Tracking both faces", "Working out who speaks when", "Moving the frame smoothly", "Saving tall and square copies"],
      reply:
        "Your interview follows the speaker in 58 switches and goes to a stacked split when you laugh together at 3:14. The tall and square versions are ready.",
      files: ["Interview tall.mp4", "Interview square.mp4"],
    },
    faq: [
      ["Is Smart Reframe in the free DaVinci Resolve?", "No, it's in the paid Studio version. In the free one you move the frame with keyframes."],
      ["Does it work for sport or pets?", "Yes. Say what to follow, such as the ball, the dog or the player in red."],
    ],
    byHand: [
      "In Premiere Pro, right-click the sequence and choose Auto Reframe Sequence.",
      "In CapCut on a computer, select the clip and look under Video, Basic, for Auto reframe.",
      "Check any moment where people cross over; that's where tracking swaps faces.",
    ],
    related: ["video/reverse-video", "video/make-gaming-montage", "video/sync-video-to-music-beat"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
