import { isBackgroundUpkeepAnswer, type BackgroundUpkeepAnswer } from "@stella/contracts/upkeep";
import {
  getBackgroundUpkeep,
  getBackgroundUpkeepOwner,
  setBackgroundUpkeep,
} from "@stella/node-shared/preferences/local-preferences";
import { subscribe } from "./define.js";
import { upkeepChoiceChanged } from "./events.js";

export type UpkeepApiOptions = {
  getStellaDataDir: () => string | null | undefined;
  getRunner: () => { resumeUpkeep(): Promise<void> } | null | undefined;
  changed: () => void;
};

export const createUpkeepApi = (options: UpkeepApiOptions) => ({
  upkeep: {
    getChoice: () => {
      const dir = options.getStellaDataDir();
      return dir
        ? { choice: getBackgroundUpkeep(dir), owner: getBackgroundUpkeepOwner(dir) }
        : { choice: null, owner: null };
    },
    setChoice: (choice: BackgroundUpkeepAnswer | null, owner: string | null) => {
      if (choice !== null && !isBackgroundUpkeepAnswer(choice)) throw new Error("Upkeep is turned on or off.");
      const dir = options.getStellaDataDir();
      if (!dir) throw new Error("Stella's data folder isn't ready yet.");
      const before = { choice: getBackgroundUpkeep(dir), owner: getBackgroundUpkeepOwner(dir) };
      const stored = setBackgroundUpkeep(dir, choice, { owner: typeof owner === "string" && owner ? owner : null });
      const after = { choice: stored, owner: getBackgroundUpkeepOwner(dir) };
      if (after.choice !== before.choice || after.owner !== before.owner) options.changed();
      void options.getRunner()?.resumeUpkeep().catch(() => undefined);
      return after;
    },
    onChoiceChanged: subscribe(upkeepChoiceChanged),
  },
});
