/**
 * The Music app's genres: what each one asks BlueMetal for. Every song of a genre picks one of its
 * moods at random, so a station keeps moving instead of repeating one prompt. The user's steer, when
 * there is one, rides on top and wins over the genre's defaults (vocals included).
 */

export const MUSIC_GENRES = [
  "lofi",
  "ambient",
  "jazz",
  "electronic",
  "hiphop",
  "pop",
  "rock",
  "rnb",
  "classical",
  "synthwave",
  "acoustic",
  "cinematic",
] as const;

export type MusicGenre = (typeof MUSIC_GENRES)[number];

export const isMusicGenre = (value: unknown): value is MusicGenre =>
  typeof value === "string" && (MUSIC_GENRES as readonly string[]).includes(value);

type GenreSpec = { base: string; vocals: boolean; moods: readonly string[] };

const GENRES: Record<MusicGenre, GenreSpec> = {
  lofi: {
    base: "Lo-fi hip hop beat",
    vocals: false,
    moods: [
      "dusty boom-bap drums, warm Rhodes chords, vinyl crackle, 78 BPM",
      "mellow jazzy guitar loop, soft kick, tape hiss, rainy-window mood, 72 BPM",
      "hazy piano samples, brushed snare, deep sub bass, late-night study mood, 80 BPM",
      "muted trumpet phrases, lazy swing, warm low end, Sunday morning mood, 75 BPM",
    ],
  },
  ambient: {
    base: "Ambient",
    vocals: false,
    moods: [
      "slow evolving synth pads, distant piano, wide reverb, weightless",
      "drifting textures, soft drones, field-recording rain, calm and spacious",
      "glassy bells, warm analog swells, slow breathing pulse, deep focus",
      "shimmering guitar ambience, gentle tape echo, sunrise mood",
    ],
  },
  jazz: {
    base: "Jazz",
    vocals: false,
    moods: [
      "smoky piano trio, walking upright bass, brushed drums, medium swing",
      "cool tenor saxophone over a relaxed quartet, late-night club",
      "bossa nova guitar and flute, soft percussion, sunny and light",
      "modal jazz, muted trumpet, spacious piano voicings, rainy evening",
    ],
  },
  electronic: {
    base: "Electronic",
    vocals: false,
    moods: [
      "melodic deep house, warm chords, steady four-on-the-floor, 122 BPM",
      "driving techno, hypnotic arpeggio, rolling bass, 128 BPM",
      "downtempo electronica, glitchy percussion, lush pads, 95 BPM",
      "bright future garage, chopped vocal textures, shuffled drums, 132 BPM",
    ],
  },
  hiphop: {
    base: "Hip hop",
    vocals: true,
    moods: [
      "confident rap verse over hard-hitting boom-bap drums and a soul sample",
      "laid-back West Coast groove, smooth synth lead, head-nodding bounce",
      "modern trap beat, rolling hi-hats, 808 bass, melodic hook",
      "jazzy conscious hip hop, live bass, warm horns, storytelling verses",
    ],
  },
  pop: {
    base: "Pop",
    vocals: true,
    moods: [
      "upbeat synth-pop, bright chorus, female vocal, 118 BPM",
      "heartfelt piano ballad, intimate male vocal, big final chorus",
      "summery indie pop, jangly guitars, catchy hook, 112 BPM",
      "dance-pop anthem, punchy drums, soaring chorus, 124 BPM",
    ],
  },
  rock: {
    base: "Rock",
    vocals: true,
    moods: [
      "driving indie rock, jangly guitars, energetic drums, anthemic chorus",
      "classic rock, crunchy riffs, gritty vocal, big guitar solo",
      "alternative rock, moody verses, loud cathartic chorus",
      "garage rock, raw fuzz guitars, fast and loose, shouted hooks",
    ],
  },
  rnb: {
    base: "R&B",
    vocals: true,
    moods: [
      "smooth contemporary R&B, silky vocal, lush chords, slow groove",
      "neo-soul, warm Rhodes, live bass, laid-back drums, soulful vocal",
      "90s-style R&B, sultry vocal harmonies, swung beat",
      "alt R&B, airy vocal, minimal 808s, late-night atmosphere",
    ],
  },
  classical: {
    base: "Classical",
    vocals: false,
    moods: [
      "solo piano nocturne, expressive and tender, Romantic era",
      "string quartet, graceful and flowing, chamber music",
      "full orchestra, sweeping strings and horns, uplifting",
      "minimalist piano and strings, repeating patterns, contemplative",
    ],
  },
  synthwave: {
    base: "Synthwave",
    vocals: false,
    moods: [
      "retro 80s synthwave, gated drums, pulsing bass, neon night drive, 100 BPM",
      "dreamy outrun, lush pads, soaring lead synth, 96 BPM",
      "darker synthwave, driving arpeggios, cinematic tension, 110 BPM",
      "chill retrowave, warm analog chords, slow sunset cruise, 88 BPM",
    ],
  },
  acoustic: {
    base: "Acoustic",
    vocals: true,
    moods: [
      "warm folk song, fingerpicked guitar, gentle vocal, campfire mood",
      "singer-songwriter, acoustic guitar and soft piano, honest lyrics",
      "upbeat acoustic pop, hand claps, bright strumming, sing-along chorus",
      "indie folk, banjo and mandolin, stomping kick, harmonies",
    ],
  },
  cinematic: {
    base: "Cinematic score",
    vocals: false,
    moods: [
      "epic orchestral build, choir textures, thundering percussion",
      "emotional film score, solo cello and piano, slow swell",
      "adventurous orchestral theme, bold brass, sweeping strings",
      "dark tense score, pulsing synths, low strings, suspense",
    ],
  },
};

