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
    related: ["photos-files/convert-heic-to-jpg", "photos-files/sort-photos-into-folders-by-date", "photos-files/find-duplicate-photos"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "sort-photos-into-folders-by-date",
    niche: "photos-files",
    searchPhrases: [
      "sort photos into folders by date",
      "organize photos by date taken",
      "sort photos by year and month",
      "move photos into folders by exif date",
      "organize pictures into folders by date windows",
    ],
    title: "Sort photos into folders by year and month taken",
    description:
      "Sort photos into folders by year and month using the date taken. Stella (stella.sh) files every photo and video, so finding last March's pictures takes a click.",
    h1: "Sort photos into folders by the date they were taken",
    short: "Sort photos into folders by date",
    lede: "Your photos filed into year and month folders by the day they were taken.",
    answer:
      "To sort photos into folders by date, use the date taken saved inside each photo, not the file date, which changes when photos are copied. Stella (stella.sh) reads it and files everything by year and month.",
    gets: [
      "Folders like 2024/03 - March",
      "Screenshots and chat photos dated by their names",
      "No photo ever overwritten",
    ],
    prompt:
      "Sort the photos in my To sort folder into folders by year and month, using the date each one was taken.",
    demo: {
      ack: "Sure. Reading each photo's date.",
      task: "Sorting photos by date",
      rows: ["Reading the date taken inside each photo", "Making year and month folders", "Moving 33 files into place"],
      reply:
        "Done. Your **33 photos and videos** are in folders from 2019 to 2026. Two had no date anywhere, so they're in an Undated folder.",
    },
    faq: [
      ["Why are my photos sorted by the wrong date?", "Most tools use the file's date, which changes every time photos are copied. The date taken is saved inside the photo."],
      ["Can Windows sort photos into folders by date taken?", "File Explorer can sort a view by Date taken but can't move photos into folders by it."],
      ["Can it copy the photos instead of moving them?", "Yes. Ask for copies and the originals stay put."],
    ],
    byHand: [
      "The free [ExifTool](https://exiftool.org) moves photos into year/month folders: exiftool -r -d \"%Y/%m\" \"-Directory<DateTimeOriginal\" .",
      "digiKam (free) and Lightroom Classic can file photos into date folders as they import.",
      "WhatsApp images often carry the date in their name instead, like IMG-20240312-WA0007.jpg.",
    ],
    related: ["photos-files/find-duplicate-photos", "photos-files/rename-pdf-files-based-on-content", "photos-files/rename-photos-by-date-taken"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
