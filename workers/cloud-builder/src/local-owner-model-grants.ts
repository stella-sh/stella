import {
  memoryPoliciesMatch,
  type MemoryPolicy,
} from "@stella/contracts/turn-plane/memory-policy";
import {
  parseOwnerModelGrant,
  type OwnerModelGrant,
} from "./owner-model-grants.js";
import { OWNER_FENCE_LEASE_RENEW_BEFORE_MS } from "./owner-fence.js";

/** A grant ends with its fence lease, and asking for a new one extends that lease only from here on. */
const OWNER_MODEL_GRANT_RENEW_BEFORE_MS = OWNER_FENCE_LEASE_RENEW_BEFORE_MS;

export type LocalOwnerModelGrantExpectation = Readonly<{
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  turnId: string;
  leaseId: string;
  fenceGeneration: string;
  memoryPolicy: MemoryPolicy;
}>;

type ActiveRequest = {
  controller: AbortController;
  ownerId: string;
  ownerGeneration: string;
  grantId: string;
};

const revokeKey = (
  ownerId: string,
  ownerGeneration: string,
  grantId: string,
): string => JSON.stringify([ownerId, ownerGeneration, grantId]);

export class LocalOwnerModelGrants {
  private readonly revoked = new Map<string, number>();
  private readonly active = new Set<ActiveRequest>();
  private readonly freezeEpochs = new Map<string, number>();

  constructor(
    private readonly readerId: string,
    private readonly now: () => number = Date.now,
  ) {}

  private ownerKey(ownerId: string, ownerGeneration: string): string {
    return JSON.stringify([ownerId, ownerGeneration]);
  }

  freezeEpoch(
    expected: Pick<
      LocalOwnerModelGrantExpectation,
      "ownerId" | "ownerGeneration"
    >,
  ): number {
    return (
      this.freezeEpochs.get(
        this.ownerKey(expected.ownerId, expected.ownerGeneration),
      ) ?? 0
    );
  }

  validAfter(
    value: unknown,
    expected: LocalOwnerModelGrantExpectation,
    freezeEpoch: number,
  ): OwnerModelGrant | null {
    if (this.freezeEpoch(expected) !== freezeEpoch) return null;
    return this.valid(value, expected);
  }

  private clean(): void {
    const now = this.now();
    for (const [grantId, expiresAt] of this.revoked) {
      if (expiresAt <= now) this.revoked.delete(grantId);
    }
  }

  valid(
    value: unknown,
    expected: LocalOwnerModelGrantExpectation,
  ): OwnerModelGrant | null {
    this.clean();
    const grant = parseOwnerModelGrant(value);
    if (
      !grant ||
      grant.readerId !== this.readerId ||
      grant.expiresAt <= this.now() ||
      this.revoked.has(
        revokeKey(grant.ownerId, grant.ownerGeneration, grant.grantId),
      ) ||
      grant.ownerId !== expected.ownerId ||
      grant.ownerGeneration !== expected.ownerGeneration ||
      grant.conversationId !== expected.conversationId ||
      grant.turnId !== expected.turnId ||
      grant.leaseId !== expected.leaseId ||
      grant.fenceGeneration !== expected.fenceGeneration ||
      !memoryPoliciesMatch(grant.memoryPolicy, expected.memoryPolicy)
    )
      return null;
    return grant;
  }

  begin(
    value: unknown,
    expected: LocalOwnerModelGrantExpectation,
    signal: AbortSignal,
  ): {
    requestSignal: AbortSignal;
    assertValid(): void;
    release(): void;
  } {
    const grant = this.valid(value, expected);
    if (!grant) throw new Error("OWNER_MODEL_GRANT_INVALID");
    const entry: ActiveRequest = {
      controller: new AbortController(),
      ownerId: grant.ownerId,
      ownerGeneration: grant.ownerGeneration,
      grantId: grant.grantId,
    };
    this.active.add(entry);
    const assertValid = (): void => {
      if (!this.valid(grant, expected) || entry.controller.signal.aborted) {
        throw new Error("OWNER_MODEL_GRANT_REVOKED");
      }
    };
    return {
      requestSignal: AbortSignal.any([signal, entry.controller.signal]),
      assertValid,
      release: () => {
        this.active.delete(entry);
      },
    };
  }

  freeze(args: {
    ownerId: string;
    ownerGeneration: string;
    readerId: string;
    grants: readonly { grantId: string; expiresAt: number }[];
  }): void {
    if (args.readerId !== this.readerId) return;
    this.clean();
    const ownerKey = this.ownerKey(args.ownerId, args.ownerGeneration);
    this.freezeEpochs.set(ownerKey, (this.freezeEpochs.get(ownerKey) ?? 0) + 1);
    const now = this.now();
    for (const grant of args.grants) {
      const key = revokeKey(args.ownerId, args.ownerGeneration, grant.grantId);
      if (grant.expiresAt > now) this.revoked.set(key, grant.expiresAt);
      for (const active of this.active) {
        if (
          active.ownerId === args.ownerId &&
          active.ownerGeneration === args.ownerGeneration &&
          active.grantId === grant.grantId
        ) {
          active.controller.abort(new Error("OWNER_MODEL_GRANT_REVOKED"));
        }
      }
    }
  }
}

/**
 * The grant for each model request of a long run. Grants last as long as the owner fence lease behind them, and a run
 * can go longer than that between two requests (one long reply or tool call), so one that has run out, is about to, or
 * failed to renew is asked for again on the next request. The owner's fence decides every time; nothing here outlives a
 * refusal, and a refusal isn't remembered either, so the run's own retry can succeed.
 */
export const renewingOwnerModelGrant = <T extends { grant: OwnerModelGrant; expected: LocalOwnerModelGrantExpectation }>(args: {
  initial: Promise<T>;
  grants: LocalOwnerModelGrants;
  renew: (last: T | undefined) => Promise<T>;
  now?: () => number;
}): (() => Promise<T>) => {
  const now = args.now ?? Date.now;
  let held = args.initial;
  void held.catch(() => undefined);
  let last: T | undefined;
  let renewing: Promise<T> | undefined;
  return async () => {
    const current = await (renewing ?? held).catch(() => undefined);
    if (current) last = current;
    if (
      current &&
      args.grants.valid(current.grant, current.expected) &&
      current.grant.expiresAt - now() > OWNER_MODEL_GRANT_RENEW_BEFORE_MS
    )
      return current;
    renewing ??= args.renew(last).then((next) => {
      held = Promise.resolve(next);
      return next;
    }).finally(() => {
      renewing = undefined;
    });
    return await renewing;
  };
};

export const releaseOwnerModelGrantAfterBody = (
  response: Response,
  release: () => void,
): Response => {
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  let done = false;
  const finish = (): void => {
    if (!done) {
      done = true;
      release();
    }
  };
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            finish();
            controller.close();
          } else controller.enqueue(chunk.value);
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          finish();
        }
      },
    }),
    response,
  );
};
