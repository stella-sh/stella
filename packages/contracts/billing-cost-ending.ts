/**
 * Who ended an attempt: the person (hung up, cancelled, stopped playback), their app on its own (closed
 * the connection, a faster path won), the provider (error, closed without a result, refused), Stella
 * (a timeout, an internal fault) or a usage limit.
 */
export const COST_ENDED_BY = ["user", "client", "provider", "stella", "limit"] as const;
export type CostEndedBy = (typeof COST_ENDED_BY)[number];

/** Where the attempt came from, told apart by the request's Origin and User-Agent. */
export const COST_PLATFORMS = ["desktop", "phone", "web", "cloud"] as const;
export type CostPlatform = (typeof COST_PLATFORMS)[number];

/** A short snake_case code for why an attempt ended, e.g. `listener_stopped` or `provider_no_final`. */
export const COST_REASON_PATTERN = /^[a-z0-9_]{1,48}$/;
