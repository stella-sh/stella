export type AntigravityStatus = {
  installed: boolean;
  signedIn: boolean;
  models?: string[];
  /** The signed-in login, as a `PlanReading` names it. */
  planAccount?: string;
  /** Google holds the account until it is verified on this page. */
  verifyUrl?: string;
};

export type AntigravitySignInProgress =
  | { phase: "preparing" }
  | { phase: "code"; loginId: string; url: string };
