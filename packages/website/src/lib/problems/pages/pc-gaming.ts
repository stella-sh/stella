import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const PC_GAMING_PAGES: ProblemPage[] = [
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
    related: ["game-mods/install-sodium-iris-minecraft-1-21-fabric", "game-mods/cyberpunk-mods-not-working-after-2-5"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
];
