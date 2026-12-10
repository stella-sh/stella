import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const CONTACTS_CALENDAR_EMAIL_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "merge-duplicate-contacts",
    niche: "contacts-calendar-email",
    searchPhrases: [
      "merge duplicate contacts",
      "remove duplicate contacts",
      "duplicate contacts",
      "combine two contact lists",
      "remove duplicate contacts iphone",
    ],
    title: "Merge duplicate contacts from two lists without losing numbers",
    description:
      "Merge duplicate contacts from two lists into one, matching by phone and email so Bob and Robert become one and no number is lost. Stella (stella.sh) does it.",
    h1: "Merge duplicate contacts from two lists",
    short: "Merge duplicate contacts",
    lede: "Combine two contact lists into one, every number kept",
    answer:
      "Give Stella (stella.sh) both contact lists. It matches people by phone number and email, not just name, merges the doubles into one card each and keeps every number and email.",
    gets: ["One list with everyone once", "Bob and Robert matched by number", "Two people with one name kept apart"],
    prompt:
      "I've got two contact lists in my Downloads, one from my old phone and one from my email account. Combine them into one list with no duplicates, keeping every number and email.",
    demo: {
      ack: "Sure. Comparing both lists.",
      task: "Merging your two contact lists",
      rows: ["Reading 78 phone and 65 email contacts", "Matching by number and email"],
      reply:
        "Done. **Merged contacts.vcf** has 96 people, each once, with every number and email from both lists. Two matches made on name alone are listed to check.",
      files: ["Merged contacts.vcf"],
    },
    faq: [
      ["How do I merge two contacts on an iPhone?", "Open one contact, tap Edit, scroll to Link Contacts and pick the other. For many at once, use View Duplicates at the top of your contacts."],
    ],
    byHand: [
      "Import both files into one account, such as iCloud or contacts.google.com.",
      "Google: click Merge & fix and review each suggestion. Mac Contacts: Card, Look for Duplicates.",
      "Search a few surnames and numbers you know were on both lists to catch leftovers.",
    ],
    related: ["contacts-calendar-email/convert-vcf-to-csv", "chats-data-exports/read-facebook-messages-from-data-download"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
