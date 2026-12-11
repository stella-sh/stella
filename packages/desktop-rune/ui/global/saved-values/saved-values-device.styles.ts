import { sheet, look, fontSize } from "../../theme";

export const useSavedValuesDevice = sheet((c) => ({
  savedValuesDeviceCode: { ...look(fontSize["4xl"], 600, { em: 0.08 }), pt: 8, pb: 4, textAlign: "center", color: c.textStrong },
}));
