export type AntigravityStatus = {
  installed: boolean;
  signedIn: boolean;
  models?: string[];
  /** The signed-in login, as a `PlanReading` names it. */
  planAccount?: string;
};

export type AntigravitySignInProgress =
  | { phase: "preparing" }
  | { phase: "code"; loginId: string; url: string };
