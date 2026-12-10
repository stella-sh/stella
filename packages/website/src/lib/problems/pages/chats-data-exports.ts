import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const CHATS_DATA_EXPORTS_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "read-facebook-messages-from-data-download",
    niche: "chats-data-exports",
    searchPhrases: [
      "read facebook messages from data download",
      "facebook messages download",
      "facebook data download",
      "facebook messenger json viewer",
      "facebook messages json to pdf",
    ],
    title: "Read Facebook messages from your data download, as a PDF",
    description:
      "Read a Messenger conversation from your Facebook data download as one tidy PDF, oldest message first, photos included. Stella (stella.sh) puts it together.",
    h1: "Read your Facebook messages from the data download",
    short: "Facebook messages from a download",
    lede: "Read your old Messenger chats as a tidy PDF, oldest first",
    answer:
      "Ask Stella (stella.sh) to turn a chat from your Facebook data download into a PDF. It puts messages oldest first, fixes garbled accents and emoji, and places each photo where it was sent.",
    gets: [
      "One PDF of the whole conversation",
      "Oldest message first, grouped by day",
      "Accents and emoji that read properly",
    ],
    prompt:
      "I downloaded my Facebook data. Make my Messenger chat with Sam Rivera into a PDF I can read, oldest message first, with the photos.",
    demo: {
      ack: "Sure. Finding your chat with Sam.",
      task: "Messenger chat with Sam as a PDF",
      rows: ["Putting messages oldest first", "Fixing the garbled accents"],
      reply:
        "Done. **Messenger - Sam Rivera.pdf** is in your Downloads: 8 pages, oldest first, all 5 photos in place.",
      files: ["Messenger - Sam Rivera.pdf"],
    },
    faq: [
      ["Where is message_1.html in my Facebook download?", "In your_facebook_activity/messages/inbox, in a folder named after the person. It holds the newest messages; older ones continue in message_2.html."],
      ["Why do my messages show strange characters like Ã©?", "That happens in the JSON version of the download. Stella fixes it, or request the download again in HTML."],
      ["Why is a Messenger chat missing?", "End-to-end encrypted chats aren't in the Facebook download. Messenger's privacy settings let you download those separately."],
    ],
    byHand: [
      "Facebook Settings, Accounts Center, Your information and permissions, Download your information. Tick Messages, format HTML, All time.",
      "Unzip it and open your_facebook_activity/messages. your_messages.html or a chat's message_1.html opens in any browser.",
      "Print each page to PDF to keep it.",
    ],
    related: ["pc-cleanup/whatsapp-media-taking-up-space", "downloads/download-instagram-reels"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
