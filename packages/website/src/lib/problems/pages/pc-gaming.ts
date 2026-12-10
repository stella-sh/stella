import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const PC_GAMING_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "update-graphics-drivers",
    niche: "pc-gaming",
    searchPhrases: [
      "how to update graphics drivers",
      "how to update graphics drivers windows 11",
      "how to update nvidia drivers",
      "how to update amd drivers",
      "update graphics card driver",
    ],
    title: "How to update graphics drivers on Windows (NVIDIA or AMD)",
    description:
      "Update your NVIDIA or AMD graphics driver without hunting for downloads. Ask Stella (stella.sh) and it installs the newest one for your exact card.",
    h1: "How to update graphics drivers on Windows",
    short: "Update graphics drivers",
    lede: "The newest driver for your exact graphics card, installed.",
    answer:
      "Find your graphics card's exact model, then install the newest driver from NVIDIA, AMD or Intel rather than the older one Windows Update offers. Stella (stella.sh) checks your card and installs the right driver.",
    gets: [
      "Your card's model and how old its driver is",
      "The latest driver straight from NVIDIA, AMD or Intel",
      "Your display and game settings left as they were",
    ],
    prompt:
      "Update my graphics card drivers to the newest version. New games keep warning me my driver is out of date.",
    demo: {
      ack: "Sure. Checking which graphics card you have.",
      task: "Updating your graphics driver",
      rows: ["Found an NVIDIA GeForce RTX 4070", "Installed driver is over a year old", "Installing the latest Game Ready driver"],
      reply:
        "Done. Your RTX 4070 is on the newest Game Ready driver, straight from NVIDIA. Your screen layout and colour settings stayed the same.",
    },
    faq: [
      ["Should I use the NVIDIA App or GeForce Experience?", "The NVIDIA App. It replaced GeForce Experience in 2024 and tells you when a new driver is out."],
      ["How do I update AMD drivers?", "Open AMD Software: Adrenalin Edition and install the update it offers on its home screen, or download it from amd.com/support."],
    ],
    byHand: [
      "NVIDIA: install the [NVIDIA App](https://www.nvidia.com/en-us/software/nvidia-app/) and click Download on its Drivers tab.",
      "AMD: get [AMD Software: Adrenalin Edition](https://www.amd.com/en/support/download/drivers.html) and update from its home screen.",
    ],
    related: ["pc-gaming/black-screen-when-launching-games", "pc-gaming/hdr-washed-out-windows-11", "pc-gaming/d3dx9-43-dll-not-found"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "black-screen-when-launching-games",
    niche: "pc-gaming",
    searchPhrases: [
      "black screen when launching games",
      "black screen when launching games steam",
      "black screen when launching games pc",
      "game black screen but sound",
      "black screen when opening games",
    ],
    title: "Black screen when launching games on PC? Get the picture back",
    description:
      "Game opens to a black screen, sometimes with sound? Stella (stella.sh) resets its display settings to ones your screen can show and gets it to the menu.",
    h1: "Black screen when launching games on PC",
    short: "Black screen when launching games",
    lede: "A game that opens to its menu instead of a black screen.",
    answer:
      "A black screen on launch is usually the game starting at a resolution or refresh rate your screen can't show, or a second display confusing it. Stella (stella.sh) resets the game's display settings so it opens normally.",
    gets: [
      "Display settings reset to ones your screen can show",
      "Windowed mode if fullscreen keeps going black",
      "Missing or damaged game files repaired",
    ],
    prompt:
      "When I launch Baldur's Gate 3 from Steam I just get a black screen with sound. Fix it so I can play.",
    demo: {
      ack: "On it. Checking the game's saved display settings.",
      task: "Fixing Baldur's Gate 3's black screen",
      rows: ["Game was set to 165 Hz", "Your TV only shows 60 Hz", "Resetting display settings to fit"],
      reply:
        "The game was still set up for your old monitor. It's now 1920x1080 at 60 Hz in borderless window, with a copy of the old settings kept. Launch it from Steam and you'll land on the main menu.",
    },
    faq: [
      ["Why do I get a black screen but hear sound?", "The game is running but sending a picture your screen can't show. Press Alt+Enter for windowed mode and change the resolution there."],
    ],
    byHand: [
      "Press Alt+Enter once the game starts to force windowed mode.",
      "In Steam: Properties > General > Launch options, add -windowed.",
      "Rename the game's settings file in Documents or AppData so it starts with defaults.",
    ],
    related: ["pc-gaming/update-graphics-drivers", "pc-gaming/hdr-washed-out-windows-11", "pc-gaming/d3dx9-43-dll-not-found"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "hdr-washed-out-windows-11",
    niche: "pc-gaming",
    searchPhrases: [
      "hdr washed out windows 11",
      "hdr washed out colors",
      "hdr looks washed out on pc",
      "windows hdr looks grey",
      "how to fix hdr on pc",
    ],
    title: "HDR looks washed out on Windows 11? Fix the colours",
    description:
      "Turning on HDR made everything grey and faded? Stella (stella.sh) corrects the Windows and graphics card settings so the desktop looks normal and games look rich.",
    h1: "HDR washed out on Windows 11",
    short: "HDR looks washed out",
    lede: "Rich colours and deep blacks instead of a grey, faded picture.",
    answer:
      "Washed-out HDR usually means Windows shows everyday apps in HDR with the brightness off, the colour range is wrong, or the screen was never tuned. Stella (stella.sh) corrects the settings and sets HDR up just for games.",
    gets: [
      "Desktop colours that look normal again",
      "Full colour range set on the graphics card",
      "A shortcut to switch HDR on when a game needs it",
    ],
    prompt:
      "When I turn on HDR in Windows 11 everything looks grey and washed out on my LG OLED. Make games look good again.",
    demo: {
      ack: "On it. Checking your HDR and colour settings.",
      task: "Fixing washed-out HDR",
      rows: ["Colour range set to limited", "Everyday app brightness set too high", "Installing Windows HDR Calibration"],
      reply:
        "Colour range is now full in the NVIDIA Control Panel and brightness for everyday apps is lowered. HDR stays off on the desktop; press **Win+Alt+B** before a game. Open **Windows HDR Calibration** once to finish tuning your screen.",
    },
    faq: [
      ["Should I leave HDR on all the time in Windows 11?", "Most people turn it on only for HDR games and films. Everyday apps tend to look flatter with it on."],
    ],
    byHand: [
      "Settings > System > Display > HDR: lower the SDR content brightness slider.",
      "Install Windows HDR Calibration from the Microsoft Store and run it.",
      "NVIDIA Control Panel > Change resolution: set Output dynamic range to Full.",
    ],
    related: ["pc-gaming/update-graphics-drivers", "pc-gaming/black-screen-when-launching-games", "pc-gaming/d3dx9-43-dll-not-found"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "d3dx9-43-dll-not-found",
    niche: "pc-gaming",
    searchPhrases: [
      "d3dx9_43.dll not found",
      "d3dx9_43.dll missing",
      "game won't start missing dll",
      "xinput1_3.dll missing",
      "the program can't start because a dll is missing",
    ],
    title: "d3dx9_43.dll not found? Fix missing DLL errors in games",
    description:
      "Game won't start because d3dx9_43.dll or another DLL is missing? Stella (stella.sh) reads the error and installs the right package from Microsoft.",
    h1: "d3dx9_43.dll not found when starting a game",
    short: "d3dx9_43.dll and missing DLL errors",
    lede: "A game that starts instead of complaining about a missing file.",
    answer:
      "Older games need parts of DirectX that Windows doesn't include. Microsoft's DirectX package for older games puts them back, and Visual C++ covers other DLL errors. Stella (stella.sh) reads the error and installs the right one.",
    gets: [
      "The exact missing piece installed from Microsoft",
      "Every older DirectX file games ask for, not just one",
      "No files from random DLL download sites",
    ],
    prompt:
      "Fallout 3 won't start, it says d3dx9_43.dll was not found. Fix it so the game opens.",
    demo: {
      ack: "On it. That file comes in an older DirectX package.",
      task: "Fixing the d3dx9_43.dll error",
      rows: ["Downloading Microsoft's DirectX installer for older games", "Adding d3dx9_43.dll and its set", "Repairing Fallout 3's game files"],
      reply:
        "Done. Microsoft's DirectX package for older games is installed, which adds d3dx9_43.dll and the other files from that set. Start Fallout 3 again and it goes past the error.",
    },
    faq: [
      ["Should I download the DLL from a DLL website?", "There's no need. Those copies are often the wrong version. Microsoft's DirectX installer adds the real file plus the others the game asks for next."],
      ["How do I fix xinput1_3.dll missing?", "It comes in the same Microsoft DirectX package, along with d3dx9_42.dll, d3dcompiler_43.dll and xaudio2_7.dll."],
    ],
    byHand: [
      "Run the [DirectX End-User Runtime Web Installer](https://www.microsoft.com/en-us/download/details.aspx?id=35) from Microsoft.",
      "For VCRUNTIME or MSVCP errors, install the latest [Visual C++ Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist).",
      "Then verify the game's files in Steam.",
    ],
    related: ["pc-gaming/black-screen-when-launching-games", "pc-gaming/update-graphics-drivers", "pc-gaming/hdr-washed-out-windows-11"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "vcruntime140-dll-missing",
    niche: "pc-gaming",
    searchPhrases: [
      "vcruntime140.dll was not found",
      "vcruntime140.dll missing",
      "msvcp140.dll was not found",
      "vcruntime140_1.dll not found",
      "the code execution cannot proceed because vcruntime140.dll was not found",
      "vcruntime140 dll was not found windows 11",
    ],
    title: "VCRUNTIME140.dll was not found? Get the game to open",
    description:
      "Game or app says VCRUNTIME140.dll or MSVCP140.dll was not found? Stella (stella.sh) installs Microsoft's Visual C++ package in both versions and opens it again.",
    h1: "VCRUNTIME140.dll was not found",
    short: "VCRUNTIME140.dll / MSVCP140.dll missing",
    lede: "The game opening normally instead of stopping at a missing file.",
    answer:
      "VCRUNTIME140.dll and MSVCP140.dll belong to Microsoft's Visual C++ package, which many games and apps quietly rely on. Stella (stella.sh) installs the current package from Microsoft in both the 64-bit and 32-bit versions, then starts the game again.",
    gets: [
      "Microsoft's own Visual C++ package, both versions",
      "VCRUNTIME140_1.dll and MSVCP140.dll errors gone too",
      "A broken earlier install repaired, not stacked on top",
    ],
    prompt:
      "Hades 2 won't open, it says the code execution cannot proceed because VCRUNTIME140.dll was not found. Please fix it.",
    demo: {
      ack: "On it. That file ships with Microsoft's Visual C++ package.",
      task: "Fixing the VCRUNTIME140.dll error",
      rows: ["Visual C++ package is damaged", "Getting both versions from Microsoft", "Repairing the existing install", "Opening Hades 2"],
      reply:
        "Fixed. The Visual C++ package on this PC was half removed. Both the 64-bit and 32-bit versions are now installed fresh from Microsoft, and Hades 2 opens to its title screen.",
    },
    faq: [
      ["Is MSVCP140.dll was not found the same fix?", "Yes. MSVCP140.dll comes in the same Microsoft package as VCRUNTIME140.dll, so installing it fixes both, plus VCRUNTIME140_1.dll."],
      ["Why install the 32-bit version on a 64-bit PC?", "Plenty of games and launchers are still 32-bit programs, and they look for the 32-bit copy. Having both covers every program."],
    ],
    byHand: [
      "Download both vc_redist.x64.exe and vc_redist.x86.exe from Microsoft's [latest Visual C++ Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist) page.",
      "If they say already installed, choose Repair. Restart, then try the game.",
      "Skip DLL download websites; their copies are often the wrong version.",
    ],
    related: ["pc-gaming/d3dx9-43-dll-not-found", "pc-gaming/update-graphics-drivers", "pc-gaming/black-screen-when-launching-games"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
];
