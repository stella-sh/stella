export const NEAR_END_PX = 64;

export const SEND_FOLLOW_THRESHOLD_PX = 300;

export const AT_BOTTOM_TOLERANCE_PX = 200;

export const shouldFollowSend = ({
  distanceFromBottomPx,
  isFollowingLatest,
}: {
  distanceFromBottomPx: number;
  isFollowingLatest: boolean;
}): boolean =>
  distanceFromBottomPx <= NEAR_END_PX ||
  (isFollowingLatest && distanceFromBottomPx <= SEND_FOLLOW_THRESHOLD_PX);
