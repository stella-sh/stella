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
    related: ["files-folders/rename-multiple-files-at-once", "photos-files/convert-heic-to-jpg"],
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
    related: ["photos-files/find-duplicate-photos", "photos-files/separate-screenshots-from-photos"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "convert-webp-to-jpg",
    niche: "photos-files",
    searchPhrases: ["convert webp to jpg", "webp to jpg", "avif to jpg", "png to jpg", "webp to jpg bulk"],
    title: "Convert WebP, AVIF and PNG to JPG in bulk, no black backgrounds",
    description:
      "Convert WebP, AVIF and PNG to JPG in bulk with no black backgrounds. Stella (stella.sh) makes full-size JPG copies with the see-through areas turned white.",
    h1: "Convert WebP (and AVIF, PNG) to JPG",
    short: "Convert WebP to JPG",
    lede: "WebP, AVIF and PNG pictures turned into JPGs any site will take.",
    answer:
      "To convert WebP to JPG, along with AVIF and PNG, ask Stella (stella.sh). It makes a full-size JPG of each in a new folder and puts white, not black, behind any see-through parts.",
    gets: ["A JPG of every WebP, AVIF and PNG", "White backgrounds, not black", "Which pictures will print sharp"],
    prompt:
      "I saved a bunch of pictures from websites into Downloads and they're WebP, AVIF and PNG. My photo printing site only takes JPG. Make JPG versions of all of them.",
    demo: {
      ack: "Sure. Converting them now.",
      task: "Converting pictures to JPG",
      rows: ["Finding 8 WebP, 3 AVIF, 4 PNG", "Putting white behind see-through parts"],
      reply:
        "Done. **15 JPGs** are in a new JPG for printing folder. They're website-sized, so the biggest prints sharp up to about 6 × 4 inches.",
      files: ["JPG for printing"],
    },
    faq: [
      ["Why does my converted PNG have a black background?", "The converter dropped the see-through parts without filling them. Putting white behind them first fixes it."],
      ["How do I convert AVIF to JPG?", "Preview on a recent Mac or the free XnConvert reads AVIF. Paint on Windows needs the AV1 extension."],
    ],
    byHand: [
      "Mac: open them in Preview, select all in the sidebar, File, Export Selected Images, JPEG.",
      "Windows: open a WebP in Paint, File, Save as, JPEG picture.",
    ],
    related: [
      "photos-files/convert-heic-to-jpg",
      "photos-files/resize-images-in-bulk",
    ],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "separate-screenshots-from-photos",
    niche: "photos-files",
    searchPhrases: [
      "separate screenshots from photos",
      "move screenshots to folder",
      "how to separate screenshots from photos",
      "screenshots folder",
      "delete screenshots",
    ],
    title: "Separate screenshots from photos into their own folder",
    description:
      "Separate screenshots from your photos, including iPhone ones named like photos. Stella (stella.sh) moves them all into a Screenshots folder and deletes nothing.",
    h1: "Separate screenshots from your photos",
    short: "Separate screenshots from photos",
    lede: "Screenshots moved into their own folder, real photos left in place.",
    answer:
      "Searching for 'Screenshot' misses iPhone screenshots, which are named like photos. Stella (stella.sh) spots every screenshot by its screen-sized shape and missing camera details, and moves them to their own folder.",
    gets: ["Every screenshot in one folder", "iPhone screenshots caught too", "A list so any can go back"],
    prompt:
      "My Pictures folder is real photos and screenshots all mixed up. Move the screenshots into a folder of their own so only real photos are left.",
    demo: {
      ack: "Sure. Sorting them out now.",
      task: "Separating your screenshots",
      rows: ["Checking 40 pictures' size and camera", "Spotting 5 iPhone screenshots named like photos"],
      reply:
        "Done. **14 screenshots** are in a new Screenshots folder in Pictures, and your 26 photos stayed put. moved-files.txt lists what moved.",
      files: ["Screenshots", "moved-files.txt"],
    },
    faq: [
      ["How do I put screenshots into a folder?", "On a Mac, search Finder for Is Screen Capture and drag the results into a new folder. Or ask Stella, which catches iPhone ones too."],
      ["Why didn't searching for Screenshot find them all?", "iPhone screenshots are named IMG_1234.PNG, like photos. Their exact screen size gives them away."],
    ],
    byHand: [
      "Mac: press Cmd+F in Pictures, choose Other, tick Is Screen Capture and set it to Yes.",
      "Windows: in Details view, add the Dimensions and Camera model columns, then sort by them.",
    ],
    related: [
      "photos-files/find-duplicate-photos",
      "photos-files/sort-photos-into-folders-by-date",
    ],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
