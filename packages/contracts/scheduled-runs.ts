/**
 * A scheduled run (one a schedule started, which owes nobody a report unless its starter messages it)
 * keeps that fact wherever it runs: the computer or cloud that holds it tells Stella's cloud when it
 * registers or hands it off, the cloud keeps it on the agent's thread, and every run of that thread it
 * dispatches carries it, so the device or container running it next records it too.
 *
 * Requests send `scheduled` only for scheduled runs. A cloud from before the field refuses it ("scheduled
 * is not allowed"), and then the same request goes again without it: the run carries on as before.
 */
export const sendScheduledField = async <A extends { scheduled?: true }, R>(args: A, call: (args: A) => Promise<R>): Promise<R> => {
  try {
    return await call(args);
  } catch (error) {
    if (args.scheduled !== true || !/\bscheduled is not allowed\b/u.test(error instanceof Error ? error.message : String(error))) throw error;
    const { scheduled: _scheduled, ...rest } = args;
    return await call(rest as A);
  }
};