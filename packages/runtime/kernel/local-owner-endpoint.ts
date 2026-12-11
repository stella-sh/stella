import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  LOCAL_OWNER_DIR,
  LOCAL_OWNER_ENDPOINT_FILE,
  parseLocalOwnerEndpoint,
  type LocalOwnerEndpoint,
} from "@stella/contracts/local-owner";

let cached: { file: string; mtimeMs: number; endpoint: LocalOwnerEndpoint | null } | null = null;

export const readLocalOwnerEndpoint = (stellaDataDir: string | null | undefined): LocalOwnerEndpoint | null => {
  if (!stellaDataDir) return null;
  const file = path.join(stellaDataDir, LOCAL_OWNER_DIR, LOCAL_OWNER_ENDPOINT_FILE);
  let mtimeMs: number;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return null;
  }
  if (cached?.file === file && cached.mtimeMs === mtimeMs) return alive(cached.endpoint);
  let endpoint: LocalOwnerEndpoint | null = null;
  try {
    endpoint = parseLocalOwnerEndpoint(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    endpoint = null;
  }
  cached = { file, mtimeMs, endpoint };
  return alive(endpoint);
};

const alive = (endpoint: LocalOwnerEndpoint | null): LocalOwnerEndpoint | null => {
  if (!endpoint?.pid) return endpoint;
  try {
    process.kill(endpoint.pid, 0);
    return endpoint;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM" ? endpoint : null;
  }
};
