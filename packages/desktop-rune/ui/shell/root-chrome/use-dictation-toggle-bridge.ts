import { useEffect } from "react";
import {
  DEFAULT_DICTATION_SCOPE,
  DICTATION_TOGGLE_EVENT,
  type DictationToggleEventDetail,
} from "@/features/dictation/hooks/use-dictation";

type DictationApi = NonNullable<Window["desktop"]>["dictation"];

/** Hands the host's dictation shortcut toggles for a window to that window's composers. */
export function useDictationToggleBridge({
  api,
  scope = DEFAULT_DICTATION_SCOPE,
}: { api?: DictationApi; scope?: string } = {}): void {
  useEffect(() => {
    const dictation = api ?? window.desktop?.dictation;
    return dictation?.onToggle((payload) => {
      window.dispatchEvent(
        new CustomEvent<DictationToggleEventDetail>(DICTATION_TOGGLE_EVENT, {
          detail: { ...payload, scope },
        }),
      );
    });
  }, [api, scope]);
}
