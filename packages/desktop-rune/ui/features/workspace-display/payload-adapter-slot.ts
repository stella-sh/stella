// The adapter that turns display payloads into tabs (registered by shell/display/payload-to-tab-spec.ts).
// It lives in a module with no imports on purpose: a UI hot swap re-runs every module that imports a changed one, and
// open-payload.ts imports half the app through recently-opened. Kept there, a swap that re-ran open-payload but not the
// module that registers (it registers once, when it first loads) left the slot empty, and every View, App or file
// open failed with "Couldn't open this view." until Stella restarted. A module with no imports only re-runs when its
// own code changes.
let adapter: unknown = null;

export const readPayloadAdapter = <T>(): T | null => adapter as T | null;

export const writePayloadAdapter = <T>(next: T): void => {
  adapter = next;
};