const VOCALS_ASKED = /\b(vocals?|voice|sing(?:s|ing|er)?|lyrics?|rap(?:s|ping)?|choir|duet)\b/i;
const INSTRUMENTAL_ASKED = /\b(instrumental|no (?:vocals?|voice|singing|lyrics))\b/i;

const STEER_LEAD = "Direction from the listener, which wins over the rest: ";

/** What BlueMetal is asked for: the genre, one of its moods, and the user's steer on top. */
export const musicPrompt = (genre: MusicGenre, steer: string, pick: number = Math.random()): string => {
  const spec = GENRES[genre];
  const mood = spec.moods[Math.floor(pick * spec.moods.length) % spec.moods.length]!;
  const hint = steer.trim().slice(0, 300);
  const instrumental = INSTRUMENTAL_ASKED.test(hint) || (!spec.vocals && !VOCALS_ASKED.test(hint));
  return [
    `${spec.base}: ${mood}.`,
    hint ? `${STEER_LEAD}${hint}.` : "",
    instrumental ? "Instrumental, no vocals." : "",
  ]
    .filter(Boolean)
    .join(" ");
};


/**
 * Reads a song's genre and steer back from the prompt `musicPrompt` made for it, so songs listed by
 * the server (made on another device, or before this one kept a library) show like the rest.
 * Anything not made by the Music app gives null.
 */
export const parseMusicPrompt = (prompt: unknown): { genre: MusicGenre; steer: string } | null => {
  if (typeof prompt !== "string") return null;
  const genre = MUSIC_GENRES.find((id) => prompt.startsWith(`${GENRES[id].base}: `));
  if (!genre) return null;
  const at = prompt.indexOf(STEER_LEAD);
  if (at < 0) return { genre, steer: "" };
  let steer = prompt.slice(at + STEER_LEAD.length);
  if (steer.endsWith(" Instrumental, no vocals.")) steer = steer.slice(0, -" Instrumental, no vocals.".length);
  if (steer.endsWith(".")) steer = steer.slice(0, -1);
  return { genre, steer: steer.trim() };
};
