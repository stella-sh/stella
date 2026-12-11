export type EgressDestinationTelemetry = {
  event: "sandbox_egress_destination";
  workload: "agent" | "app-build";
  phase: "broad" | "sealed";
  decision: "allow" | "deny";
  scheme: "http" | "https";
  destinationHost: string;
  destinationPort: number;
  reason?: "egress_budget" | "connection_rate" | "destination_port";
};

export const GENERAL_AGENT_EGRESS_BUDGET_BYTES = 500 * 1024 * 1024;
export const GENERAL_AGENT_EGRESS_REQUESTS_PER_MINUTE = 600;
export const GENERAL_AGENT_EGRESS_ALLOWED_PORTS = [80, 443, 22] as const;
const EGRESS_RATE_WINDOW_MS = 60_000;
const EGRESS_STATE_RETENTION_MS = 60 * 60_000;

type EgressRefusalReason = NonNullable<EgressDestinationTelemetry["reason"]>;
type EgressDecision =
  | { decision: "allow"; reason?: never }
  | { decision: "deny"; reason?: EgressRefusalReason };

type SandboxOutboundContext = {
  containerId: string;
};

type GeneralAgentEgressLimits = {
  budgetBytes: number;
  requestsPerMinute: number;
};

type GeneralAgentEgressDeps = {
  fetch: (request: Request) => Promise<Response>;
  now: () => number;
  limits: GeneralAgentEgressLimits;
};

type ContainerEgressState = {
  responseBytes: number;
  reservedResponseBytes: number;
  requestTimes: number[];
  requestTimesHead: number;
  lastSeenAt: number;
  inFlightRequests: number;
  activeResponses: number;
};

const egressDestinationTelemetryForUrl = (
  url: URL,
  fields: Pick<EgressDestinationTelemetry, "workload" | "phase"> &
    EgressDecision,
): EgressDestinationTelemetry | null => {
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return {
    event: "sandbox_egress_destination",
    ...fields,
    scheme: url.protocol === "https:" ? "https" : "http",
    destinationHost: url.hostname.toLowerCase(),
    destinationPort: url.port
      ? Number.parseInt(url.port, 10)
      : url.protocol === "https:"
        ? 443
        : 80,
  };
};

export const egressDestinationTelemetry = (
  request: Request,
  fields: Pick<EgressDestinationTelemetry, "workload" | "phase"> &
    EgressDecision,
): EgressDestinationTelemetry | null =>
  egressDestinationTelemetryForUrl(new URL(request.url), fields);

const emitDestinationTelemetry = (
  requestOrUrl: Request | URL,
  fields: Pick<EgressDestinationTelemetry, "workload" | "phase"> &
    EgressDecision,
): void => {
  try {
    const event =
      requestOrUrl instanceof URL
        ? egressDestinationTelemetryForUrl(requestOrUrl, fields)
        : egressDestinationTelemetry(requestOrUrl, fields);
    if (event) console.log(JSON.stringify(event));
  } catch {
  }
};

const destinationPort = (url: URL): number =>
  url.port
    ? Number.parseInt(url.port, 10)
    : url.protocol === "https:"
      ? 443
      : 80;

const refusal = (
  requestOrUrl: Request | URL,
  status: 403 | 429,
  reason: EgressRefusalReason,
  message: string,
): Response => {
  emitDestinationTelemetry(requestOrUrl, {
    workload: "agent",
    phase: "broad",
    decision: "deny",
    reason,
  });
  return new Response(message, { status });
};

