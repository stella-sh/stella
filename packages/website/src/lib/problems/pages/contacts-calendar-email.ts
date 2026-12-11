import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const CONTACTS_CALENDAR_EMAIL_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "convert-csv-to-vcf",
    niche: "contacts-calendar-email",
    searchPhrases: [
      "csv to vcf",
      "convert csv to vcard",
      "convert csv to vcf",
      "excel to vcf",
      "import contacts from excel to iphone",
    ],
    title: "Convert CSV to VCF (vCard) with names and accents intact",
    description:
      "Convert a contacts CSV to a VCF file for your phone, with accented names intact and phone numbers tidied. Stella (stella.sh) makes it, nothing uploaded anywhere.",
    h1: "Convert a contacts CSV to a VCF file for your phone",
    short: "Convert CSV to VCF",
    lede: "Turn a contacts spreadsheet into a file your phone imports",
    answer:
      "Give Stella (stella.sh) your contacts spreadsheet and it makes a VCF file any iPhone or Android phone imports, with accented names intact, numbers tidied and blank rows left out.",
    gets: ["One contacts file for any phone", "Names like Zoë spelled right", "Mobile and home numbers labelled"],
    prompt:
      "My contacts are in a spreadsheet, contacts.csv in my Documents. Turn it into a contacts file I can import into my new phone.",
    demo: {
      ack: "Sure. Reading your contacts.",
      task: "Contacts file for your new phone",
      rows: ["Reading 64 people", "Fixing the accented names"],
      reply:
        "**contacts.vcf** is next to your spreadsheet, with all 64 people. On an iPhone, open it and tap Add All Contacts.",
      files: ["contacts.vcf"],
    },
    faq: [
      ["Why do accented names look wrong after converting?", "Excel's plain CSV option saves in an older text format, so Zoë turns into ZoÃ«. Save as CSV UTF-8, or let Stella read it."],
      ["Can I import a CSV straight into an iPhone?", "No. iPhone Contacts takes VCF files, not CSV, so convert it first."],
    ],
    byHand: [
      "In Excel, File, Save As, CSV UTF-8 (Comma delimited).",
      "At contacts.google.com, click Import and choose the CSV.",
      "Select the imported contacts, click Export and choose vCard. Open the .vcf on your phone.",
    ],
    related: ["contacts-calendar-email/merge-duplicate-contacts", "contacts-calendar-email/convert-ics-to-excel"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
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
    related: ["contacts-calendar-email/convert-csv-to-vcf", "contacts-calendar-email/convert-ics-to-excel"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "convert-ics-to-excel",
    niche: "contacts-calendar-email",
    searchPhrases: [
      "ics to excel",
      "ics to csv",
      "export google calendar to excel",
      "how to open ics file",
      "export calendar to spreadsheet",
    ],
    title: "Convert an ICS calendar file to Excel, every repeat listed",
    description:
      "Convert an ICS calendar file to an Excel spreadsheet with every repeat listed and times in your own time zone. Stella (stella.sh) makes the sheet for you.",
    h1: "Convert an ICS calendar file to an Excel spreadsheet",
    short: "Convert ICS to Excel",
    lede: "Every appointment in your calendar file, one row each in Excel",
    answer:
      "Give Stella (stella.sh) the .ics file and the dates you want. It lists every appointment in Excel, one row each, with weekly and monthly repeats spelled out and times in your own time zone.",
    gets: [
      "One row per appointment, ready to sort",
      "Every repeat listed, cancelled ones gone",
      "Times in your own time zone",
    ],
    prompt:
      "I exported my family calendar as an .ics file. Make me a spreadsheet of every appointment from January to June 2026 with date, times, title and location. We're in Chicago.",
    demo: {
      ack: "Sure. Reading your calendar.",
      task: "Family appointments, Jan to Jun",
      rows: ["Listing every weekly and monthly repeat", "Dropping the cancelled piano lesson"],
      reply:
        "Done. **57 appointments** are in a spreadsheet in Downloads, one row each. One invite lands at 11:30 PM, worth checking.",
      files: ["Family appointments Jan-Jun 2026.xlsx"],
    },
    faq: [
      ["How do I open an ICS file in Excel?", "Excel can't read it as rows. Convert it to xlsx first, with classic Outlook or Stella."],
      ["Why does my weekly event only appear once?", "The file stores it once with a repeat rule. A good converter lists every date and drops cancelled ones."],
    ],
    byHand: [
      "In classic Outlook on Windows, double-click the .ics to import it.",
      "Then File, Open & Export, Import/Export, Export to a file, Comma Separated Values, and pick a date range.",
      "Open the CSV in Excel. Google Calendar and Apple Calendar can't export to a spreadsheet.",
    ],
    related: ["contacts-calendar-email/convert-csv-to-vcf", "contacts-calendar-email/merge-duplicate-contacts"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
