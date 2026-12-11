/**
 * Near the end means a reader only a touch short of it, as if nudged up by accident: the latest message's last
 * line or two hidden (the column's 28 pt bottom padding plus about a line and a half). Something landing below
 * (a reply) and the person's own send both bring that reader down to the end; anyone farther up is reading and
 * nothing moves. A fixed distance, not a share of the window or the message, so a tall reply never widens it.
 */
export const NEAR_END_PX = 64;

/**
 * How far a list that follows its end can trail it while a reply is still gliding in: its reader never left the
 * end, so a send still goes there with it.
 */
export const SEND_FOLLOW_THRESHOLD_PX = 300;

/** Close enough to the end that the jump-to-latest button stays away. Not a reason to move anyone. */
export const AT_BOTTOM_TOLERANCE_PX = 200;

/**
 * Whether the person's own send takes the chat to its end: when it follows the end (it may trail it by a reply
 * still gliding in), or rests near it. Scrolled up past `NEAR_END_PX`, a send leaves the chat where it is.
 */
export const shouldFollowSend = ({
  distanceFromBottomPx,
  isFollowingLatest,
}: {
  distanceFromBottomPx: number;
  isFollowingLatest: boolean;
}): boolean =>
  distanceFromBottomPx <= NEAR_END_PX ||
  (isFollowingLatest && distanceFromBottomPx <= SEND_FOLLOW_THRESHOLD_PX);
