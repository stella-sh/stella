const RELEASES = "https://dl.stella.sh/";
/** The same bucket's own public address (DEPLOY.md, Releases domain); the launchers know it too (launcher/supervisor/src/config.rs). */
const OTHER = "https://pub-a319aaada8144dc9be5a83625033769c.r2.dev/";
const ANSWER_MS = 10_000;

/** The address that answered last: a computer that can't reach dl.stella.sh doesn't wait for it each time. */
let otherFirst = false;

/**
 * fetch() for a release file. Some networks cut off dl.stella.sh while the rest of the internet works; the same files
 * answer at the bucket's own address, so that one is asked when the first gives no answer. What comes back is checked
 * by the callers just the same: the release's signature, or a sha256 it signs.
 */
export const releaseFetch = async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
  const asked = String(url);
  if (!asked.startsWith(RELEASES)) return await fetch(asked, init);
  const addresses = [asked, OTHER + asked.slice(RELEASES.length)];
  if (otherFirst) addresses.reverse();
  const first = new AbortController();
  const slow = setTimeout(() => first.abort(new Error("no answer")), ANSWER_MS);
  try {
    const response = await fetch(addresses[0]!, { ...init, signal: init.signal ? AbortSignal.any([init.signal, first.signal]) : first.signal });
    // A filter's refusal: the bucket itself says 404 for a file it doesn't have.
    if (response.status !== 403 && response.status !== 451) return response;
    await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    if (init.signal?.aborted) throw error;
  } finally {
    clearTimeout(slow);
  }
  const response = await fetch(addresses[1]!, init);
  otherFirst = addresses[1] !== asked;
  return response;
};
