/**
 * Bumped only when a requester must refuse a writer without it; responses carry it as `authority`.
 * A leaf module so requesters (the runtime's broker) can check it without loading the store.
 */
export const CONNECTOR_CREDENTIAL_AUTHORITY = 3;
