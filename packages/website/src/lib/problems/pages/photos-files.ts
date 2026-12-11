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
    slug: "convert-heic-to-jpg",
    niche: "photos-files",
    searchPhrases: [
      "heic to jpg",
      "convert heic to jpg windows",
      "heic to jpg batch converter windows",
      "convert iphone photos to jpg",
      "heic to jpg bulk free",
    ],
    title: "Convert HEIC to JPG in bulk on Windows (keep the dates)",
    description:
      "Convert HEIC to JPG in bulk on Windows or Mac. Stella (stella.sh) converts a whole folder of iPhone photos, keeps the date taken and leaves the originals.",
    h1: "Convert HEIC photos to JPG in bulk",
    short: "HEIC to JPG in bulk",
    lede: "All your iPhone photos as JPGs that open anywhere, dates kept.",
    answer:
      "HEIC is the iPhone's photo format, and many Windows PCs can't open it. To convert HEIC to JPG in bulk, ask Stella (stella.sh): it converts the whole folder at full size and keeps each date taken.",
    gets: ["Full-size JPGs next to the originals", "The date taken kept on every photo", "Subfolders included"],
    prompt:
      "Convert all my iPhone HEIC photos in the iPhone Photos folder to JPG so they open on my Windows PC.",
    demo: {
      ack: "Sure. Converting them now.",
      task: "Converting HEIC photos to JPG",
      rows: ["Finding 30 HEIC photos, subfolders too", "Making a full-size JPG of each"],
      reply:
        "Done. All **30 photos** have a JPG beside them with the same date taken. Want me to move the HEIC originals to the Trash to free up space?",
    },
    faq: [
      ["How do I mass convert HEIC to JPG on Windows?", "Ask Stella to convert the folder, or use the free XnConvert: drag the folder in, pick JPG at quality 90 and keep the photo details on."],
      ["Why won't Windows open my HEIC photos?", "It needs two Microsoft Store add-ons: HEIF Image Extensions (free) and HEVC Video Extensions ($0.99)."],
      ["Can Claude convert HEIC to JPG?", "Yes, through Stella. It runs on your Claude or ChatGPT plan and converts the photos on your own computer."],
    ],
    byHand: [
      "For a few, open each in Photos and choose Save as, JPG.",
      "On the iPhone, Settings, Camera, Formats, Most Compatible saves new photos as JPG.",
    ],
    related: [
      "photos-files/find-duplicate-photos",
      "photos-files/sort-photos-into-folders-by-date",
    ],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "find-duplicate-photos",
    niche: "photos-files",
    searchPhrases: [
      "find duplicate photos",
      "duplicate photo finder windows free",
      "find duplicate photos including resized",
      "remove duplicate photos from pc",
      "find similar photos different size",
    ],
    title: "Find duplicate photos, including resized copies (free)",
    description:
      "Find duplicate photos, including resized copies from WhatsApp and old backups. Stella (stella.sh) shows each group, keeps the original and moves copies to the Trash.",
    h1: "Find duplicate photos, including resized copies",
    short: "Find duplicate photos",
    lede: "One copy of every photo, resized and re-saved copies caught too.",
    answer:
      "Resized or re-saved photos don't match file for file, so most duplicate finders miss them. Stella (stella.sh) compares the pictures themselves, keeps the full-size original and moves the copies to the Trash.",
    gets: ["Exact and resized copies found", "The full-size original kept each time", "A side-by-side page to look over"],
    prompt:
      "Find duplicate photos in my Pictures folder, smaller copies included, and show me what you'd remove before deleting anything.",
    demo: {
      ack: "Sure. Looking through Pictures now.",
      task: "Finding duplicate photos",
      rows: ["Comparing 38 photos", "Catching resized and re-saved copies"],
      reply:
        "I found **14 copies**: 6 exact, 5 resized and 3 re-saved or converted. Similar shots, like your two sunsets, stay as different photos. Have a look and say go, and they'll go to the Trash.",
    },
    faq: [
      ["What's a good free duplicate photo finder for Windows?", "dupeGuru in Picture mode catches resized copies, and Czkawka is another free choice."],
      ["Can I get deleted duplicates back?", "Yes, from the Trash or Recycle Bin: Restore puts each one back in its folder."],
    ],
    byHand: [
      "In dupeGuru, switch to Picture mode, add Pictures and scan, then keep the biggest file in each group.",
      "Apple Photos: the Duplicates album under Utilities merges copies inside your library.",
    ],
    related: [
      "photos-files/sort-photos-into-folders-by-date",
      "photos-files/convert-heic-to-jpg",
    ],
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
    slug: "resize-images-in-bulk",
    niche: "photos-files",
    searchPhrases: [
      "resize images in bulk",
      "batch resize images",
      "batch resize images mac",
      "reduce image size for website",
      "resize photos to under 300kb",
    ],
    title: "Resize images in bulk to a set size and file size",
    description:
      "Batch resize images on Mac or Windows to a set size and under a file-size limit. Stella (stella.sh) makes the smaller copies and keeps your originals.",
    h1: "Resize images in bulk for your website",
    short: "Resize images in bulk",
    lede: "Smaller copies of every photo, at the size and file size you need.",
    answer:
      "To resize images in bulk, tell Stella (stella.sh) the size and file size you need, like 1600 pixels and under 300 KB. It makes smaller copies of the whole folder, turned the right way up.",
    gets: ["Copies at the size you ask for", "Every file under your limit", "Originals left as they were"],
    prompt:
      "Make the product photos in the Shop photos folder on my Desktop smaller for my website: 1600 pixels on the long side and under 300 KB each.",
    demo: {
      ack: "Sure. Making smaller copies now.",
      task: "Resizing your shop photos",
      rows: ["Resizing 40 photos to 1600 pixels", "Keeping each under 300 KB"],
      reply:
        "Done. **40 copies** are in a new Web 1600px folder, about 100 KB each. Three were stored sideways, so I turned them upright.",
      files: ["Web 1600px"],
    },
    faq: [
      ["How do I batch resize images on a Mac?", "Open them all in Preview, select every thumbnail, then Tools, Adjust Size."],
      ["How do I resize photos to under 300 KB?", "Resize to about 1600 pixels and save at JPEG quality around 80, or tell Stella the limit."],
    ],
    byHand: [
      "Windows: install the free Microsoft PowerToys, select the photos, right-click, Resize with Image Resizer.",
      "To get under a file-size limit, lower the JPEG quality and run it again.",
    ],
    related: [
      "photos-files/convert-heic-to-jpg",
      "photos-files/find-duplicate-photos",
    ],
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
