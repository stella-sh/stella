/**
 * Accounts the server's own numbers don't hold back: model calls at once and a minute, tasks started, moved and stopped.
 * Their ids are the secret UNCAPPED_ACCOUNTS, separated by commas. Usage and spending still count as for anyone.
 */
export const isUncappedAccount = (env: object, ownerId: string): boolean => {
  const listed: unknown = Reflect.get(env, "UNCAPPED_ACCOUNTS");
  return typeof listed === "string" && ownerId !== "" && listed.split(",").some((id) => id.trim() === ownerId);
};