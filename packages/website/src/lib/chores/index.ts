import { CHORE_GUIDES } from "./guides";
import type { ChoreGuide, ChoreStep } from "./types";

export type { ChoreFile, ChoreGuide, ChorePreview, ChoreStep } from "./types";
export { CHORE_GUIDES };

export const LEARN_PATH = "/learn";
export const LEARN_TITLE = "Computer chores, step by step";
export const LEARN_DESCRIPTION =
  "Convert, trim, split, join and back up files on a Mac or Windows PC: short answers, exact steps, a real sample output for each, or ask Stella (stella.sh).";

/** The /learn hub's chapters, in order. Every chore guide appears in exactly one. */
export const LEARN_GROUPS: { id: string; title: string; ids: string[] }[] = [
  {
    id: "photos",
    title: "Photos and images.",
    ids: [
      "photos-files/convert-heic-to-jpg",
      "photos-files/convert-animated-webp-to-gif",
      "photos-files/find-duplicate-photos",
    ],
  },
  {
    id: "video",
    title: "Video files.",
    ids: [
      "video/extract-audio-from-mp4",
      "video/trim-video-without-reencoding",
      "video/join-mp4-without-reencoding",
      "video/convert-hdr-video-to-sdr",
    ],
  },
  {
    id: "audio",
    title: "Audio files.",
    ids: [
      "audio/transcribe-audio-with-timestamps",
      "audio/split-audio-into-equal-parts",
      "audio/join-audio-with-crossfade",
      "audio/match-voice-volume-across-recordings",
    ],
  },
  {
    id: "files",
    title: "Zips and contacts.",
    ids: [
      "files-folders/extract-multiple-zip-files-at-once",
      "contacts-calendar-email/convert-vcf-to-csv",
    ],
  },
  {
    id: "youtube",
    title: "YouTube backups.",
    ids: [
      "downloads/export-youtube-playlist-to-csv",
      "downloads/archive-your-youtube-uploads",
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