import type { Complete } from './brain.js';
import type { Point } from './commands.js';

/**
 * Where something is in the window's picture, and what is written on it. Asked on its own: the same model that
 * misplaces things while it is planning gets them right when the place is the only question.
 */
export async function locate(complete: Complete, what: string, picture: string, signal: AbortSignal): Promise<{ at: Point; words: string } | null> {
  const text = `Where is the centre of ${what} in this picture? Answer only "x y", each 0-1000: x across the width, y down the height, then any words written on it. Answer "none" if it isn't there.`;
  let answer = '';
  for await (const piece of complete([{ role: 'user', text, picture }], signal)) answer += piece;
  const found = /^\D{0,3}(\d+(?:\.\d+)?)[ ,]+(\d+(?:\.\d+)?)(.*)$/su.exec(answer.trim());
  const x = Number(found?.[1]);
  const y = Number(found?.[2]);
  return found && x <= 1000 && y <= 1000 ? { at: { x, y }, words: found[3]!.replace(/["\s]+/gu, ' ').trim() } : null;
}
