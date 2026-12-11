import { openSignInDialogFrom } from "./sign-in-from";

let pending: (() => void) | null = null;

export const signInThen = (action: () => void): void => {
  pending = action;
  openSignInDialogFrom("capability");
};

export const runAfterSignIn = (): void => {
  const action = pending;
  pending = null;
  action?.();
};

export const dropAfterSignIn = (): void => {
  pending = null;
};
