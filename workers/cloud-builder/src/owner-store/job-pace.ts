/**
 * Pace of the storage jobs that page through an account in `waitUntil`.
 *
 * The owner alarm guard counts a job as moving on only by the rows it writes while the alarm waits for it. A job
 * that works in `waitUntil`, or waits for another one that does, looks idle: asking to run again within 2 s, over
 * and over, gets it backed off. Such a job does a slice of pages in one run and asks for its next run here. Jobs
 * the alarm does wait for (account purge, Drive) need none of this; pacing them only makes them slower.
 */
export const JOB_STEP_MS = 2_500;
export const JOB_SLICE_MS = 4_000;
const SLICE_PAGES = 64;
/** A real input window between pages, also when the Worker and R2 are in the same place. */
const PAGE_GAP_MS = 20;

/** Runs `page` until it says there is no more, `stop` says to yield, or the slice is spent. Returns whether more is left. */
export const runSlice = async (page: () => Promise<boolean>, stop: () => boolean): Promise<boolean> => {
  const started = Date.now();
  for (let pages = 1; ; pages++) {
    if (!(await page())) return false;
    if (pages >= SLICE_PAGES || Date.now() - started >= JOB_SLICE_MS) return true;
    await scheduler.wait(PAGE_GAP_MS);
    if (stop()) return true;
  }
};

/** An account deletion spends seconds checking other stores on every pass, so one pass erases page after page for as long
 * as each gets somewhere. One page a pass took hours for an account with millions of rows. */
export const purgeSlice = async <T extends { pending: boolean; progressed?: boolean }>(page: () => Promise<T>): Promise<T> => {
  const started = Date.now();
  for (let progressed = false; ; ) {
    const result = await page();
    progressed ||= !!result.progressed;
    if (!result.pending || !result.progressed || Date.now() - started >= JOB_SLICE_MS) return { ...result, progressed };
    await scheduler.wait(PAGE_GAP_MS);
  }
};
