import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const WATCHES_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "pokemon-restock-alerts",
    niche: "watches",
    searchPhrases: [
      "pokemon restock alerts",
      "pokemon restock alert app",
      "pokemon restock alerts discord",
      "restock alerts for pokemon cards",
      "pokemon card restock",
    ],
    title: "Pokémon restock alerts for cards, boxes and tins at retail",
    description:
      "Get Pokemon restock alerts for the sets you collect. Stella (stella.sh) watches Pokémon Center, Target, Walmart and Best Buy and messages your phone.",
    h1: "Pokemon restock alerts for the sets you want",
    short: "Pokémon card restock alerts",
    lede: "Your sets, at retail, without living in a Discord channel.",
    answer:
      "Discord channels shout about every product in every country. Stella (stella.sh) watches only the Pokémon sets you collect, in the shops you use, and buzzes you when one is at retail.",
    gets: [
      "Elite Trainer Boxes, bundles and tins you picked, nothing else",
      "Pokémon Center's waiting room noticed as it opens",
      "A list of every drop it saw, with day and hour",
    ],
    prompt:
      "Watch for 30th Celebration Elite Trainer Boxes at Pokémon Center, Target, Walmart and Best Buy. Ping my phone at retail price only, day or night.",
    demo: {
      ack: "Okay. Starting with the box at each shop.",
      task: "Watching for 30th Celebration boxes",
      rows: ["Finding the box in four shops", "Ruling out third-party sellers", "Starting a log of drops"],
      reply:
        "Set. I'll check the four shops **every 5 minutes**, around the clock. If a box shows up at retail, or Pokémon Center puts up its queue, I'll ping your phone and open the page. Each drop goes into your log.",
      files: ["Pokemon drops.xlsx"],
    },
    faq: [
      ["When do Pokémon cards restock?", "It varies by store and week. The log shows which days and hours your own shops tend to refill."],
      ["Can I add my local card shop?", "Yes. If it has a website, paste the link and say which products matter."],
    ],
    byHand: [
      "Save the products to your Target and Walmart lists and allow app notifications.",
      "Follow a restock account on X for your country, with post notifications on.",
      "Use an alert service such as [NowInStock](https://www.nowinstock.net), which covers trading cards.",
    ],
    related: ["downloads/download-instagram-reels", "chats-data-exports/see-who-doesnt-follow-you-back-on-instagram"],
    lastChecked: "2026-11-24",
  }),
];
