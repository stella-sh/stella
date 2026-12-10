import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const HOBBIES_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "make-a-family-tree-chart-from-gedcom",
    niche: "hobbies",
    searchPhrases: [
      "print family tree",
      "create family tree chart from gedcom",
      "gedcom viewer",
      "gedcom to pdf",
      "family tree chart from gedcom",
    ],
    title: "Make a printable family tree chart from a GEDCOM file",
    description:
      "Have a GEDCOM file from Ancestry or MyHeritage? Ask Stella (stella.sh) to turn it into a printable family tree chart PDF, with names, dates and every branch.",
    h1: "Print a family tree chart from your GEDCOM file",
    short: "Family tree chart from GEDCOM",
    lede: "Your family tree on a page you can print, from the file you already have.",
    answer:
      "To print a family tree from a GEDCOM file, open it in a free program like Gramps and save a chart as PDF. Or ask Stella (stella.sh), which reads the file and draws the chart for you.",
    gets: [
      "A one-page chart, parents above their children",
      "Birth and death years in every box",
      "Relatives with the same name kept apart",
    ],
    prompt:
      "Make a printable family tree from the GEDCOM file in my Documents, as a PDF I can print at home.",
    demo: {
      ack: "Sure. Drawing your family tree now.",
      task: "Drawing your family tree",
      rows: [
        "Reading Pell family tree.ged",
        "Linking parents, children and couples",
        "Fitting four generations on one page",
      ],
      reply:
        "Done. All 20 people fit on one landscape page, with a list of everyone on page two. The two John Harrows are told apart by birth year.",
      files: ["Pell family tree chart.pdf"],
    },
    faq: [
      ["What is a GEDCOM file?", "The file genealogy sites use to share a family tree, ending in .ged. Ancestry, MyHeritage and FamilySearch can all export one."],
      ["Can I print a family tree without a subscription?", "Yes. Export the GEDCOM once, then make the chart on your own computer for free."],
      ["How do I print a big tree?", "Split it into one page per branch, or make a poster a copy shop can print."],
    ],
    byHand: [
      "Export your tree as a .ged file, usually under Settings, Share or Export on your genealogy site.",
      "In the free [Gramps](https://github.com/gramps-project/gramps/releases), create a family tree and choose Family Trees, Import.",
      "Choose Reports, Graphical Reports, Descendant Tree, pick the oldest ancestor, save as PDF and print.",
    ],
    related: ["photos-files/sort-photos-into-folders-by-date", "contacts-calendar-email/merge-duplicate-contacts"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
