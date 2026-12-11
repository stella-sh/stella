export type AccountCalls = {
  "account.reset": { args: Record<string, never>; result: null };
};

export type AccountResetStatus = { resetting: boolean };

export type AccountViews = {
  "account.resetStatus": { args: Record<string, never>; result: AccountResetStatus };
};
