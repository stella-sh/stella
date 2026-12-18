/**
 * Cloudflare sometimes can't open a Durable Object's storage: it resets the object and fails the call with this sentence.
 * Nothing was stored, and a relay syncs its storage before it calls a provider, so the same call can be made again on a
 * new stub. Any other error may come from a call that took effect, so it is passed on.
 */
const STORAGE_START_FAILURE = "while starting up Durable Object storage";
const RETRY_DELAYS_MS = [50, 250];

export const callStartedObject = async <T>(object: string, call: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const delayMs = RETRY_DELAYS_MS[attempt];
      if (!message.includes(STORAGE_START_FAILURE)) throw error;
      console.warn(
        JSON.stringify({
          event: "gateway_object_start_failed",
          object,
          attempt: attempt + 1,
          retrying: delayMs !== undefined,
        }),
      );
      if (delayMs === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
};