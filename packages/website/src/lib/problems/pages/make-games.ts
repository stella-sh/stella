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
    related: ["video/make-gaming-montage", "make-games/make-a-jackbox-style-party-game", "game-mods/ai-mod-maker"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "make-a-jackbox-style-party-game",
    niche: "make-games",
    searchPhrases: [
      "how to make a jackbox style game",
      "make a jackbox game",
      "jackbox style games free",
      "party games to play on phone and tv",
      "games to play on your phone at a party",
    ],
    title: "How to make a Jackbox style party game for phones and TV",
    description:
      "Make your own Jackbox style party game: the TV shows the game, friends join on their phones. Stella (stella.sh) builds it and runs it from your computer.",
    h1: "How to make a Jackbox style party game",
    short: "Make a Jackbox style game",
    lede: "Everyone plays from their phone. The TV runs the show.",
    answer:
      "Describe the party game you want. Stella (stella.sh) builds it and runs it from your computer: the TV shows a code, everyone on your Wi-Fi joins from their phone browser, and nobody installs an app.",
    gets: [
      "Friends join by scanning a code on the TV",
      "Prompts, drawing, voting or bluffing rounds",
      "No app downloads for anyone",
    ],
    prompt:
      "Make a party game for 8 friends where everyone answers a silly prompt on their phone, then we vote for the funniest answer.",
    demo: {
      ack: "Sounds like chaos. Building your party game now.",
      task: "Building your phone party game",
      rows: ["Making the TV screen and join code", "Making the phone answer and vote screens", "Writing 60 silly prompts", "Starting it on your computer"],
      reply:
        "**Funniest Answer** is running. Open the game screen on the TV and friends scan the code on your Wi-Fi. Each round shows a prompt, then answers to vote on, and the best answer gets the points.",
      files: ["Funniest Answer/start game"],
    },
    faq: [
      ["Can friends play from another house?", "Yes, if you ask Stella to put the game online under a free account you sign in to. Then anyone joins from a link."],
      ["Can I add my own prompts?", "Yes. Give Stella a list or ask for prompts about your group, and they're in the next game."],
    ],
    byHand: [
      "Phone party games need a small server that phones and the TV page connect to.",
      "Tools like [Node.js](https://nodejs.org) with Socket.IO, or Godot with its network features, can build one.",
    ],
    related: ["make-games/make-a-fortnite-map", "game-mods/ai-mod-maker"],
    lastChecked: "2026-11-24",
  }),
];
