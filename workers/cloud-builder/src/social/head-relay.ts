import { messageFailure } from "./log-fields.js";
import { WorkerEntrypoint } from "cloudflare:workers";
import { ownerGateStub } from "../rpc-release.js";

export type HeadRelayInput = {
  hubId: string;
  channelId: string;
  rev: number;
  payload: { hubId: string; channelId: string; lastSeq: number; lastAt: number; last: unknown; recent: unknown };
  targets: { personId: string; ownerId: string }[];
};

/**
 * Carries one slice of a channel head's audience to their gates. An invocation may hold only a few outgoing calls open at
 * once, so the hub spreads a big audience over many relays; each answers at once, works on after, and reports back.
 */
export class SocialHeadRelay extends WorkerEntrypoint<Cloudflare.Env> {
  async send(input: HeadRelayInput): Promise<void> {
    this.ctx.waitUntil(this.run(input));
  }

  private async run(input: HeadRelayInput): Promise<void> {
    const started = Date.now();
    const reached: string[] = [];
    const missed: string[] = [];
    await Promise.all(
      input.targets.map(async (target) => {
        try {
          const response = (await ownerGateStub(this.env.OWNER_GATES, target.ownerId).socialInternal("social.hubHead", { ...input.payload, personId: target.personId })) as
            | { ok: true; value: { pull?: boolean } | null }
            | { ok: false };
          if (response.ok && !response.value?.pull) reached.push(target.personId);
          else missed.push(target.personId);
        } catch {
          missed.push(target.personId);
        }
      }),
    );
    await ownerGateStub(this.env.SOCIAL_HUBS, input.hubId)
      .headsDone({ channelId: input.channelId, rev: input.rev, reached, missed, ms: Date.now() - started })
      .catch((error: unknown) => console.error(JSON.stringify({ event: "social_heads_report_failed", ...messageFailure(error) })));
  }
}
