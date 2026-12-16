import { font, fontSize, look, sheet } from "../../theme";

export const useConnectDialog = sheet((c) => ({
  connectBody: { pt: 4, pb: 28, px: 24, align: "center", gap: 20 },
  connectNote: { ...look(fontSize.base, font.sansWeight, { lh: 1.45, family: "sans" }), color: c.textWeak, textAlign: "center" },
}));
