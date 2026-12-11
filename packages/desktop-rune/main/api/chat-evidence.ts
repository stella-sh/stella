import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  DriveEvidenceSource,
  EvidenceCard,
  EvidenceCardSet,
} from "@stella/contracts/chat-evidence";
import { driveLinkPath, driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import {
  LOCAL_OWNER_DIR,
  LOCAL_OWNER_ENDPOINT_FILE,
  parseLocalOwnerEndpoint,
} from "@stella/contracts/local-owner";
import { createChatEvidenceService } from "../services/chat-evidence-service.js";
import type { PeerDeviceFiles } from "../services/peer-device-files.js";

const REQUEST_PATH_CAP = 40;

type CachedLocalOwnerOrigin = {
  file: string;
  mtimeMs: number;
  origin: string | null;
};

let cachedOrigin: CachedLocalOwnerOrigin | null = null;

/**
 * Where this computer's own store answers on loopback, when no one is signed in: it serves this
 * computer's Drive and, over the device link, the Drives of computers paired to it.
 */
const localOwnerOrigin = async (stellaDataDir: string | null): Promise<string | null> => {
  if (!stellaDataDir) return null;
  const file = path.join(stellaDataDir, LOCAL_OWNER_DIR, LOCAL_OWNER_ENDPOINT_FILE);
  try {
    const stats = await fs.stat(file);
    if (cachedOrigin && cachedOrigin.file === file && cachedOrigin.mtimeMs === stats.mtimeMs) {
      return cachedOrigin.origin;
    }
    const origin = parseLocalOwnerEndpoint(JSON.parse(await fs.readFile(file, "utf8")))?.baseUrl ?? null;
    cachedOrigin = { file, mtimeMs: stats.mtimeMs, origin };
    return origin;
  } catch {
    cachedOrigin = null;
    return null;
  }
};

const driveSourcesFrom = (value: unknown, localOrigin: string | null): DriveEvidenceSource[] => {
  if (!Array.isArray(value)) return [];
  const sources: DriveEvidenceSource[] = [];
  for (const entry of value.slice(0, REQUEST_PATH_CAP)) {
    if (!entry || typeof entry !== "object") continue;
    const file = entry as Record<string, unknown>;
    if (typeof file.drivePath !== "string" || typeof file.url !== "string") continue;
    const drivePath = driveLinkPath(driveLinkTarget(file.drivePath));
    if (!drivePath) continue;
    let url: URL;
    try {
      url = new URL(file.url);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.origin !== localOrigin) continue;
    sources.push({
      drivePath,
      url: url.toString(),
      sizeBytes:
        typeof file.sizeBytes === "number" && Number.isFinite(file.sizeBytes)
          ? Math.max(0, file.sizeBytes)
          : 0,
      contentType: typeof file.contentType === "string" ? file.contentType : "",
      version:
        typeof file.version === "string" && file.version ? file.version : url.pathname,
      // Whose Drive it is in, so the card cache never answers one Drive's file with another's.
      ...(typeof file.scope === "string" && file.scope ? { scope: file.scope } : {}),
    });
  }
  return sources;
};

export const createChatEvidenceApi = (options: {
  getStellaDataDir: () => string | null;
  peerDeviceFiles?: PeerDeviceFiles;
  getActiveConversationId?: () => string | null;
}) => {
  const service = createChatEvidenceService({
    getStellaDataDir: options.getStellaDataDir,
    ...(options.peerDeviceFiles ? { peerDeviceFiles: options.peerDeviceFiles } : {}),
    ...(options.getActiveConversationId
      ? { getActiveConversationId: options.getActiveConversationId }
      : {}),
  });

  return {
    chatEvidence: {
      // `conversationId` names the chat showing the files, for hosts that read some chats' files
      // from elsewhere (a paired computer's, in Rune); main doesn't need it.
      cards: async (
        filePaths: string[],
        _options?: { conversationId?: string | null },
      ): Promise<EvidenceCardSet> => {
        const requested = Array.isArray(filePaths)
          ? filePaths
              .filter((value): value is string => typeof value === "string")
              .map((value) => value.trim())
              .filter((value) => value.length > 0)
              .slice(0, REQUEST_PATH_CAP)
          : [];
        if (requested.length === 0) return { cards: [], overflowCount: 0 };
        return await service.buildCardSet(requested);
      },
      // `_options.generation`: when the renderer's lookup began, for hosts that drop cards asked for an
      // account that has since left the device (the phone's); a computer keeps its cards per account already.
      driveCards: async (files: DriveEvidenceSource[], _options?: { generation?: number }): Promise<EvidenceCard[]> => {
        const origin = await localOwnerOrigin(options.getStellaDataDir());
        const sources = driveSourcesFrom(files, origin);
        return sources.length === 0 ? [] : await service.buildDriveCards(sources);
      },
    },
  };
};
