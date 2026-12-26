import type { JsonRpcPeer } from "@stella/contracts/protocol/rpc-peer";

export type ShellConnection = { name: string; peer: JsonRpcPeer; close: () => void };
type Connect = (name?: string) => Promise<ShellConnection>;

// Only a detached desktop worker installs this transport. Cloud, sandbox, and attached hosts
// continue to own their local shells directly. An idle owner is not itself a reason to stay awake:
// the shells hold already counts the work it runs.
const children = new Set<number>();
export const shellOwners = {
  connect: undefined as Connect | undefined,
  restarting: false,
  /** Whose work this worker does: null for nobody, undefined while that isn't known. */
  account: undefined as (() => string | null | undefined) | undefined,
  child: (pid: number) => {
    children.add(pid);
    return () => children.delete(pid);
  },
  owns: (pid: number) => children.has(pid),
};
