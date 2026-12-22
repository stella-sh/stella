// Shared by the scripts here: a pinned tool is downloaded the first time it's needed, checked, and kept in a cache.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// Stella's data folder. Tools may not write there in Stella's cloud, where ~/.cache is also the folder that isn't
// saved and restored with every task.
export const toolFolder = (tool) => {
  const folders = [
    path.join(process.env.STELLA_DATA_DIR?.trim() || path.join(homedir(), ".stella"), "cache", tool),
    path.join(homedir(), ".cache", "stella", tool),
  ];
  for (const folder of folders) {
    try {
      mkdirSync(folder, { recursive: true });
      accessSync(folder, constants.W_OK);
      return folder;
    } catch (error) {
      if (folder === folders.at(-1)) throw error;
    }
  }
};

export const download = async (urls, sha256) => {
  let failure;
  for (const url of urls) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("checksum mismatch");
      return bytes;
    } catch (error) {
      failure = `${url}: ${error.cause?.message ?? error.message}`;
    }
  }
  throw new Error(`could not download ${failure}`);
};

// Written beside its place and renamed, so a parallel or interrupted run never leaves half a file there.
export const place = (file, bytes, mode) => {
  mkdirSync(path.dirname(file), { recursive: true });
  const part = `${file}.${randomUUID()}.part`;
  try {
    writeFileSync(part, bytes);
    if (mode) chmodSync(part, mode);
    renameSync(part, file);
  } catch (error) {
    rmSync(part, { force: true });
    if (!existsSync(file)) throw error;
  }
};

export const removeOtherVersions = (folder, version) => {
  for (const other of readdirSync(folder)) {
    if (other === version || !/^\d/u.test(other)) continue;
    try {
      rmSync(path.join(folder, other), { recursive: true, force: true });
    } catch {
      // Another task is still running it.
    }
  }
};

export const run = (name, binary, args, env) => {
  const child = spawn(binary, args, { stdio: "inherit", windowsHide: true, env });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => fail(name, error));
  child.on("close", (code) => {
    process.exitCode = code ?? 1;
  });
};

export const fail = (name, error) => {
  console.error(`${name}: ${error.message}`);
  process.exitCode = 1;
};