import { createInterface } from "node:readline";
import { CLOUD_TOOL_PROCESS_IDENTITY } from "./cloud-process-isolation.js";
import { attachDriveView, DRIVE_VIEW_FILES, DRIVE_VIEW_ROOT, driveViewMounted } from "./drive-view.js";
import { snapshotDriveTree, writeBackDrive } from "./drive-writeback.js";
import { WORLD_ROOT } from "./workspace-paths.js";

const send = (frame: unknown) =>
  new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(frame)}\n`, (error) => (error ? reject(error) : resolve()));
  });

// Only the parent sandbox speaks this protocol. No turn credentials, callback server or agent session.
export const runBackgroundDriveSaveCli = async (): Promise<void> => {
  const input = createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  const read = async () => {
    const line = await lines.next();
    if (line.done) throw new Error("Drive save pipe closed.");
    return JSON.parse(line.value) as Record<string, unknown>;
  };
  try {
    const { turnId } = await read();
    if (typeof turnId !== "string" || !turnId || !(await driveViewMounted())) throw new Error("No Drive view.");
    // The view can also ask for tree/locate while we save. Keep exactly one exchange in flight.
    let queue = Promise.resolve();
    const post = (route: string, body: unknown): Promise<Response> => {
      const exchange = queue.then(async () => {
        await send({ route, body });
        const { status, text } = await read();
        if (typeof status !== "number" || typeof text !== "string") throw new Error("Invalid Drive reply.");
        return new Response(text, { status });
      });
      queue = exchange.then(() => undefined, () => undefined);
      return exchange;
    };
    const link = await attachDriveView(post, turnId);
    if (!link) throw new Error("Drive view unavailable.");
    try {
      const result = await writeBackDrive({
        turnId,
        identity: { ...CLOUD_TOOL_PROCESS_IDENTITY, home: WORLD_ROOT, requireNoNewPrivileges: true },
        linked: [],
        stagedReceiptsByHash: true,
        view: { link, root: DRIVE_VIEW_ROOT },
        post,
      });
      // Settlement skips open/changed files. Failed deletes, skipped files and failed settlement
      // aren't all represented by `unsaved`, so never release the hold on that list alone.
      const pending = await snapshotDriveTree(DRIVE_VIEW_FILES, { strict: true });
      const journal = await link.journal();
      if (result.unsaved.length || pending.size || Object.keys(journal.deletions).length) {
        throw new Error("Drive changes remain.");
      }
    } finally {
      link.close();
    }
    await queue;
    await send({ saved: true });
  } finally {
    input.close();
  }
};
