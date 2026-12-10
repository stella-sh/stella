import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const STUDY_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "print-flashcards-double-sided",
    niche: "study",
    searchPhrases: [
      "how to print flashcards double sided",
      "how to print flashcards front and back",
      "printable flashcards",
      "make flashcards from a spreadsheet",
    ],
    title: "Print flashcards double-sided so fronts and backs line up",
    description:
      "Print flashcards double-sided so fronts and backs line up: word on the front, meaning behind it, cutting lines included. Stella (stella.sh) makes the PDF.",
    h1: "Print flashcards double-sided so the backs line up",
    short: "Print double-sided flashcards",
    lede: "Flashcards you print front and back, each answer behind its word",
    answer:
      "Give Stella (stella.sh) your word list. It makes a PDF with words on the fronts and meanings on mirrored backs, so every meaning lands behind its word when you print double-sided.",
    gets: [
      "A PDF ready to print front and back",
      "Each meaning right behind its word",
      "Cutting lines and a number on both sides",
    ],
    prompt:
      "My Spanish vocabulary list is a spreadsheet in Documents. Make printable flashcards, word on the front and meaning on the back, that line up when printed double-sided.",
    demo: {
      ack: "Sure. Laying out your cards.",
      task: "Spanish Unit 3 flashcards",
      rows: ["Placing 30 words, 8 per page", "Mirroring the backs so they line up"],
      reply:
        "Your 8-page PDF is in Documents. Print it two-sided, flip on long edge, at 100% scale.",
      files: ["Spanish vocab - Unit 3 - flashcards.pdf"],
    },
    faq: [
      ["How do I print flashcards front and back from a PDF?", "Turn on two-sided printing, choose flip on long edge, and print at 100% or Actual size rather than fit to page."],
      ["Why don't my flashcard backs line up?", "The back page wasn't mirrored, or fit to page scaled the two sides differently. Mirror the back's columns and print at 100%."],
    ],
    byHand: [
      "In Word, make a table on one page with one word per cell.",
      "On the next page, put each meaning in the same row but the opposite column.",
      "No two-sided printer? Print the odd pages, put the stack back in the tray, then print the even pages.",
    ],
    related: ["audio/transcribe-voice-memos-to-text", "photos-files/rename-pdf-files-based-on-content"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
