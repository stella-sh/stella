import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const PC_CLEANUP_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "whatsapp-media-taking-up-space",
    niche: "pc-cleanup",
    searchPhrases: [
      "whatsapp media taking up space",
      "transfer whatsapp media to pc",
      "whatsapp photos taking up space",
      "why is my whatsapp taking up so much space",
      "transfer all whatsapp photos to pc",
    ],
    title: "WhatsApp media taking up space? Move it to your computer",
    description:
      "WhatsApp photos, videos and voice notes filling your phone? Stella (stella.sh) copies them all to your computer, sorted by month, so you can clear the phone.",
    h1: "WhatsApp media taking up space? Move it all to your computer",
    short: "Move WhatsApp media off your phone",
    lede: "Every WhatsApp photo and video saved, and your phone's space back.",
    answer:
      "WhatsApp keeps every photo, video and voice note anyone sends you, so it can grow to tens of gigabytes. Stella (stella.sh) copies them from your Android phone to your computer, sorted and without repeats.",
    gets: [
      "WhatsApp photos, videos and voice notes on your computer",
      "Sorted by type and month, forwarded repeats dropped",
      "Stickers and status clips left out",
    ],
    prompt:
      "WhatsApp is using 38 GB on my Samsung and my phone is full. It's plugged into my laptop. Save all the WhatsApp photos and videos here so I can delete them from the phone.",
    demo: {
      ack: "Sure. Opening the phone's WhatsApp folder.",
      task: "Saving your WhatsApp media",
      rows: [
        "Copying photos, videos and voice notes",
        "Dropping forwarded repeats and stickers",
        "Sorting by month into WhatsApp media",
      ],
      reply:
        "All saved: **24,880 photos, 3,100 videos** and 900 voice notes are in Pictures, WhatsApp media, by month. In WhatsApp, Settings, Storage and data, Manage storage is where you clear them from the phone.",
    },
    faq: [
      ["Why is my WhatsApp taking up so much space?", "Every photo, video and voice note from every chat is saved on your phone, and busy groups pile up fast."],
      ["Does this work with an iPhone?", "iPhone keeps WhatsApp files inside the app. Turn on Save to Photos in WhatsApp, and Stella moves them off with your other photos."],
    ],
    byHand: [
      "Android: plug in, choose File transfer, then open Android, media, com.whatsapp, WhatsApp, Media.",
      "Copy WhatsApp Images, WhatsApp Video and Voice Notes to your computer.",
      "In WhatsApp: Settings, Storage and data, Manage storage, then clear the biggest chats.",
    ],
    related: ["photos-files/find-duplicate-photos", "pc-cleanup/check-free-disk-space", "pc-cleanup/find-large-files-taking-up-space"],
    platforms: ["windows", "mac"],
    lastChecked: "2026-11-24",
  }),
];
