import type { BillingPlan } from "@stella/contracts/billing-plans";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { sha256Hex } from "../hash.js";
import type { OwnerCrewScope, OwnerDbReader, SqlValue } from "./registry.js";

// Order matters on retirement: deleting a live row may touch usage, unlisted
// and floor rows. All Drive tables are ordinary rowid tables (no auto-vacuum
// rebuild or VACUUM may take place during a transfer).
export const driveTables = [
  "drive_files", "drive_deletions", "drive_uploads", "drive_device_files", "drive_write_receipts",
  "drive_legacy_write_keys", "drive_version_floor", "drive_trash", "drive_trash_entries",
  "drive_unlisted", "drive_usage", "drive_space_adoptions",
] as const;
export type DriveTable = (typeof driveTables)[number];
export type DriveRow = Record<string, SqlValue>;
export type DriveEntry = { table: DriveTable; rid: number; row: DriveRow | null };
export type CatalogId = { ownerId: string; incarnation: string };
export type CatalogRoute = { incarnation: string; ticket: number; ack: number; revision: number };
export type CatalogRequest = CatalogId & {
  ticket: number;
  ack: number;
  crew?: OwnerCrewScope;
  driveEpoch?: string;
  linkedFileCopiesAllowed?: boolean;
  plan?: { plan: BillingPlan; unlimited: boolean };
  devices?: { device_id: string; name: string | null; online: boolean }[];
  deadline: number;
};
export type ShareNotice = { seq: number; at: number; path: string; folder: number };
export type CatalogResult = {
  response: RpcResponse;
  revision: number;
  notices: ShareNotice[];
  next: number | null;
};

// One default route for all spaces today. A per-space route can override
// this fallback later without changing a single path, link or client cursor.
export const catalogRoute = (db: OwnerDbReader, space = ""): CatalogRoute | null =>
  db.one<CatalogRoute>("SELECT * FROM catalog_routes WHERE scope IN (?, '*') ORDER BY scope = '*' LIMIT 1", space);

export const driveFingerprint = (page: DriveEntry[]): Promise<string> => sha256Hex(JSON.stringify(page.map(({ table, rid, row }) =>
  [table, rid, row && Object.keys(row).sort().map((key) => [key, row[key]])],
)));

export const COPY_JOB = "driveCatalog.copy";
export const TICK_JOB = "driveCatalog.tick";
export const ERASE_JOB = "driveCatalog.erase";
export const LEGACY_WRITERS = "driveCatalog.writers";
export const HANDOFF = "driveCatalog.handoff";
export const unavailable = () => new Error("Drive catalog unavailable");