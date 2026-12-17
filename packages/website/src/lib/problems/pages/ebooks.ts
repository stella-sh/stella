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
    related: ["ebooks/export-kindle-library-list", "study/print-flashcards-double-sided"],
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
    related: ["ebooks/ao3-to-kindle", "study/print-flashcards-double-sided"],
    lastChecked: "2026-11-24",
  }),
];
