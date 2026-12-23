import { useCallback, useState } from "react";
import {
  deviceFileUnavailableText,
  type DeviceFileSource,
} from "@stella/contracts/device-files";
import { translateNow } from "@/shared/i18n";

export type LocalMediaNoun = "video" | "audio file";

const filenameOf = (filePath: string): string =>
  filePath.split(/[\\/]/).pop() ?? filePath;

export const localMediaFailureMessage = (
  source: DeviceFileSource | null,
  filePath: string,
  noun: LocalMediaNoun,
): string =>
  !source ||
  source.kind === "local" ||
  source.kind === "drive" ||
  source.kind === "device"
    ? translateNow("shell.display.media.couldntPlay", { name: filenameOf(filePath) })
    : deviceFileUnavailableText(source, filePath, translateNow, noun);

const explainLocalMediaFailure = async (
  filePath: string,
  noun: LocalMediaNoun,
): Promise<string> => {
  const describe = window.desktop?.display?.mediaSource;
  const source = describe ? await describe(filePath).catch(() => null) : null;
  return localMediaFailureMessage(source, filePath, noun);
};

export const useLocalMediaFailure = (filePath: string, noun: LocalMediaNoun) => {
  const [failure, setFailure] = useState<{ filePath: string; message: string } | null>(
    null,
  );
  /** `known`: the reason in words, when the player already has it; otherwise it is looked up. */
  const onError = useCallback((known?: string | null) => {
    if (known) return setFailure({ filePath, message: known });
    void explainLocalMediaFailure(filePath, noun).then((message) => {
      setFailure({ filePath, message });
    });
  }, [filePath, noun]);
  return {
    failure: failure?.filePath === filePath ? failure.message : null,
    onError,
  };
};
