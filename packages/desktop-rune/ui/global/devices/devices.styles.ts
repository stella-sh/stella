import { sheet, look, fontSize } from "../../theme";

export const useDevicesStyles = sheet((c) => ({
  shortBlock: { align: "center", gap: 4 },
  shortCode: { ...look(fontSize["4xl"], 600), mono: true, tracking: 3, color: c.textStrong, textAlign: "center" },
}));
