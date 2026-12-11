import type { SignInFrom } from "@stella/contracts/telemetry/anonymous-counts";

let from: SignInFrom = "other";

export const noteSignInFrom = (where: SignInFrom): void => {
  from = where;
};

export const takeSignInFrom = (): SignInFrom => {
  const where = from;
  from = "other";
  return where;
};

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
