export const COST_ENDED_BY = ["user", "client", "provider", "stella", "limit"] as const;
export type CostEndedBy = (typeof COST_ENDED_BY)[number];

export const COST_PLATFORMS = ["desktop", "phone", "web", "cloud"] as const;
export type CostPlatform = (typeof COST_PLATFORMS)[number];

export const COST_REASON_PATTERN = /^[a-z0-9_]{1,48}$/;
