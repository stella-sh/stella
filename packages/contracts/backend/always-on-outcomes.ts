export type AlwaysOnOutcomeNote =
  | { event: "appOpened"; id: string }
  | { event: "draftApplied"; draft: string; sha: string }
  | { event: "draftUndone"; sha: string };

export type AlwaysOnOutcomeCalls = {
  "alwaysOn.noteOutcome": {
    args: AlwaysOnOutcomeNote;
    result: { recorded: boolean };
  };
};