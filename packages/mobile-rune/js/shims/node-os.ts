/// <reference path="../natives.d.ts" />
// `node:os` on the phone: the web's stand-ins, with the phone's own home (its app data) and name.
import { platform, tmpdir } from "../../../desktop-rune/web/shims/node-misc";

export { platform, tmpdir };
export const homedir = () => __native.env.documents.replace(/\/Documents\/?$/, "");
export const hostname = () => __native.env.model || "phone";
/** The OS version ("26.2"), as Node's release() gives the kernel's: enough for what reads a version from it (the emoji catalog). */
export const release = () => __native.env.osVersion || "0";
export default { tmpdir, platform, homedir, hostname, release };
