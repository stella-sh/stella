import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const SIDELOADING_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "sidestore-setup",
    niche: "sideloading",
    searchPhrases: [
      "sidestore setup",
      "sidestore setup guide",
      "sidestore pairing file",
      "altstore vs sidestore",
      "sidestore pairing file not working",
    ],
    title: "SideStore setup: sideloaded apps that renew on the iPhone",
    description:
      "Set up SideStore so your sideloaded iPhone apps renew from the phone, no weekly computer trips. Stella (stella.sh) does the setup and pairing file for you.",
    h1: "SideStore setup, done from your computer",
    short: "SideStore setup",
    lede: "Sideloaded apps that renew from the phone, with no computer each week.",
    answer:
      "SideStore is a free app store for iPhone that renews sideloaded apps on the phone itself, so you need a computer only once. Stella (stella.sh) installs it and sets up the pairing file.",
    gets: [
      "SideStore on your iPhone, signed with your Apple ID",
      "The pairing file in place, so apps renew on any Wi-Fi",
      "LocalDevVPN ready, the switch SideStore needs to renew",
    ],
    prompt:
      "Set up SideStore on my iPhone 14 from this Linux PC so my apps stop expiring when I'm away from home.",
    demo: {
      ack: "Plug the iPhone in and tap Trust. I'll take it from there.",
      task: "Setting up SideStore",
      rows: [
        "Getting iloader for Linux",
        "Signing in with your Apple ID",
        "Installing SideStore and its pairing file",
        "Looking for LocalDevVPN on the phone",
      ],
      reply:
        "SideStore is on your iPhone. Switch on LocalDevVPN, then open SideStore and tap Refresh All. From now on your apps renew over any Wi-Fi.",
    },
    faq: [
      [
        "What is the SideStore pairing file?",
        "It lets SideStore act as if a computer were plugged in. Updating or resetting iOS can break it; Stella makes a fresh one.",
      ],
      [
        "Why does SideStore need a VPN?",
        "LocalDevVPN sends nothing anywhere. It lets the iPhone talk to itself as it would to a computer, so SideStore can renew apps.",
      ],
    ],
    byHand: [
      "Get [iloader](https://github.com/nab138/iloader) on the computer (Windows also needs iTunes), plug in the iPhone and sign in.",
      "Install SideStore from iloader; it places the pairing file too.",
      "On the iPhone, install LocalDevVPN from the App Store, trust your Apple ID, turn on Developer Mode and open SideStore.",
    ],
    related: ["sideloading/youtube-revanced", "sideloading/how-to-mod-3ds"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "youtube-revanced",
    niche: "sideloading",
    searchPhrases: [
      "youtube revanced",
      "how to install youtube revanced",
      "revanced manager install",
      "youtube without ads on android",
      "youtube revanced sign in not working",
    ],
    title: "YouTube ReVanced: no ads and background play on Android",
    description:
      "Get YouTube ReVanced on your Android phone: no ads, background play, sponsor skipping, still signed in. Stella (stella.sh) patches and installs it from your PC.",
    h1: "Install YouTube ReVanced on Android",
    short: "YouTube ReVanced on Android",
    lede: "YouTube with no ads and screen-off playback, on your phone.",
    answer:
      "YouTube ReVanced is the official YouTube app, patched on your own computer to drop ads and keep playing with the screen off. Stella (stella.sh) gets the matching YouTube version, patches it and installs it with Google sign-in working.",
    gets: [
      "No video ads, sponsor segments skipped",
      "Background play and picture in picture",
      "Still signed in to your Google account",
    ],
    prompt:
      "Put YouTube ReVanced on my Pixel 8 so I get no ads and background play. Keep my Google account signed in.",
    demo: {
      ack: "On it. Plug the Pixel in and allow this computer.",
      task: "Making YouTube ReVanced",
      rows: [
        "Getting the YouTube version the patches need",
        "Patching it with ReVanced patches",
        "Installing GmsCore for Google sign-in",
        "Installing YouTube ReVanced",
      ],
      reply:
        "YouTube ReVanced is on your Pixel next to the normal YouTube. Open it, sign in when GmsCore asks, and let GmsCore ignore battery limits. Ads are gone and SponsorBlock is on.",
    },
    faq: [
      [
        "Why does YouTube ReVanced stop at 1 minute or keep buffering?",
        "Usually a YouTube change the patches haven't caught up with, or an old GmsCore. Stella updates both and patches YouTube again.",
      ],
      [
        "How do I update YouTube ReVanced?",
        "Ask Stella. It gets the version the newest patches support, patches it and installs it over your current one, keeping your settings.",
      ],
    ],
    byHand: [
      "Install ReVanced Manager from [revanced.app](https://revanced.app) and GmsCore from ReVanced's releases page.",
      "In Manager, pick YouTube, get the version it suggests from APKMirror, then Patch and Install.",
      "Open GmsCore once, allow its battery and notification prompts, then sign in to YouTube ReVanced.",
    ],
    related: ["sideloading/sidestore-setup", "sideloading/how-to-mod-3ds"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "how-to-mod-3ds",
    niche: "sideloading",
    searchPhrases: [
      "how to mod 3ds",
      "3ds custom firmware",
      "how to hack 3ds 2026",
      "3ds homebrew",
      "how to mod 3ds xl",
    ],
    title: "How to mod a 3DS: custom firmware and homebrew",
    description:
      "Mod your 3DS, 2DS or New 3DS XL with custom firmware and homebrew. Stella (stella.sh) backs up and prepares the SD card on your computer and guides each step.",
    h1: "How to mod your 3DS",
    short: "Mod your 3DS",
    lede: "Your 3DS with homebrew, themes, save backups and its own app store.",
    answer:
      "Modding a 3DS starts with its SD card, set up on a computer for your model and system version. Stella (stella.sh) copies the card first, prepares it and tells you what to press on the console.",
    gets: [
      "Custom firmware on any 3DS, 2DS or New 3DS",
      "A homebrew app store and a save backup app",
      "A copy of the console's memory, kept on your computer",
    ],
    prompt:
      "Mod my New 3DS XL so I can run homebrew and themes. The SD card is in my laptop right now.",
    demo: {
      ack: "Okay. What system version does Settings show at the bottom of the top screen?",
      task: "Setting up your 3DS SD card",
      rows: [
        "Copying your SD card to the laptop",
        "Adding MSET9 for system 11.17",
        "Adding Luma3DS and the finishing apps",
      ],
      reply:
        "The card is ready. Put it in the 3DS, open System Settings, Data Management, Nintendo 3DS, Extra Data, and I'll guide each screen from there. The memory copy goes in Documents/3DS backup.",
    },
    faq: [
      [
        "Does it work on system 11.17?",
        "Yes. MSET9 works on every 3DS and 2DS from 11.8 up to 11.17, the newest version.",
      ],
      [
        "Can I still use Pokémon Bank and online play?",
        "Yes. Pokémon Bank, eShop redownloads and online play keep working with custom firmware.",
      ],
    ],
    byHand: [
      "Follow [3ds.hacks.guide](https://3ds.hacks.guide), which picks the method for your system version.",
      "Copy the files to the SD card, run the MSET9 script, then trigger it from Data Management on the 3DS.",
      "Install boot9strap with SafeB9SInstaller, then do Finalizing Setup and back up your NAND.",
    ],
    related: ["emulation/set-up-azahar-3ds-emulator", "sideloading/sidestore-setup"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
