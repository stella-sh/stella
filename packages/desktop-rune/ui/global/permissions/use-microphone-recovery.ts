import { useCallback, useState } from "react";

type UseMicrophoneRecoveryOptions = {
  onError?: (error: unknown) => void;
};

export const useMicrophoneRecovery = ({
  onError,
}: UseMicrophoneRecoveryOptions = {}) => {
  const [isResetting, setIsResetting] = useState(false);

  const openSettings = useCallback(() => {
    void window.desktop?.system.openPermissionSettings?.("microphone");
  }, []);

  const resetAndRestart = useCallback(async () => {
    setIsResetting(true);
    try {
      const resetResult =
        await window.desktop?.system.resetMicrophonePermission?.();
      if (!resetResult?.ok) {
        setIsResetting(false);
        return;
      }
      const restartResult = await window.desktop?.system.restart?.();
      if (!restartResult?.ok) {
        setIsResetting(false);
      }
    } catch (error) {
      setIsResetting(false);
      onError?.(error);
    }
  }, [onError]);

  return {
    isResetting,
    openSettings,
    resetAndRestart,
  };
};
