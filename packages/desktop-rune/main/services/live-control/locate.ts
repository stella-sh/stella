import type { Complete } from './brain.js';
import type { Point } from './commands.js';

/**
 * Where something is in the window's picture, and what is written on it. Asked on its own: the same model that
 * misplaces things while it is planning gets them right when the place is the only question.
 */
export async function locate(complete: Complete, what: string, picture: string, signal: AbortSignal): Promise<{ at: Point; words: string } | null> {
  const text = `Where is the centre of ${what} in this picture? Answer on one line: x y words. x is 0-1000 across the width, y is 0-1000 down the height, words is any text written on it. Only if nothing like it is in the picture, answer none.`;
  let answer = '';
  // Now and then it comes back with nothing at all, which says nothing about the picture.
  for (let tries = 0; !answer.trim() && tries < 2; tries++) {
    for await (const piece of complete([{ role: 'user', text, picture }], signal)) answer += piece;
  }
  const found = /^\D{0,3}(\d+(?:\.\d+)?)[ ,]+(\d+(?:\.\d+)?)(.*)$/su.exec(answer.trim());
  const x = Number(found?.[1]);
  const y = Number(found?.[2]);
  return found && x <= 1000 && y <= 1000 ? { at: { x, y }, words: found[3]!.replace(/["\s]+/gu, ' ').trim() } : null;
}
