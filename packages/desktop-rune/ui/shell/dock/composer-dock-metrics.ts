/** The dock row under the composer: the room above it, and the height of its items. */
export const COMPOSER_DOCK_GAP = 6;
export const COMPOSER_DOCK_ROW_H = 32;
/** The composer's own room below its glass, and the window's below the row. */
export const COMPOSER_COLUMN_PAD_BOTTOM = 4;
export const COMPOSER_STACK_BOTTOM = 10;
/** From the window's lower edge up to the composer's: chat content ending below this is behind the row. */
export const COMPOSER_DOCK_REACH = COMPOSER_STACK_BOTTOM + COMPOSER_DOCK_ROW_H + COMPOSER_DOCK_GAP + COMPOSER_COLUMN_PAD_BOTTOM;
