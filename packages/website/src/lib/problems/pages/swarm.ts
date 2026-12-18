import { shortGuide } from "../short";

// xQc Gaming, Part 3. The times point to the explanation and the work on screen, not a repost.
export const SWARM_MOMENTS = [
  { time: "17:26", seconds: 1046, label: "What “swarm it” means" },
  { time: "34:39", seconds: 2079, label: "Fable and Opus at work" },
  { time: "51:36", seconds: 3096, label: "The car design prompt" },
].map(({ time, seconds, label }) => ({ time, label, href: `https://www.youtube.com/watch?v=8xag9P9CjBQ&t=${seconds}s` }));

export const SWARM_PROMPTS = [
  {
    name: "Browser game",
    text: "Make a 20-second browser game where I steer a car across three lanes to collect crates. Swarm it: split the road art, controls and scoring into parallel tasks. Combine them, test the arrow keys and touch controls, then open the game for me.",
  },
  {
    name: "Roblox Studio",
    text: "Make a new Roblox Studio project where I drive out of a garage, pick up a crate and bring it back for coins. Swarm it: work on the map, car and rewards in parallel. Put them together and show me how to play one delivery in Studio.",
  },
  {
    name: "Any project",
    text: "Remember this shortcut: when I say “swarm it”, split the work into independent tasks and run them at the same time. Bring the results together, check that everything works and show me the finished version. Ask me what to work on first.",
  },
];

export const SWARM_GUIDE = shortGuide({
  slug: "xqc-claude-swarm-it",
  niche: "make-games",
  searchPhrases: ["what AI does xQc use", "xqc claude roblox", "xqc claude game", "xqc claude stream", "xqc swarm it", "xqc vibe coding"],
  title: "What AI does xQc use for Roblox? Claude and “swarm it”",
  description: "xQc uses Claude Code with Roblox Studio. Hear him explain “swarm it” at 17:26, play a 20-second driving game and copy a prompt to try parallel tasks in Stella.",
  h1: "What AI does xQc use for Roblox?",
  short: "“Swarm it” with a driving game",
  lede: "How xQc uses Claude Code, what “swarm it” means and a game prompt to try.",
  answer: "xQc uses Claude Code in the Claude desktop app alongside Roblox Studio. When he says “swarm it,” he’s asking Claude to put several AI helpers, called subagents, to work at once. You can try the same approach in Stella (stella.sh).",
  gets: [
    "For the browser game, one helper draws the road.",
    "Another handles steering.",
    "A third keeps score. Stella puts the pieces together and tests the game.",
  ],
  prompt: SWARM_PROMPTS[0].text,
  demo: {
    ack: "I’ll split up the road, steering and score.",
    task: "Making a three-lane driving game",
    rows: ["Drawing the coast road", "Adding keys and touch controls", "Scoring each crate", "Playing a full round"],
    reply: "Your game is open. Use the arrow keys or tap either side of the road. Each crate is worth one point.",
  },
  faq: [
    ["Which Claude model does xQc use?", "In the December 11 video, his main chat shows Fable 5.2 on Claude Ultra. He says Fable hands tasks to Opus. You can see separate chats for game mechanics and Blender models."],
    ["Is “swarm it” a Claude command?", "It’s his own shortcut. He tells Claude what to do when he says it. You can give Stella the same instruction with the “Any project” prompt."],
  ],
  related: ["make-games/make-a-fortnite-map", "game-mods/install-sodium-iris-minecraft-1-21-fabric"],
  lastChecked: "2026-12-11",
});

export const SWARM_SETUP = "In Stella on your computer, open the Account menu and choose Claude, ChatGPT or Gemini next to “Add” to sign in. Pick a prompt, open it in Stella and press Enter.";
