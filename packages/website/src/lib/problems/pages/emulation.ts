import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const EMULATION_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "pcsx2-stuttering-fix",
    niche: "emulation",
    searchPhrases: [
      "pcsx2 stuttering fix",
      "pcsx2 slow motion fix",
      "pcsx2 stuck at 50 speed",
      "pcsx2 stuttering cutscenes",
      "pcsx2 audio stuttering",
    ],
    title: "PCSX2 stuttering or slow motion? Fix it",
    description:
      "PCSX2 stuttering, crackling or stuck in slow motion? Stella (stella.sh) finds the setting at fault and gets your PS2 game running at full speed again.",
    h1: "PCSX2 stuttering or running in slow motion",
    short: "PCSX2 stuttering",
    lede: "Your PS2 game back at full speed, with clean sound.",
    answer:
      "PCSX2 stutter usually comes from a setting too heavy for the computer, a renderer that doesn't suit the graphics card, or an old tweak left switched on. Stella (stella.sh) reads your settings, finds the culprit and brings the game back to full speed.",
    gets: [
      "The cause, in one line",
      "Speed back at 100%",
      "Changes saved for that game only",
    ],
    prompt:
      "God of War 2 runs in slow motion in PCSX2, around 50% speed, and the sound crackles. Fix it.",
    demo: {
      ack: "Checking PCSX2's settings and your computer.",
      task: "Fixing slow motion in PCSX2",
      rows: ["Reading this game's own settings", "Checking speed tweaks and renderer", "Lowering resolution from 8x to 4x"],
      reply:
        "Fixed. God of War II was set to eight times resolution on a laptop graphics chip, and a speed tweak from an old guide was still on. Both are changed for that game only, and it holds full speed.",
    },
    faq: [
      ["Why is PCSX2 stuck at 50% speed?", "The computer can't keep up with the settings, most often the resolution or the renderer. Lowering them for that game brings it back to 100%."],
      ["Why does the sound crackle?", "Sound crackles when the game drops below full speed. Once the speed holds at 100%, the sound clears up too."],
    ],
    byHand: [
      "Turn on the on-screen speed and frame rate display in PCSX2's settings.",
      "Lower Internal Resolution under Graphics, and try Vulkan, then Direct3D 12, as the renderer.",
      "Right-click the game, open Properties and set any speed tweaks back to default.",
    ],
    related: ["emulation/set-up-azahar-3ds-emulator", "sideloading/sidestore-setup"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "set-up-azahar-3ds-emulator",
    niche: "emulation",
    searchPhrases: [
      "how to set up azahar emulator on pc",
      "3ds emulator pc",
      "azahar emulator pc setup",
      "how to emulate 3ds games on pc",
      "azahar vs citra",
      "azahar emulator",
      "how to use azahar emulator",
    ],
    title: "Azahar emulator: set up the 3DS emulator on PC, step by step",
    description:
      "Play 3DS games on your PC with Azahar, the emulator that carries on from Citra. Stella (stella.sh) sets up your games, both screens and a controller.",
    h1: "Set up the Azahar emulator for 3DS games on PC",
    short: "Azahar 3DS emulator",
    lede: "3DS games on your PC, with both screens arranged the way you like.",
    answer:
      "Azahar is the 3DS emulator that carries on from Citra. Stella (stella.sh) installs it, adds your games, lays out the two screens and sets up a controller, with the touch screen on your mouse.",
    gets: [
      "Azahar installed with your games listed",
      "Both screens side by side or stacked",
      "A controller mapped, touch screen on the mouse",
    ],
    prompt:
      "Set up a 3DS emulator on my PC for Pokemon Ultra Moon, screens side by side, with my Xbox controller.",
    demo: {
      ack: "Setting up Azahar for you.",
      task: "Setting up a 3DS emulator",
      rows: ["Installing Azahar", "Adding your games folder", "Putting both screens side by side", "Mapping your Xbox controller"],
      reply:
        "Ready. Azahar lists Pokemon Ultra Moon. The screens sit side by side at double resolution, your Xbox controller is mapped, and you tap the bottom screen with the mouse.",
    },
    faq: [
      ["Is Citra still around?", "Citra stopped in 2024. Azahar brought together the projects that continued it, and it opens the same games and saves."],
      ["Why won't my 3DS game open in Azahar?", "Azahar opens decrypted dumps of cartridges and downloads. Stella checks each file and names any that need dumping again."],
    ],
    byHand: [
      "Download Azahar from [azahar-emu.org](https://azahar-emu.org).",
      "Double-click the empty game list to add your games folder.",
      "Choose a screen layout from View, Screen Layout.",
      "Map your controller under Emulation, Configure, Controls.",
    ],
    related: ["emulation/pcsx2-stuttering-fix", "sideloading/sidestore-setup"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
