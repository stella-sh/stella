export type ChoreStep = { text: string; code?: string };

export type ChoreFile = { name: string; href: string; bytes: number; kind: string };

export type ChorePreview =
  | { kind: "image"; src: string; width: number; height: number; alt: string; page?: number; frame?: boolean; inside?: string }
  | { kind: "text"; name: string; text: string; log?: boolean; sheet?: boolean }
  | { kind: "audio"; src: string; name: string }
  | { kind: "list"; name: string; items: { name: string; bytes: number }[] };

/** A step-by-step chore guide: the manual answer for Mac and Windows, a real sample output, and the one-line Stella way. */
export type ChoreGuide = {
  slug: string;
  niche: string;
  title: string;
  description: string;
  answer: string;
  mac: ChoreStep[];
  windows: ChoreStep[];
  /** Steps that follow the Mac or Windows ones, the same on both. */
  common: ChoreStep[];
  prompt: string;
  proof: { text: string; files: ChoreFile[]; previews: ChorePreview[] };
  related: string[];
  sources: string[];
  searchPhrases: string[];
  lastChecked: string;
};