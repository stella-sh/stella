// The same classes the cloud builder has, in a Worker small enough to wake quickly. Nothing else belongs here: every
// import adds to the time each sleeping helper takes to open. It holds no secret and answers no request from outside.
export { ThreadHistory } from "../../cloud-builder/src/thread-history.js";
export { EventShelf } from "../../cloud-builder/src/event-shelf.js";
export { DriveCatalog } from "../../cloud-builder/src/drive-catalog.js";

export default { fetch: () => new Response(null, { status: 404 }) } satisfies ExportedHandler;