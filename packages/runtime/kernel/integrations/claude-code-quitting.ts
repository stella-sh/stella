let quitting = false;
let resumed: { promise: Promise<void>; resolve: () => void } | undefined;

export const markClaudeCodeQuitting = (): void => {
  quitting = true;
};

export const clearClaudeCodeQuitting = (): void => {
  quitting = false;
  const held = resumed;
  resumed = undefined;
  held?.resolve();
};

export const claudeCodeQuitting = (): boolean => quitting;

export const claudeCodeResumed = (): Promise<void> => {
  if (!quitting) return Promise.resolve();
  if (!resumed) {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    resumed = { promise, resolve };
  }
  return resumed.promise;
};
