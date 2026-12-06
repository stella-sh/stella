import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import type { UiMode, UiState } from "@/shared/contracts/ui";
import { getDesktopApi } from "@/platform/desktop/api";

type UiStateContextValue = {
  state: UiState;
  setMode: (mode: UiMode) => void;
  setConversationId: (id: string | null) => void;
  updateState: (partial: Partial<UiState>) => void;
};

const defaultState: UiState = {
  mode: "chat",
  conversationId: null,
  isVoiceRtcActive: false,
};

const UiStateContext = createContext<UiStateContextValue | null>(null);

const isSameUiState = (a: UiState, b: UiState): boolean =>
  a.mode === b.mode &&
  a.conversationId === b.conversationId &&
  a.isVoiceRtcActive === b.isVoiceRtcActive;

const peekMainUiState = (): UiState | null => {
  try {
    return getDesktopApi()?.ui.peekState?.() ?? null;
  } catch {
    return null;
  }
};

export const UiStateProvider = ({ children }: { children: ReactNode }) => {
  const [initial] = useState(peekMainUiState);
  const [state, setState] = useState<UiState>(initial ?? defaultState);
  const hasHydratedFromMainRef = useRef(initial !== null);
  const pendingLocalStateRef = useRef<Partial<UiState>>({});

  const applyHydratedState = useCallback((nextState: UiState) => {
    if (hasHydratedFromMainRef.current) {
      return;
    }

    hasHydratedFromMainRef.current = true;
    const pendingLocalState = pendingLocalStateRef.current;
    pendingLocalStateRef.current = {};
    const hydrated = { ...nextState, ...pendingLocalState };
    setState((prev) => (isSameUiState(prev, hydrated) ? prev : hydrated));
  }, []);

  useEffect(() => {
    const api = getDesktopApi();
    if (!api) {
      return;
    }

    const adoptMainState = (nextState: UiState) => {
      hasHydratedFromMainRef.current = true;
      pendingLocalStateRef.current = {};
      setState((prev) =>
        isSameUiState(prev, nextState) ? prev : { ...nextState },
      );
    };
    const unsubscribe = api.ui.onState(adoptMainState);
    const current = peekMainUiState();
    if (current) {
      adoptMainState(current);
    } else {
      void api.ui
        .getState()
        .then(applyHydratedState)
        .catch(() => {
          applyHydratedState(defaultState);
        });
    }

    return () => {
      unsubscribe();
    };
  }, [applyHydratedState]);

  const updateState = useCallback((partial: Partial<UiState>) => {
    setState((prev) => {
      const next = { ...prev, ...partial };
      return isSameUiState(prev, next) ? prev : next;
    });
    if (!hasHydratedFromMainRef.current) {
      pendingLocalStateRef.current = {
        ...pendingLocalStateRef.current,
        ...partial,
      };
    }
    const api = getDesktopApi();
    if (api) {
      void api.ui.setState(partial);
    }
  }, []);

  const setMode = useCallback(
    (mode: UiMode) => {
      updateState({ mode });
    },
    [updateState],
  );

  const setConversationId = useCallback(
    (conversationId: string | null) => {
      updateState({ conversationId });
    },
    [updateState],
  );

  const value = useMemo<UiStateContextValue>(
    () => ({
      state,
      setMode,
      setConversationId,
      updateState,
    }),
    [state, setMode, setConversationId, updateState],
  );

  return (
    <UiStateContext.Provider value={value}>{children}</UiStateContext.Provider>
  );
};

export const useUiState = () => {
  const context = useContext(UiStateContext);
  if (!context) {
    throw new Error("useUiState must be used within UiStateProvider");
  }
  return context;
};

export const useOptionalUiState = () => useContext(UiStateContext);
