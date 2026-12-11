import { promises as fs } from "node:fs";
import path from "node:path";

const listInstalledThemes = async (stellaDataDir: string) => {
  const themesDir = path.join(stellaDataDir, "themes");
  try {
    const files = await fs.readdir(themesDir);
    const themes: unknown[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = await fs.readFile(path.join(themesDir, file), "utf-8");
        themes.push(JSON.parse(raw) as unknown);
      } catch {}
    }
    return themes;
  } catch {
    return [];
  }
};

export const createThemeApi = (options: {
  getStellaDataDir: () => string | null;
}) => ({
  theme: {
    listInstalled: async (): Promise<unknown[]> => {
      const stellaDataDir = options.getStellaDataDir();
      return stellaDataDir ? await listInstalledThemes(stellaDataDir) : [];
    },
  },
});
