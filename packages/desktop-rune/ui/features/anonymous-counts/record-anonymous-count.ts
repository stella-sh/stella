import {
  ANONYMOUS_COUNTS_ENABLED,
  type AnonymousCountRequest,
} from "@stella/contracts/telemetry/anonymous-counts";

export const recordAnonymousCount = (request: AnonymousCountRequest): void => {
  void recordAnonymousCountNow(request);
};

export const recordAnonymousCountNow = async (request: AnonymousCountRequest): Promise<boolean> => {
  if (!ANONYMOUS_COUNTS_ENABLED) return false;
  const record = window.desktop?.system?.recordAnonymousCount;
  if (!record) return false;
  return await record(request).then(
    () => true,
    () => false,
  );
};
