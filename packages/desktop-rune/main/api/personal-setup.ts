import type { PersonalSetupEngine } from "@stella/contracts/personal-setup";
import { PersonalSetupService } from "../services/personal-setup/personal-setup-service.js";

type Runner = ConstructorParameters<
  typeof PersonalSetupService
>[0]["getRunner"];

const ENGINES = new Set<PersonalSetupEngine>(["claude", "chatgpt", "gemini"]);

export const createPersonalSetupApi = (options: {
  getStellaDataDir: () => string | null;
  getRunner: Runner;
}) => {
  const service = new PersonalSetupService(options);
  return {
    personalSetup: {
      status: () => service.status(),
      look: () => service.look(),
      suggest: (payload: {
        engine: PersonalSetupEngine;
        language: string;
        lookIds: string[];
      }) => {
        if (!ENGINES.has(payload?.engine)) throw new Error("Unknown AI.");
        return service.run({
          engine: payload.engine,
          language:
            typeof payload.language === "string"
              ? payload.language.slice(0, 40)
              : "English",
          lookIds: Array.isArray(payload.lookIds)
            ? payload.lookIds
                .filter((id): id is string => typeof id === "string")
                .slice(0, 20)
            : [],
        });
      },
      resume: async () => (await service.resume()) ?? null,
      cancel: () => service.cancel(),
      removeLine: (payload: { line: string }) => service.removeLine(payload),
      undo: () => service.undo(),
      setVoice: (payload: { text: string | null }) => service.setVoice(payload),
    },
  };
};
