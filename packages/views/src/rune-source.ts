/** Only a versioned first line opts a saved view into the Rune sandbox. */
export function isRuneViewSource(source: string): boolean {
  return /^\uFEFF?\/\/ @stella\/rune 1[ \t]*(?:\r?\n|$)/u.test(source);
}
