import { CHORE_GUIDES } from "./guides";
import type { ChoreGuide, ChoreStep } from "./types";

export type { ChoreFile, ChoreGuide, ChorePreview, ChoreStep } from "./types";
export { CHORE_GUIDES };

export const LEARN_PATH = "/learn";
export const LEARN_TITLE = "Computer chores, step by step";
export const LEARN_DESCRIPTION =
  "Convert, split, merge, rename and back up files on a Mac or Windows PC: short answers, exact steps, a real sample output for each, or ask Stella (stella.sh).";

/** The /learn hub's chapters, in order. Every chore guide appears in exactly one. */
export const LEARN_GROUPS: { id: string; title: string; ids: string[] }[] = [
  {
    id: "pdfs",
    title: "PDFs.",
    ids: [
      "files-folders/merge-pdf-files",
      "files-folders/extract-pages-from-pdf",
      "files-folders/compress-pdf-under-2mb",
      "files-folders/pdf-to-jpg",
      "files-folders/make-scanned-pdf-searchable",
      "files-folders/rotate-pdf-page",
    ],
  },
  {
    id: "photos",
    title: "Photos and images.",
    ids: [
      "photos-files/convert-heic-to-jpg",
      "photos-files/resize-images-in-bulk",
      "photos-files/remove-exif-data",
      "photos-files/change-image-dpi-to-300",
      "photos-files/convert-svg-to-png",
      "photos-files/convert-animated-webp-to-gif",
    ],
  },
  {
    id: "video",
    title: "Video files.",
    ids: [
      "video/convert-mkv-to-mp4",
      "video/extract-audio-from-mp4",
      "video/trim-video-without-reencoding",
      "video/join-mp4-without-reencoding",
      "video/burn-subtitles-into-video",
      "video/convert-hdr-video-to-sdr",
    ],
  },
  {
    id: "audio",
    title: "Audio files.",
    ids: [
      "audio/convert-m4a-to-mp3",
      "audio/transcribe-audio-with-timestamps",
      "audio/split-audio-into-equal-parts",
      "audio/join-audio-with-crossfade",
      "audio/match-voice-volume-across-recordings",
    ],
  },
  {
    id: "data",
    title: "Spreadsheets, contacts and mail.",
    ids: [
      "money-household/bank-statement-pdf-to-csv",
      "files-folders/combine-csv-files-into-one",
      "files-folders/keep-leading-zeros-in-csv",
      "contacts-calendar-email/convert-vcf-to-csv",
      "chats-data-exports/convert-mbox-to-eml",
      "chats-data-exports/export-chrome-bookmarks-to-csv",
    ],
  },
  {
    id: "storage",
    title: "Files and storage.",
    ids: [
      "pc-cleanup/check-free-disk-space",
      "pc-cleanup/find-large-files-taking-up-space",
      "photos-files/find-duplicate-photos",
      "photos-files/rename-photos-by-date-taken",
      "files-folders/restore-files-from-trash",
      "files-folders/extract-multiple-zip-files-at-once",
    ],
  },
  {
    id: "youtube-podcasts",
    title: "YouTube and podcast backups.",
    ids: [
      "downloads/download-youtube-subtitles-as-srt",
      "downloads/export-youtube-playlist-to-csv",
      "downloads/archive-your-youtube-uploads",
      "downloads/export-podcast-subscriptions-opml",
    ],
  },
];

export const choreId = (chore: ChoreGuide) => `${chore.niche}/${chore.slug}`;
export const chorePath = (chore: ChoreGuide) => `/how/${choreId(chore)}`;

const BY_ID = new Map(CHORE_GUIDES.map((chore) => [choreId(chore), chore]));
export const getChoreById = (id: string) => BY_ID.get(id);
export const getChore = (niche: string, slug: string) => BY_ID.get(`${niche}/${slug}`);

/** Steps for one computer: its own steps, then the shared ones, numbered as one list. */
export const choreSteps = (chore: ChoreGuide, os: "mac" | "windows"): ChoreStep[] => [...chore[os], ...chore.common];

export const formatBytes = (bytes: number) =>
  bytes < 1000 ? `${bytes} bytes` : bytes < 1_000_000 ? `${Math.round(bytes / 100) / 10} KB` : `${Math.round(bytes / 100_000) / 10} MB`;

/** A short readable label for a source link: the site, plus the page when the site alone says too little. */
export function sourceLabel(href: string): string {
  const url = new URL(href);
  const host = url.hostname.replace(/^www\./, "");
  const file = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
  if (/\.(jar|zip|exe|msi|dmg|pkg|appimage)$/i.test(file)) return `${host}: ${decodeURIComponent(file)} (download)`;
  const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (host === "github.com" && segments.length >= 2) {
    const rest = segments.slice(2);
    const kind = rest[0] === "releases" ? "release " : rest[0] === "tree" || rest[0] === "blob" ? "source " : "";
    return `github.com/${segments[0]}/${segments[1]}${rest.length ? ` (${kind}${rest.at(-1)})` : ""}`;
  }
  const path = decodeURIComponent(url.pathname.replace(/\/+$/, ""));
  const tail = path.length > 1 ? path.split("/").filter(Boolean).slice(-2).join("/") : "";
  return tail ? `${host}/${tail.length > 48 ? `…${tail.slice(-46)}` : tail}` : host;
}

/** Plain text of a step, for JSON-LD and Markdown-free places. */
export const plainStep = (text: string) => text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");