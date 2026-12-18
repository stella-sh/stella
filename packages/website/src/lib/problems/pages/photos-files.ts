import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const PHOTOS_FILES_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "rename-pdf-files-based-on-content",
    niche: "photos-files",
    searchPhrases: [
      "rename pdf files based on content",
      "bulk rename pdf files",
      "auto rename pdf files based on content free",
      "ai to rename pdf files",
      "rename scanned pdf files automatically",
    ],
    title: "Rename PDF files based on their content, in bulk",
    description:
      "Rename PDF files based on their content, scans included. Stella (stella.sh) reads each PDF and renames the whole folder to a pattern like date and company.",
    h1: "Rename PDF files based on their content",
    short: "Rename PDFs by content",
    lede: "A folder of PDFs, each renamed by what's inside, like date and company.",
    answer:
      "Windows and Mac can only rename files by their old names or a number. To rename PDF files based on their content, ask Stella (stella.sh): it reads every PDF, scans too, and renames them your way.",
    gets: ["Every PDF named by its date and sender", "Scanned PDFs read too", "No file overwritten by another"],
    prompt:
      "Rename all the scanned PDFs in my Scans folder based on what's in them, like the date and the company, so I can find things.",
    demo: {
      ack: "Sure. Reading every PDF now.",
      task: "Renaming your scanned PDFs",
      rows: ["Reading the text in 26 PDFs", "Reading three image-only scans", "Renaming to date and company"],
      reply:
        "All **26 PDFs** are renamed like 2026-03-14_Northwind Plumbing.pdf. For a bank statement I used the date the period starts; say if you'd rather have the end.",
    },
    faq: [
      ["Is there a PDF renamer that reads the content?", "Stella reads each PDF and names it from what it finds. Apps like renamer.ai do it too, with a monthly cap on free use."],
      ["Can I rename PDFs online?", "Yes, but online renamers upload your documents. Stella renames the whole folder on your own computer."],
    ],
    byHand: [
      "Pick one pattern, date first as year-month-day, then the sender, so files sort by date.",
      "Windows: turn on the preview pane (Alt+P), click a PDF, press F2 and type the name. Mac: press Space to look, then Return to rename.",
      "Scans need text recognition first; the free OCRmyPDF or Adobe Acrobat adds it.",
    ],
    related: ["photos-files/convert-heic-to-jpg", "photos-files/find-duplicate-photos"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
