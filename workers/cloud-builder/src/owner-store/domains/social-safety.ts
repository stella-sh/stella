import type { SocialCalls } from "@stella/contracts/backend/social";
import { RpcError } from "../errors.js";
import type { OwnerContext } from "../registry.js";

type Args<K extends keyof SocialCalls> = SocialCalls[K]["args"];
type Result<K extends keyof SocialCalls> = SocialCalls[K]["result"];

export const report = async (_ctx: OwnerContext, _args: Args<"social.report">): Promise<Result<"social.report">> => {
  throw new RpcError("UNAVAILABLE", "Reporting isn't available yet.");
};

export const setStanding = (ctx: OwnerContext, raw: unknown): null => {
  const input = raw as { standing: "ok" | "limited" | "suspended" };
  ctx.db.run("UPDATE social_me SET standing = ? WHERE id = 1", input.standing);
  return null;
};