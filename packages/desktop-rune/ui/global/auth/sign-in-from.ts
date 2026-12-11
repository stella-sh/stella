import type { SignInFrom } from "@stella/contracts/telemetry/anonymous-counts";

// Where the sign-in dialog was last asked for, for the anonymous `signin_started` count.
let from: SignInFrom = "other";

/** Notes where the next sign-in dialog is asked for (a dialog shown some other way counts as "other"). */
export const noteSignInFrom = (where: SignInFrom): void => {
  from = where;
};

/** Where the sign-in dialog being shown was asked for; the next one starts from "other" again. */
export const takeSignInFrom = (): SignInFrom => {
  const where = from;
  from = "other";
  return where;
};

/** Shows the sign-in dialog (the route's `?dialog=auth`), noting where it was asked for. */
export const openSignInDialogFrom = (where: SignInFrom): void => {
  noteSignInFrom(where);
  void import("@/app/route-store").then(({ router }) => {
    void router.navigate({
      to: ".",
      search: (prev: { dialog?: "auth" | "connect" }) => ({
        ...prev,
        dialog: "auth" as const,
      }),
    });
  });
};
