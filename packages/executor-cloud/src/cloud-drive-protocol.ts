// A cloud task's `drive` tool runs one owner Drive call through its turn broker (the sandbox has no
// sign-in of its own): list, fetch's signed link, delete to Recently deleted, list it, restore.

export const CLOUD_DRIVE_CALL_PATH = "/api/cloud/drive/call";

/** The Drive calls a task may make this way; anything else is refused. */
export const CLOUD_DRIVE_CALLS = ["drive.list", "drive.fileUrl", "drive.moveToTrash", "drive.trash", "drive.restore"] as const;

export type CloudDriveCallName = (typeof CLOUD_DRIVE_CALLS)[number];

export type CloudDriveCallRequest = {
  turnId: string;
  name: CloudDriveCallName;
  args: Record<string, unknown>;
};

export type CloudDriveCallResponse = { ok: true; value: unknown } | { ok: false; error: string };
