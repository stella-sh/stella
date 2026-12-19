import { isLinkedFilePath } from "@stella/contracts/device-files";
import type { OwnerDbReader } from "./owner-store/registry.js";

export type LinkedFile = {
  device_id: string;
  source_path: string;
  linked_path: string;
  drive_path: string | null;
  cloud_sha256: string | null;
  name: string;
  size_bytes: number;
  content_type: string;
  updated_at: number;
};

export const linkedFile = (db: OwnerDbReader, path: string): LinkedFile | null =>
  isLinkedFilePath(path) ? db.one<LinkedFile>("SELECT * FROM drive_device_files WHERE linked_path = ?", path) : null;