const boundedContentLength = (response: Response): number | null => {
  const raw = response.headers.get("content-length");
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

const cancelBestEffort = (cancel: () => Promise<void>): void => {
  try {
    void cancel().catch(() => undefined);
  } catch {
  }
};

const meteredResponse = (args: {
  request: Request;
  response: Response;
  state: ContainerEgressState;
  budgetBytes: number;
  reservedBytes: number;
  now: () => number;
}): Response => {
  if (!args.response.body) return args.response;
  const reader = args.response.body.getReader();
  let remainingReservation = args.reservedBytes;
  let finished = false;
  args.state.activeResponses += 1;

  const finish = (): void => {
    if (finished) return;
    finished = true;
    args.state.reservedResponseBytes -= remainingReservation;
    remainingReservation = 0;
    args.state.activeResponses -= 1;
    args.state.lastSeenAt = args.now();
  };
  const refuseChunk = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): void => {
    const available = Math.max(
      0,
      args.budgetBytes -
        args.state.responseBytes -
        args.state.reservedResponseBytes,
    );
    args.state.responseBytes += available;
    emitDestinationTelemetry(args.request, {
      workload: "agent",
      phase: "broad",
      decision: "deny",
      reason: "egress_budget",
    });
    finish();
    cancelBestEffort(() => reader.cancel("isolate_local_egress_budget"));
    controller.error(
      new Error(
        "This worker isolate's tracked download budget for the container is exhausted; it resets after one hour without egress activity.",
      ),
    );
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        args.state.lastSeenAt = args.now();
        if (part.done) {
          finish();
          controller.close();
          return;
        }

        const coveredByReservation = Math.min(
          remainingReservation,
          part.value.byteLength,
        );
        remainingReservation -= coveredByReservation;
        args.state.reservedResponseBytes -= coveredByReservation;
        const available = Math.max(
          0,
          args.budgetBytes -
            args.state.responseBytes -
            args.state.reservedResponseBytes,
        );
        if (part.value.byteLength > available) {
          refuseChunk(controller);
          return;
        }
        args.state.responseBytes += part.value.byteLength;
        controller.enqueue(part.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  // A plain ReadableStream has no length, so the container would get the
  // response close-delimited with no Content-Length, which apt reads as an
  // empty file ("Clearsigned file isn't valid, got 'NOSPLIT'"). Keep the
  // upstream's length when the body is passed through unencoded.
  const encoding = args.response.headers.get("content-encoding");
  const length = boundedContentLength(args.response);
  const sized =
    length !== null &&
    typeof FixedLengthStream === "function" &&
    (!encoding || encoding.toLowerCase() === "identity")
      ? body.pipeThrough(new FixedLengthStream(length))
      : body;
  return new Response(sized, {
    status: args.response.status,
    statusText: args.response.statusText,
    headers: args.response.headers,
  });
};

export const createGeneralAgentEgress = (
  overrides: Partial<GeneralAgentEgressDeps> = {},
): ((
  request: Request,
  env?: unknown,
  context?: SandboxOutboundContext,
) => Promise<Response>) => {
  const deps: GeneralAgentEgressDeps = {
    fetch: async (request) => await fetch(request),
    now: Date.now,
    limits: {
      budgetBytes: GENERAL_AGENT_EGRESS_BUDGET_BYTES,
      requestsPerMinute: GENERAL_AGENT_EGRESS_REQUESTS_PER_MINUTE,
    },
    ...overrides,
  };
  const containers = new Map<string, ContainerEgressState>();
  let lastPrunedAt = 0;

  return async (request, _env, context): Promise<Response> => {
    const now = deps.now();
    if (
      containers.size > 0 &&
      (now - lastPrunedAt >= EGRESS_RATE_WINDOW_MS || now < lastPrunedAt)
    ) {
      lastPrunedAt = now;
      const expireBefore = now - EGRESS_STATE_RETENTION_MS;
      for (const [id, candidate] of containers) {
        if (
          candidate.inFlightRequests === 0 &&
          candidate.activeResponses === 0 &&
          candidate.lastSeenAt <= expireBefore
        ) {
          containers.delete(id);
        }
      }
    }
    const containerId = context?.containerId.trim() || "unscoped";
    let state = containers.get(containerId);
    if (
      state &&
      state.inFlightRequests === 0 &&
      state.activeResponses === 0 &&
      state.lastSeenAt <= now - EGRESS_STATE_RETENTION_MS
    ) {
      containers.delete(containerId);
      state = undefined;
    }
    if (!state) {
      state = {
        responseBytes: 0,
        reservedResponseBytes: 0,
        requestTimes: [],
        requestTimesHead: 0,
        lastSeenAt: now,
        inFlightRequests: 0,
        activeResponses: 0,
      };
      containers.set(containerId, state);
    }
    state.lastSeenAt = now;

    const url = new URL(request.url);
    const port = destinationPort(url);
    if (
      !GENERAL_AGENT_EGRESS_ALLOWED_PORTS.some((allowed) => allowed === port)
    ) {
      return refusal(
        url,
        403,
        "destination_port",
        "That destination port is not allowed.",
      );
    }
    if (
      state.responseBytes + state.reservedResponseBytes >=
      deps.limits.budgetBytes
    ) {
      return refusal(
        url,
        403,
        "egress_budget",
        "This worker isolate's tracked download budget for the container is used up; it resets after one hour without egress activity.",
      );
    }

    const cutoff = now - EGRESS_RATE_WINDOW_MS;
    if (
      state.requestTimes.length > state.requestTimesHead &&
      state.requestTimes[state.requestTimes.length - 1]! > now
    ) {
      state.requestTimes = state.requestTimes
        .slice(state.requestTimesHead)
        .filter((at) => at > cutoff && at <= now);
      state.requestTimesHead = 0;
    } else {
      while (
        state.requestTimesHead < state.requestTimes.length &&
        state.requestTimes[state.requestTimesHead]! <= cutoff
      ) {
        state.requestTimesHead += 1;
      }
      if (
        state.requestTimesHead >= 256 &&
        state.requestTimesHead * 2 >= state.requestTimes.length
      ) {
        state.requestTimes = state.requestTimes.slice(state.requestTimesHead);
        state.requestTimesHead = 0;
      }
    }
    if (
      state.requestTimes.length - state.requestTimesHead >=
      deps.limits.requestsPerMinute
    ) {
      return refusal(
        url,
        429,
        "connection_rate",
        "This container has reached this worker isolate's rolling one-minute HTTP request limit.",
      );
    }
    state.requestTimes.push(now);

    emitDestinationTelemetry(url, {
      workload: "agent",
      phase: "broad",
      decision: "allow",
    });
    state.inFlightRequests += 1;
    let response: Response;
    try {
      response = await deps.fetch(request);
    } finally {
      state.inFlightRequests -= 1;
      state.lastSeenAt = deps.now();
    }
    if (!response.body) return response;

    const declaredBytes = boundedContentLength(response);
    if (
      declaredBytes !== null &&
      state.responseBytes + state.reservedResponseBytes + declaredBytes >
        deps.limits.budgetBytes
    ) {
      cancelBestEffort(() =>
        response.body!.cancel("isolate_local_egress_budget"),
      );
      return refusal(
        request,
        403,
        "egress_budget",
        "This response would exceed this worker isolate's tracked download budget for the container; it resets after one hour without egress activity.",
      );
    }
    const reservedBytes = declaredBytes ?? 0;
    state.reservedResponseBytes += reservedBytes;
    return meteredResponse({
      request,
      response,
      state,
      budgetBytes: deps.limits.budgetBytes,
      reservedBytes,
      now: deps.now,
    });
  };
};

export const generalAgentEgress = createGeneralAgentEgress();

export const appBuildEgress = async (request: Request): Promise<Response> => {
  emitDestinationTelemetry(request, {
    workload: "app-build",
    phase: "sealed",
    decision: "deny",
  });
  return new Response("App-build network access is sealed.", { status: 403 });
};
