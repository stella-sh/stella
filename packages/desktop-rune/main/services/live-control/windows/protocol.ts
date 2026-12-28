import type { LiveRect } from '@stella/contracts/desktop/live-control';
import type { SnapshotNode } from '@stella/node-shared/computer-use/mac-ax';

/** What the host asks of the process that reads and works other apps (agent.ts). Everything is in physical pixels. */
type Place = { x: number; y: number };
export type AgentRequest =
  | { op: 'windows' }
  | { op: 'read'; pid: number; limit: number }
  | { op: 'picture'; pid: number }
  | { op: 'click'; hwnd: number; ref: string; count: number; side: 'left' | 'right' }
  | { op: 'fill'; hwnd: number; ref: string; text: string }
  | { op: 'focus'; hwnd: number; ref: string }
  | { op: 'key'; hwnd: number; key: string }
  | { op: 'type'; hwnd: number; text: string }
  | { op: 'scroll'; hwnd: number; ref: string | null; direction: 'up' | 'down' | 'left' | 'right'; pages: number }
  | { op: 'clickAt'; hwnd: number; at: Place; side: 'left' | 'right'; count: number }
  | { op: 'drag'; hwnd: number; from: Place; to: Place; ms: number }
  | { op: 'open'; name: string }
  | { op: 'halt' };

export type AgentWindow = { hwnd: number; pid: number; appName: string; app: string; title: string; frame: LiveRect; active: boolean };
/** `jpeg` and `tiles` are base64. */
export type AgentPicture = { jpeg: string; canvas?: string; tiles: string; across: number };
export type AgentReading = { window: AgentWindow; nodes: SnapshotNode[]; selected: string | null };
export type AgentReply = { id: number; result: unknown } | { id: number; error: string; expected: boolean; stopped: boolean } | { event: 'ready' | 'escape' };