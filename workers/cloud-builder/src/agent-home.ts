import { RESIDENT_MEMORY_DISPLAY_PATHS } from "@stella/runtime/kernel/agent-runtime/resident-context.js";
import {
  CloudHomeStore,
  type CloudHomeEndpoint,
  type CloudSkillCatalogSnapshot,
} from "./cloud-home-store.js";
import {
  WORLD_PERSONALITY_FILE,
  readWorldStellaText,
  readWorldStellaTexts,
  type MemoryEpochFence,
  type MemoryWorld,
} from "./world-memory.js";

export type MemoryDocument = {
  name: string;
  displayPath: string;
  content: string;
};

export class AgentHomeUnavailableError extends Error {
  constructor() {
    super("Stella's memory isn't available in this environment yet.");
    this.name = "AgentHomeUnavailableError";
  }
}

const DISPLAY_PREFIX = "~/.stella/";

const legacyMemoryImported = new Set<string>();

export class AgentHome {
  private readonly cloud?: CloudHomeStore;
  private legacyImport?: Promise<void>;

  constructor(
    bucket: R2Bucket | undefined,
    private readonly ownerId: string,
    endpoint: Omit<CloudHomeEndpoint, "ownerId">,
    private readonly world?: () => Promise<MemoryWorld>,
  ) {
    if (bucket) {
      this.cloud = new CloudHomeStore(bucket, { ...endpoint, ownerId });
    }
  }

  get available(): boolean {
    return Boolean(this.cloud);
  }

  async loadSkillCatalog(
    agentType: "orchestrator" | "general",
  ): Promise<CloudSkillCatalogSnapshot> {
    if (!this.cloud) throw new AgentHomeUnavailableError();
    return await this.cloud.loadSkillCatalog(agentType);
  }

  cloudStore(): CloudHomeStore {
    if (!this.cloud) throw new AgentHomeUnavailableError();
    return this.cloud;
  }

  private importLegacyMemory(): Promise<void> {
    const cloud = this.cloud;
    if (!cloud || legacyMemoryImported.has(this.ownerId)) {
      return Promise.resolve();
    }
    this.legacyImport ??= cloud.importLegacyMemory().then(
      () => {
        legacyMemoryImported.add(this.ownerId);
      },
      (error: unknown) => {
        this.legacyImport = undefined;
        throw error;
      },
    );
    return this.legacyImport;
  }

  memoryEpochFence(): MemoryEpochFence | undefined {
    const cloud = this.cloud;
    if (!cloud) return undefined;
    return async () => {
      const { preference } = await cloud.getMemoryContext();
      if (!preference.memoryEnabled) {
        throw new Error(
          "memory: memory is turned off for this user; nothing was written.",
        );
      }
      return preference.memoryEpoch;
    };
  }

  async readResidentContext(options?: {
    legacyImportNeeded?: boolean;
  }): Promise<{ memoryDocuments: MemoryDocument[]; personalityOverride: string | null }> {
    if (!this.world) return { memoryDocuments: [], personalityOverride: null };
    if (options?.legacyImportNeeded !== false) {
      await this.importLegacyMemory();
    } else {
      legacyMemoryImported.add(this.ownerId);
    }
    const world = await this.world();
    const docNames = RESIDENT_MEMORY_DISPLAY_PATHS.map((displayPath) =>
      displayPath.slice(DISPLAY_PREFIX.length),
    );
    const contents = await readWorldStellaTexts(world, [
      ...docNames,
      WORLD_PERSONALITY_FILE,
    ]);
    const memoryDocuments: MemoryDocument[] = [];
    for (let i = 0; i < RESIDENT_MEMORY_DISPLAY_PATHS.length; i += 1) {
      const content = contents[i] ?? "";
      if (content.trim()) {
        memoryDocuments.push({
          name: docNames[i]!,
          displayPath: RESIDENT_MEMORY_DISPLAY_PATHS[i]!,
          content,
        });
      }
    }
    const personality = contents[RESIDENT_MEMORY_DISPLAY_PATHS.length] ?? null;
    return {
      memoryDocuments,
      personalityOverride: personality?.trim() ? personality : null,
    };
  }

  async readDocuments(): Promise<MemoryDocument[]> {
    if (!this.world) return [];
    await this.importLegacyMemory();
    const world = await this.world();
    const docNames = RESIDENT_MEMORY_DISPLAY_PATHS.map((displayPath) =>
      displayPath.slice(DISPLAY_PREFIX.length),
    );
    const contents = await readWorldStellaTexts(world, docNames);
    const documents: MemoryDocument[] = [];
    for (let i = 0; i < RESIDENT_MEMORY_DISPLAY_PATHS.length; i += 1) {
      const content = contents[i] ?? "";
      if (content.trim()) {
        documents.push({
          name: docNames[i]!,
          displayPath: RESIDENT_MEMORY_DISPLAY_PATHS[i]!,
          content,
        });
      }
    }
    return documents;
  }

  async readPersonality(): Promise<string | null> {
    if (!this.world) return null;
    await this.importLegacyMemory();
    const content = await readWorldStellaText(
      await this.world(),
      WORLD_PERSONALITY_FILE,
    );
    return content?.trim() ? content : null;
  }
}
