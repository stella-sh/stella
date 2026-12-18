// A pre-reader Worker would lose admin detail, count moved cost IDs again,
// and miss R2 on deletion. Activate only after the shared floor protects the
// archive-aware reader. Rolling back to that reader stops moves, not cleanup.
export const ARCHIVE_ACTIVE = false;
