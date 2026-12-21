import type { LiveWindow } from '@stella/contracts/desktop/live-control';

export type Control = {
  id: string;
  role: string;
  label: string;
  focused: boolean;
  editable: boolean;
  pressable: boolean;
  scrollable: boolean;
  selected?: boolean;
  valueDigest?: string;
};

export type Frame = { window: LiveWindow; stamp: string; controls: Control[] };

export type Action =
  | { kind: 'click'; id: string }
  | { kind: 'fill'; id: string; text: string }
  | { kind: 'scroll'; id: string; direction: 'up' | 'down' }
  | { kind: 'key'; id: string; key: 'Up' | 'Down' | 'Left' | 'Right' | 'Tab' | 'Escape' | 'Return' | 'Space' };

export type LiveDriver = {
  windows(): Promise<LiveWindow[]>;
  observe(window: LiveWindow, signal: AbortSignal): Promise<Frame>;
  act(frame: Frame, action: Action, signal: AbortSignal, guard: () => void): Promise<void>;
  reset(): Promise<void>;
  close(): Promise<void>;
};
