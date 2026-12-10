import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const PRINTING_3D_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "bambu-studio-best-settings",
    niche: "3d-printing",
    searchPhrases: [
      "bambu studio best settings",
      "bambu lab settings for strength",
      "bambu studio settings for miniatures",
      "bambu studio settings for easy support removal",
      "bambu lab a1 settings for petg",
    ],
    title: "Bambu Studio best settings for your print, set up for you",
    description:
      "Not sure which Bambu Studio settings to use? Tell Stella (stella.sh) what you're printing and get a tuned preset for strength, detail, speed or easy supports.",
    h1: "Best Bambu Studio settings for your print",
    short: "Bambu Studio settings",
    lede: "The right settings for this exact print, saved as a preset.",
    answer:
      "Say what you're printing and what matters most: strength, detail, speed or easy supports. Stella (stella.sh) works out the settings for your Bambu Lab printer and filament and saves them as a Bambu Studio preset.",
    gets: ["A named preset in Bambu Studio's list", "Each change explained in a line", "Presets for miniatures, strong parts or quick drafts"],
    prompt: "I'm printing a shelf bracket in PETG on my Bambu A1. Set up Bambu Studio so it's as strong as possible.",
    demo: {
      ack: "Good pick for a bracket. Setting up a strong preset.",
      task: "Making a strong PETG preset for your A1",
      rows: ["Reading your Bambu Studio presets", "Adding walls and infill for strength", "Saving it as Strong PETG Bracket"],
      reply:
        "Done. Pick **Strong PETG Bracket** in Bambu Studio's process list. It uses 5 walls, 40% gyroid infill and a slower outer wall. Lay the bracket so layers run along its arms, not across them.",
    },
    faq: [
      ["Where do Bambu Studio presets go?", "Into your Bambu Studio user folder, so it shows in the list next time you open the app."],
      ["What are good settings for easy support removal?", "Tree supports, a slightly bigger gap between support and part, and a different pattern where they touch. Ask for an easy-supports preset and you get those."],
    ],
    byHand: [
      "In Bambu Studio, pick your printer, filament and the 0.20mm Standard process.",
      "Strength: 4 to 6 wall loops and 25% to 40% infill. Detail: 0.08 or 0.12 mm layers.",
    ],
    related: ["3d-printing/resize-a-3d-model-to-measurements", "make-games/make-a-fortnite-map"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "resize-a-3d-model-to-measurements",
    niche: "3d-printing",
    searchPhrases: [
      "how to scale 3d model for printing",
      "resize stl file",
      "cosplay armor sizing software",
      "3d print armor sizing",
      "resize stl to fit body measurements",
    ],
    title: "Scale a 3D model for printing to someone's measurements",
    description:
      "Armour, a mask or a ring that has to fit a real person? Give Stella (stella.sh) the measurements and get each piece scaled to fit, saved as print-ready copies.",
    h1: "Scale a 3D model for printing to your measurements",
    short: "Resize a model to a person",
    lede: "Armour, a ring or a mask sized to the person who will wear it.",
    answer:
      "Give the measurements that matter, like head, wrist or chest. Stella (stella.sh) scales each piece of the model to match, keeps the walls the same thickness, and saves print-ready copies.",
    gets: ["Each piece scaled to its own measurement", "Wall thickness kept, not stretched", "A size card listing every change"],
    prompt: "Scale this Iron Man gauntlet and forearm armour to my son. Wrist 15 cm, forearm 22 cm, hand 17 cm long.",
    demo: {
      ack: "Got it. Matching each piece to his measurements.",
      task: "Sizing the Iron Man armour for your son",
      rows: ["Measuring the model's wrist and forearm", "Scaling each piece to its measurement", "Keeping the shell 2.5 mm thick"],
      reply:
        "Done. Sized copies are in Downloads/IronMan-sized: the forearm at 78% and the gauntlet at 74%, both with the original shell thickness. **size-card.txt** lists each scale for when he grows.",
      files: ["forearm-sized.stl", "gauntlet-sized.stl", "size-card.txt"],
    },
    faq: [
      ["How do I resize an STL file in Bambu Studio?", "Select it, open the Scale tool, and type a percentage or an exact size in millimetres. It scales everything evenly, walls included."],
      ["Is there cosplay armor sizing software?", "ArmorSmith fits armour to a 3D body you shape. Here you just give a few tape measurements and each piece is scaled to fit."],
    ],
    byHand: [
      "Measure the model in your slicer and divide your measurement by it to get the scale.",
      "Add about 1 cm for padding on anything worn.",
      "Scale each piece on its own; one percentage rarely fits every part.",
    ],
    related: ["3d-printing/bambu-studio-best-settings", "make-games/make-a-fortnite-map"],
    lastChecked: "2026-11-24",
  }),
];
