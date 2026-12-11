import type { NativeIntegration } from "@stella/contracts/desktop/desktop-types";
import {
  runIntegrationFlow,
  type IntegrationFlowAuth,
  type IntegrationFlowUi,
} from "../services/integration-flows.js";

export type NativeIntegrationApiOptions = IntegrationFlowUi & IntegrationFlowAuth;

export const createNativeIntegrationApi = (options: NativeIntegrationApiOptions) => {
  const run = <T>(method: string, payload?: unknown) =>
    runIntegrationFlow<T>(
      method,
      options,
      payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {},
    );
  return {
    nativeIntegrations: {
      list: async () => await run<NativeIntegration[]>("listNativeIntegrations"),
      addAccount: async (payload: { id: string }) =>
        await run<NativeIntegration>("addNativeIntegrationAccount", payload),
      setPrimaryAccount: async (payload: { id: string; account: string }) =>
        await run<NativeIntegration>("setPrimaryNativeIntegrationAccount", payload),
      removeAccount: async (payload: { id: string; account: string }) =>
        await run<NativeIntegration>("removeNativeIntegrationAccount", payload),
      enable: async (payload: { id: string }) =>
        await run<NativeIntegration>("enableNativeIntegration", payload),
      disable: async (payload: { id: string }) =>
        await run<NativeIntegration>("disableNativeIntegration", payload),
    },
  };
};
