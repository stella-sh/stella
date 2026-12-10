import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const EBOOKS_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "ao3-to-kindle",
    niche: "ebooks",
    searchPhrases: [
      "ao3 to kindle",
      "how to download ao3 fics",
      "ao3 epub with cover",
      "download ao3 fics to kindle",
      "ao3 epub to kindle",
    ],
    title: "AO3 to Kindle: download a fic as an EPUB with a cover",
    description:
      "Want to read that 300k slow burn on your Kindle? Ask Stella (stella.sh) to download the AO3 fic as an EPUB, give it a real cover and get it onto your Kindle.",
    h1: "Get an AO3 fic onto your Kindle, with a cover",
    short: "AO3 to Kindle",
    lede: "Paste the link, read it in bed tonight like a proper book.",
    answer:
      "Paste the AO3 link and Stella (stella.sh) downloads the fic as an EPUB, adds a cover with the title and author, tidies the chapter list and sends it to your Kindle.",
    gets: [
      "The whole fic, every chapter in order",
      "A cover that shows in your library",
      "Author, fandom and series filled in",
      "Summary and author's notes kept",
    ],
    prompt:
      "Download this AO3 fic as an EPUB, give it a pretty dark green cover and put it on my Kindle: archiveofourown.org/works/...",
    demo: {
      ack: "Ooh, a long one. Fetching it now.",
      task: "Putting your fic on your Kindle",
      rows: ["Downloading 42 chapters from AO3", "Making a dark green cover", "Filling in author and fandom", "Sending it to your Kindle"],
      reply:
        "It's on its way to your Kindle: all **42 chapters**, with a dark green cover in gold lettering. I kept a copy in Documents/Fanfic too.",
      files: ["The Long Way Back.epub"],
    },
    faq: [
      ["What about fics that only AO3 members can see?", "Sign in to AO3 in your browser and Stella downloads it from there."],
      ["What happens when a new chapter is posted?", "Ask for an update. Stella fetches the new chapters into the same book and sends the fresh copy over."],
    ],
    byHand: [
      "On AO3, open the fic, click Download and choose EPUB.",
      "Add a cover in [Calibre](https://calibre-ebook.com): Edit metadata, then browse for a cover picture.",
      "Upload the file at [amazon.com/sendtokindle](https://www.amazon.com/sendtokindle).",
    ],
    related: ["ebooks/export-kindle-library-list", "ebooks/fanfiction-to-epub", "ebooks/organize-kindle-library"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "fanfiction-to-epub",
    niche: "ebooks",
    searchPhrases: [
      "fanfiction to epub",
      "download fanfiction.net stories",
      "wattpad to kindle",
      "how to download wattpad stories to kindle",
      "fanfiction to kindle",
    ],
    title: "Fanfiction.net and Wattpad stories to EPUB",
    description:
      "No download button on FanFiction.net or Wattpad? Give Stella (stella.sh) the link and it makes an EPUB of the fanfiction for your Kindle, Kobo or phone.",
    h1: "Turn fanfiction from FFN or Wattpad into an EPUB",
    short: "FanFiction.net and Wattpad to EPUB",
    lede: "Sites with no download button, turned into books you can keep.",
    answer:
      "Send Stella (stella.sh) a FanFiction.net or Wattpad link. It opens the story in your browser, collects every part and builds one clean EPUB without the ads and comments.",
    gets: [
      "All chapters in one book",
      "No ads, comments or page numbers",
      "Wattpad's own cover kept, pictures included",
      "Several links at once",
    ],
    prompt:
      "Make EPUBs of these two fics for my e-reader, one from FanFiction.net and one from Wattpad. Here are the links.",
    demo: {
      ack: "On it. Opening both stories.",
      task: "Making EPUBs from two stories",
      rows: ["Collecting 67 chapters from FanFiction.net", "Collecting 31 parts from Wattpad", "Adding covers and contents"],
      reply:
        "Both are done: **67 chapters** from FanFiction.net and **31 parts** from Wattpad, in Documents/Fanfic. They open on Kindle, Kobo or your phone.",
      files: ["fanfiction-net-story.epub", "wattpad-story.epub"],
    },
    faq: [
      ["Will it work on an old story I only have a title for?", "Yes. Stella searches the site for it and shows you the matches before saving."],
      ["Can it check for updates?", "Yes. Ask it to look weekly, and new chapters are added to the same EPUB."],
      ["Does it work for other fic sites?", "Yes, Royal Road, SpaceBattles, Quotev and most big story sites. Just send the link."],
    ],
    byHand: [
      "Add the free FanFicFare plugin to [Calibre](https://calibre-ebook.com).",
      "Paste the Wattpad link into Download from URLs.",
      "For FanFiction.net, open the chapters in your browser first and turn on FanFicFare's browser cache option.",
    ],
    related: ["ebooks/ao3-to-kindle", "ebooks/export-kindle-library-list", "ebooks/organize-kindle-library"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "export-kindle-library-list",
    niche: "ebooks",
    searchPhrases: [
      "list of all my kindle books",
      "export kindle library list",
      "export kindle library to excel",
      "can i get a list of all my kindle books",
      "export kindle library to csv",
    ],
    title: "Get a list of all your Kindle books in a spreadsheet",
    description:
      "Own hundreds of Kindle books and no idea which? Stella (stella.sh) makes a spreadsheet of your whole library with authors, series, dates and read status.",
    h1: "Get a list of all your Kindle books",
    short: "List all your Kindle books",
    lede: "Everything you own on Kindle, on one sheet you can search and sort.",
    answer:
      "Stella (stella.sh) goes through your Kindle library on Amazon in your own browser and makes a spreadsheet of it all: title, author, series, date you got it and whether you've read it.",
    gets: [
      "Purchases, freebies and sent documents together",
      "Series gaps spotted, like a missing book two",
      "Unread books counted",
      "Opens in Excel or Google Sheets",
    ],
    prompt:
      "Make me a spreadsheet of every Kindle book I own, with the author, series and whether I've read it. I keep buying the same ones.",
    demo: {
      ack: "Let's see what's in there. Opening your library.",
      task: "Listing your Kindle library",
      rows: ["Reading 52 pages of your library", "Looking up series and numbers", "Building the spreadsheet"],
      reply:
        "You own **1,287 Kindle books**, 702 of them unread. The sheet sorts by author or series, and a second tab lists 19 series where you're missing a book.",
      files: ["My Kindle Library.xlsx"],
    },
    faq: [
      ["Can I add my Kindle list to Goodreads or StoryGraph?", "Yes. Ask for an import file and Stella formats the list for either one."],
      ["Does it include borrowed books?", "Yes, with a column that says whether a book is bought, borrowed or a document you sent."],
    ],
    byHand: [
      "On Amazon, open Manage Your Content and Devices to see 25 or so titles per page.",
      "For a data file, use Amazon's [Request My Data](https://www.amazon.com/hz/privacy-central/data-requests/preview.html) and choose Kindle.",
      "Open the lists it sends in Excel and join titles with dates.",
    ],
    related: ["ebooks/organize-kindle-library", "ebooks/ao3-to-kindle", "ebooks/fanfiction-to-epub"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "organize-kindle-library",
    niche: "ebooks",
    searchPhrases: [
      "organize kindle library",
      "kindle collections",
      "organize kindle library on computer",
      "kindle organize books by series",
      "kindle collections ideas",
    ],
    title: "Organize your Kindle library into collections",
    description:
      "Endless scroll of unread books? Stella (stella.sh) sorts your Kindle library into collections by genre, trope, series or mood, and they sync to your Kindle.",
    h1: "Organize your Kindle library into collections",
    short: "Organize a Kindle into collections",
    lede: "Hundreds of loose books become shelves you can actually browse.",
    answer:
      "Tell Stella (stella.sh) how you like to pick a book. It works out which shelf each title belongs on, makes the collections in your Amazon account and adds the books, ready on every Kindle you use.",
    gets: [
      "Shelves by genre, trope, spice or season",
      "Series together and in order",
      "Read books moved out of the way",
      "New books sorted whenever you ask",
    ],
    prompt:
      "Sort my Kindle into collections: romantasy, thrillers, cosy fantasy, book club and next up. Put finished books in a Read collection.",
    demo: {
      ack: "Nice shelves. Looking through your books.",
      task: "Sorting your Kindle library",
      rows: ["Looking up 412 titles", "Deciding a shelf for each", "Creating six collections", "Adding the books"],
      reply:
        "Your Kindle has **six collections** now: 98 romantasy, 74 thrillers, 41 cosy fantasy, 12 book club, 10 next up and 177 read. Sync it and they'll appear.",
    },
    faq: [
      ["Can one book sit in two collections?", "Yes. A cosy romantasy can be in both, and Stella does that if you ask."],
      ["Will fanfic I sent to my Kindle be sorted too?", "Yes. Anything that came through Send to Kindle can join a collection, so fics get a shelf by fandom."],
    ],
    byHand: [
      "On Amazon, open Manage Your Content and Devices, tick books and choose Add to Collections.",
      "On the Kindle, tap the three dots in Library to create a collection and pick books.",
      "In the Kindle desktop app, select several books and add them together.",
    ],
    related: ["ebooks/export-kindle-library-list", "ebooks/remove-duplicate-ebooks", "ebooks/ao3-to-kindle"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "remove-duplicate-ebooks",
    niche: "ebooks",
    searchPhrases: [
      "remove duplicate books in calibre",
      "calibre find duplicates",
      "duplicate books on kindle",
      "how to delete duplicate books on kindle",
      "find duplicate ebooks",
    ],
    title: "Remove duplicate books in Calibre, on Kindle or in a folder",
    description:
      "Same book three times with different names? Stella (stella.sh) finds duplicate ebooks in Calibre, folders or your Kindle and keeps the best copy of each.",
    h1: "Remove duplicate books from Calibre and your Kindle",
    short: "Remove duplicate ebooks",
    lede: "One good copy of every book, whatever the files are called.",
    answer:
      "Stella (stella.sh) compares the books themselves, not just their names, so it spots the same novel as an EPUB, a MOBI and a misspelled download. It keeps the best copy and sets the rest aside.",
    gets: [
      "Repeats found across formats and spellings",
      "The copy with a cover and contents kept",
      "Special editions and translations left alone",
      "Extras moved to one folder to look over",
    ],
    prompt:
      "My Calibre has loads of the same books twice, some with slightly different titles. Keep the best one of each and move the others out.",
    demo: {
      ack: "Copying your library first, then comparing.",
      task: "Finding duplicate ebooks",
      rows: ["Comparing 1,140 books", "Matching titles, authors and text", "Keeping the cleanest copies", "Moving 163 extras aside"],
      reply:
        "Calibre is down from 1,140 to **977 books**, with nothing listed twice. The 163 extras are in Documents/Duplicate Books. I left four illustrated editions where they were.",
      files: ["Duplicate Books/", "what-was-moved.xlsx"],
    },
    faq: [
      ["Why does my Kindle show the same book twice?", "Usually it was sent twice, or sent and bought. Stella removes the spare from your Amazon library in your browser."],
      ["Can it keep EPUB and AZW3 together?", "Yes. Both formats can live under one Calibre entry instead of two."],
    ],
    byHand: [
      "In Calibre, add the Find Duplicates plugin from Preferences, Plugins.",
      "Run it on similar titles and authors, then merge the groups it shows.",
      "For Kindle, delete spare documents under Manage Your Content and Devices.",
    ],
    related: ["ebooks/organize-kindle-library", "ebooks/export-kindle-library-list", "ebooks/ao3-to-kindle"],
    lastChecked: "2026-11-24",
  }),
];
