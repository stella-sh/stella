export const CLOUD_WORLD_CAPABILITY_PATH = "/api/cloud/world-capability";

/** `saving` says the turn's last save is still sending files, so the turn isn't stuck. */
export type CloudWorldCapabilityRequest = { turnId: string; saving?: true };

export type CloudWorldCapabilityResponse = { capability: string };
