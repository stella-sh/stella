import type { UserAsk } from "../user-ask.js";

export type UserAskViews = {
  "userAsks.open": {
    args: Record<string, never>;
    result: readonly UserAsk[];
  };
};
