/**
 * A `<vector>` path, as the looks' plain drawing code (no components) builds it. Named here rather
 * than imported from `../rune` so the website can draw the same art without loading the host's
 * types; every `<vector paths>` that receives one checks it against the host's own type.
 */
export type VectorPath = {
  d: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  cap?: "round" | "butt";
  opacity?: number;
  evenOdd?: boolean;
};