import type { CoreDomain } from "./core.js";
import { createActivityDomain } from "./domains/activity.js";
import { createViewIndex } from "./domains/view-index.js";
import { viewStorageDomain } from "./domains/view-storage.js";
import { createLocalDrive, type LocalDriveBlobs } from "./domains/local-drive.js";
import { createLocalMemory, type LocalMemorySource } from "./domains/local-memory.js";
import { createLocalEngines, type LocalEngineSource } from "./domains/local-engines.js";
import { localImportsDomain } from "./domains/local-imports.js";

const localChatsDomain: CoreDomain = {
  name: "localChats",
  migrations: [
    {
      id: "local.1-conversations",
      statements: [
        `CREATE TABLE conversations (
           conversation_id TEXT PRIMARY KEY,
           title TEXT,
           deleted_at INTEGER
         )`,
      ],
    },
  ],
};

export const localOwnerDomains = (options: { drive?: LocalDriveBlobs; memory?: LocalMemorySource; engines?: LocalEngineSource } = {}): CoreDomain[] => [
  localChatsDomain,
  createViewIndex().domain,
  viewStorageDomain,
  createActivityDomain(),
  localImportsDomain,
  ...(options.drive ? [createLocalDrive(options.drive)] : []),
  ...(options.memory ? [createLocalMemory(options.memory)] : []),
  ...(options.engines ? [createLocalEngines(options.engines)] : []),
];
