import type { SocialCalls } from "@stella/contracts/backend/social";
import { RpcError } from "../errors.js";
import type { OwnerContext } from "../registry.js";

type Args<K extends keyof SocialCalls> = SocialCalls[K]["args"];
type Result<K extends keyof SocialCalls> = SocialCalls[K]["result"];

const notYet = (): never => {
  throw new RpcError("UNAVAILABLE", "Files in Messages aren't available yet.");
};

export const SOCIAL_FILES_MIGRATION = { id: "social.2-files", statements: [`CREATE TABLE social_uploads (attachment_id TEXT PRIMARY KEY)`] };

export const attach = async (_ctx: OwnerContext, _args: Args<"social.attach">): Promise<Result<"social.attach">> => notYet();
export const attachDriveFile = async (_ctx: OwnerContext, _args: Args<"social.attachDriveFile">): Promise<Result<"social.attachDriveFile">> => notYet();
export const attachmentUrl = async (_ctx: OwnerContext, _args: Args<"social.attachmentUrl">): Promise<Result<"social.attachmentUrl">> => notYet();