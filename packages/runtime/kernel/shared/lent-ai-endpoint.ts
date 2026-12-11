import { closeSync, constants, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import { parseLentAiEndpoint } from "@stella/contracts/lent-ai";

export type LentAiRegistration = { port: number; token: string; file: string };
type LentAiFront = (registration: LentAiRegistration) => Promise<boolean>;

let registration: LentAiRegistration | null = null;
let front: LentAiFront | null = null;
let fronted = false;
let publishing: Promise<void> = Promise.resolve();

export const writeLentAiEndpoint = (file: string, text: string): void => {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Read-write without truncating on open: Windows opens "a+" append-only, which can't truncate (EPERM).
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, text, 0);
  } finally {
    closeSync(fd);
  }
};

const publish = async (): Promise<void> => {
  const current = registration;
  if (!current) return;
  let viaFront = false;
  if (front) {
    try {
      viaFront = await front(current);
    } catch {
      viaFront = false;
    }
  }
  if (registration !== current) return;
  fronted = viaFront;
  if (!viaFront) {
    writeLentAiEndpoint(
      current.file,
      JSON.stringify({ url: `http://127.0.0.1:${current.port}`, token: current.token, pid: process.pid }),
    );
  }
};

export const republishLentAi = (): void => {
  publishing = publishing.then(publish, publish);
};

export const setLentAiFront = (next: LentAiFront | null): void => {
  front = next;
  if (registration) republishLentAi();
};

export const registerLentAi = (next: LentAiRegistration): void => {
  registration = next;
  republishLentAi();
};

export const unregisterLentAi = (ended: LentAiRegistration): void => {
  if (registration !== ended) return;
  registration = null;
  if (fronted) return;
  try {
    if (parseLentAiEndpoint(readFileSync(ended.file, "utf8"))?.token === ended.token) {
      writeLentAiEndpoint(ended.file, "");
    }
  } catch {}
};