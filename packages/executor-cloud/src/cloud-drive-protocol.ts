export const CLOUD_DRIVE_CALL_PATH = "/api/cloud/drive/call";

export const CLOUD_DRIVE_CALLS = ["drive.list", "drive.fileUrl", "drive.moveToTrash", "drive.trash", "drive.restore"] as const;

export type CloudDriveCallName = (typeof CLOUD_DRIVE_CALLS)[number];

export type CloudDriveCallRequest = {
  turnId: string;
  name: CloudDriveCallName;
  args: Record<string, unknown>;
};

export type CloudDriveCallResponse = { ok: true; value: unknown } | { ok: false; error: string };
