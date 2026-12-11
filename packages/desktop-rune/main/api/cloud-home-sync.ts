import { scanOwnedLocalCloudHome } from "../services/cloud-home-local-import.js";
import {
  confirmLocalCloudHomeImportOwnership,
  getLocalCloudHomeImportOwnership,
} from "../services/cloud-home-import-owner.js";

export type CloudHomeSyncApiOptions = {
  getStellaDataDir: () => string | null;
};

export const createCloudHomeSyncApi = (options: CloudHomeSyncApiOptions) => {
  const stellaDataDirFor = () => {
    const stellaDataDir = options.getStellaDataDir();
    if (!stellaDataDir) {
      throw new Error("Stella data is not ready for Cloud Home import.");
    }
    return stellaDataDir;
  };
  return {
    cloudHome: {
      scanLocal: async (accountScope: string) =>
        await scanOwnedLocalCloudHome(stellaDataDirFor(), accountScope),
      getImportOwnership: async (accountScope: string) =>
        await getLocalCloudHomeImportOwnership(stellaDataDirFor(), accountScope),
      confirmImportOwnership: async (accountScope: string) =>
        await confirmLocalCloudHomeImportOwnership(stellaDataDirFor(), accountScope),
    },
  };
};
