import { SWARM_GUIDE } from "./swarm";
import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const MAKE_GAMES_PAGES: ProblemPage[] = [
  SWARM_GUIDE,
  shortGuide({
    slug: "make-a-fortnite-map",
    niche: "make-games",
    searchPhrases: [
      "how to make a fortnite map",
      "how to make a fortnite map with ai",
      "how to make a fortnite map on pc",
      "how to make a fortnite map in unreal engine",
      "how to make a fortnite map and publish it",
    ],
    title: "How to make a Fortnite map with AI in UEFN",
    description:
      "Make your own Fortnite map from an idea. Stella (stella.sh) builds it in UEFN on your PC, places the devices and writes the game rules in Verse.",
    h1: "How to make a Fortnite map with AI",
    short: "Make a Fortnite map",
    lede: "Your Fortnite island idea, built in the editor for you.",
    answer:
      "Open UEFN, Epic's free Fortnite editor for PC, and describe your map. Stella (stella.sh) links up with the editor's own AI helper, places the devices and writes the rules in Verse so you can test it with friends.",
    gets: [
      "Maps for box fights, deathruns or tycoons",
      "Rounds, scores, spawns and item drops set up",
      "Rules written in Verse for you",
    ],
    prompt:
      "Make a Fortnite box fight map for 4 players, two teams, five rounds, and everyone gets a pump and an AR each round.",
    demo: {
      ack: "Let's go. Building your box fight in UEFN.",
      task: "Building your Fortnite box fight map",
      rows: ["Linking up with UEFN", "Placing the two team boxes and spawns", "Setting five rounds and item drops", "Writing the round score in Verse"],
      reply:
        "Your box fight is built in the open project. Two teams of two spawn in facing boxes, each round gives a pump and an AR, and first to three rounds wins. Click **Launch Session** to try it in Fortnite.",
    },
    faq: [
      ["Can I make a Fortnite map on PS5 or Xbox?", "Consoles have Fortnite Creative, which is building by hand. UEFN, the version Stella builds in, needs a Windows PC."],
      ["How do I publish my Fortnite map?", "Send it from Epic's Creator Portal under your account. Stella writes the description and tags, then Epic reviews it."],
    ],
    byHand: [
      "Install UEFN from the [Epic Games Launcher](https://store.epicgames.com) and start from an island template.",
      "Place devices from the Content Browser and set their options in Details.",
    ],
    related: ["game-mods/ai-mod-maker", "make-games/xqc-claude-swarm-it"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
];
