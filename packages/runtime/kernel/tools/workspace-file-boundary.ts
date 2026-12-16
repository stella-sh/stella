/**
 * Symlink-safe file operations for a model-scoped workspace.
 *
 * Cloud tools run in the trusted executor process, while shell commands run
 * as an unprivileged account. A lexical `path.relative` check is therefore
 * insufficient: the shell can place a symlink inside the workspace and ask a
 * root in-process file tool to follow it into private executor state.
 *
 * Linux (the cloud runtime) walks from an opened workspace directory through
 * `/proc/self/fd`, opening every parent with O_DIRECTORY | O_NOFOLLOW. This is
 * an openat-style anchored traversal using Node's available primitives. Other
 * platforms use a conservative component walk plus opened-inode rechecks;
 * they reject the same aliases, though Node does not expose openat2 there.
 */

import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;
// A FIFO (or device) named like a workspace file would block the open before the regular-file check could refuse it.
const NON_BLOCKING = process.platform === "linux" ? (fsConstants.O_NONBLOCK ?? 0) : 0;
const DIRECTORY = fsConstants.O_DIRECTORY ?? 0;
const PROC_FD_ROOT = "/proc/self/fd";

type OpenedWorkspaceFile = {
  displayPath: string;
  entryPath: string;
  handle: FileHandle;
  parentHandles: FileHandle[];
};

type BoundaryHooks = {
  afterOpen?: () => void | Promise<void>;
};

type WorkspaceFileOwner = { uid: number; gid: number };
export type WorkspaceFileIdentity = Pick<
  Awaited<ReturnType<FileHandle["stat"]>>,
  "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs"
>;

const isInside = (candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
};

const relativeTarget = (
  filePath: string,
  workspaceRoot: string,
): { lexicalRoot: string; relative: string } => {
  const lexicalRoot = path.resolve(workspaceRoot);
  const target = path.resolve(filePath);
  if (!isInside(target, lexicalRoot)) {
    throw new Error("Path is outside the shared session workspace.");
  }
  const relative = path.relative(lexicalRoot, target);
  if (
    !relative ||
    relative.split(path.sep).some((part) => !part || part === "..")
  ) {
    throw new Error("A workspace file path must name a file below the root.");
  }
  return { lexicalRoot, relative };
};

const closeAll = async (handles: FileHandle[]): Promise<void> => {
  await Promise.allSettled(
    handles.reverse().map(async (handle) => handle.close()),
  );
};

const ownedBy = (
  metadata: { uid: number; gid: number },
  owner: WorkspaceFileOwner | undefined,
): boolean =>
  !owner || (metadata.uid === owner.uid && metadata.gid === owner.gid);

const assertDirectory = async (
  handle: FileHandle,
  owner?: WorkspaceFileOwner,
): Promise<void> => {
  const metadata = await handle.stat();
  if (!metadata.isDirectory() || !ownedBy(metadata, owner)) {
    throw new Error(
      "Workspace path contains a non-directory or foreign-owned parent.",
    );
  }
};

const mkdirUnlessExists = async (directory: string): Promise<boolean> => {
  try {
    await mkdir(directory, { mode: 0o755 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
};

const directorySteps = new Map<string, Promise<unknown>>();

const withDirectoryStep = async <T>(directory: string, step: () => Promise<T>): Promise<T> => {
  const previous = directorySteps.get(directory) ?? Promise.resolve();
  const run = previous.then(step, step);
  const settled = run.catch(() => undefined);
  directorySteps.set(directory, settled);
  try {
    return await run;
  } finally {
    if (directorySteps.get(directory) === settled) directorySteps.delete(directory);
  }
};

const openLinuxParent = async (args: {
  canonicalRoot: string;
  parentParts: string[];
  createParents: boolean;
  owner?: WorkspaceFileOwner;
}): Promise<{ entryParent: string; handles: FileHandle[] }> => {
  const handles: FileHandle[] = [];
  try {
    let current = await open(
      args.canonicalRoot,
      fsConstants.O_RDONLY | DIRECTORY | NO_FOLLOW,
    );
    handles.push(current);
    await assertDirectory(current, args.owner);
    let logical = args.canonicalRoot;
    for (const part of args.parentParts) {
      const nextPath = `${PROC_FD_ROOT}/${current.fd}/${part}`;
      logical = path.join(logical, part);
      const next = await withDirectoryStep(logical, async () => {
        let opened: FileHandle;
        let created = false;
        try {
          opened = await open(nextPath, fsConstants.O_RDONLY | DIRECTORY | NO_FOLLOW);
        } catch (error) {
          if (!args.createParents || (error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
          created = await mkdirUnlessExists(nextPath);
          opened = await open(nextPath, fsConstants.O_RDONLY | DIRECTORY | NO_FOLLOW);
        }
        handles.push(opened);
        if (created && args.owner) {
          await opened.chown(args.owner.uid, args.owner.gid);
        }
        await assertDirectory(opened, args.owner);
        return opened;
      });
      current = next;
    }
    return {
      entryParent: `${PROC_FD_ROOT}/${current.fd}`,
      handles,
    };
  } catch (error) {
    await closeAll(handles);
    throw error;
  }
};

const openPortableParent = async (args: {
  canonicalRoot: string;
  parentParts: string[];
  createParents: boolean;
  owner?: WorkspaceFileOwner;
}): Promise<{ entryParent: string; handles: FileHandle[] }> => {
  let current = args.canonicalRoot;
  for (const part of args.parentParts) {
    current = path.join(current, part);
    const assertExistingParent = async (): Promise<void> => {
      const metadata = await lstat(current);
      if (
        metadata.isSymbolicLink() ||
        !metadata.isDirectory() ||
        !ownedBy(metadata, args.owner)
      ) {
        throw new Error(
          "Workspace path contains a symbolic-link or foreign-owned parent.",
        );
      }
    };
    await withDirectoryStep(current, async () => {
      try {
        await assertExistingParent();
      } catch (error) {
        if (
          !args.createParents ||
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        ) {
          throw error;
        }
        if (!(await mkdirUnlessExists(current))) {
          await assertExistingParent();
          return;
        }
        const created = await open(
          current,
          fsConstants.O_RDONLY | DIRECTORY | NO_FOLLOW,
        );
        try {
          if (args.owner) {
            await created.chown(args.owner.uid, args.owner.gid);
          }
          await assertDirectory(created, args.owner);
        } finally {
          await created.close();
        }
      }
    });
  }
  return { entryParent: current, handles: [] };
};

const openWorkspaceFile = async (args: {
  filePath: string;
  workspaceRoot: string;
  flags: number;
  createParents?: boolean;
  mode?: number;
  owner?: WorkspaceFileOwner;
  expectedFileOwner?: WorkspaceFileOwner;
}): Promise<OpenedWorkspaceFile> => {
  const { lexicalRoot, relative } = relativeTarget(
    args.filePath,
    args.workspaceRoot,
  );
  const lexicalRootMetadata = await lstat(lexicalRoot);
  if (
    !lexicalRootMetadata.isDirectory() ||
    lexicalRootMetadata.isSymbolicLink() ||
    !ownedBy(lexicalRootMetadata, args.owner)
  ) {
    throw new Error("Shared session workspace root is not a directory.");
  }
  const canonicalRoot = await realpath(lexicalRoot);
  const rootMetadata = await lstat(canonicalRoot);
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new Error("Shared session workspace root is not a directory.");
  }
  const parts = relative.split(path.sep);
  const basename = parts.pop()!;
  const anchored =
    process.platform === "linux"
      ? await openLinuxParent({
          canonicalRoot,
          parentParts: parts,
          createParents: Boolean(args.createParents),
          ...(args.owner ? { owner: args.owner } : {}),
        })
      : await openPortableParent({
          canonicalRoot,
          parentParts: parts,
          createParents: Boolean(args.createParents),
          ...(args.owner ? { owner: args.owner } : {}),
        });
  const entryPath = path.join(anchored.entryParent, basename);
  let handle: FileHandle | undefined;
  try {
    handle = await open(entryPath, args.flags | NO_FOLLOW | NON_BLOCKING, args.mode);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      !ownedBy(metadata, args.expectedFileOwner)
    ) {
      throw new Error(
        "Workspace file must be a regular, singly linked, workspace-owned file.",
      );
    }
    return {
      displayPath: path.join(canonicalRoot, relative),
      entryPath,
      handle,
      parentHandles: anchored.handles,
    };
  } catch (error) {
    await closeAll(handle ? [...anchored.handles, handle] : anchored.handles);
    throw error;
  }
};

const sameInode = (
  left: Awaited<ReturnType<FileHandle["stat"]>>,
  right: Awaited<ReturnType<typeof lstat>>,
): boolean =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.nlink === 1 &&
  right.nlink === 1 &&
  right.isFile() &&
  !right.isSymbolicLink();

const sameAuthorizedIdentity = (
  actual: Awaited<ReturnType<FileHandle["stat"]>>,
  expected: WorkspaceFileIdentity,
): boolean =>
  actual.dev === expected.dev &&
  actual.ino === expected.ino &&
  actual.size === expected.size &&
  actual.mtimeMs === expected.mtimeMs &&
  actual.ctimeMs === expected.ctimeMs;

const assertEntryStillOpenedFile = async (
  opened: OpenedWorkspaceFile,
): Promise<void> => {
  const [openedMetadata, pathMetadata] = await Promise.all([
    opened.handle.stat(),
    lstat(opened.entryPath),
  ]);
  if (!sameInode(openedMetadata, pathMetadata)) {
    throw new Error("Workspace file changed while it was being authorized.");
  }
};

export type ReadBudget = number | ((head: Buffer) => number);

const BUDGET_HEAD_BYTES = 16;

const readBounded = async (
  handle: FileHandle,
  budget: ReadBudget,
): Promise<Buffer> => {
  const metadata = await handle.stat();
  let maxBytes = typeof budget === "number" ? budget : 0;
  if (typeof budget === "function" && metadata.isFile()) {
    const head = Buffer.alloc(Math.min(BUDGET_HEAD_BYTES, metadata.size));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    maxBytes = budget(head.subarray(0, bytesRead));
  }
  if (!metadata.isFile() || metadata.size > maxBytes) {
    throw new Error(`File too large to read safely (${metadata.size} bytes).`);
  }
  const output = Buffer.alloc(metadata.size);
  let offset = 0;
  while (offset < output.length) {
    const { bytesRead } = await handle.read(
      output,
      offset,
      output.length - offset,
      offset,
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  const finalMetadata = await handle.stat();
  if (
    offset !== output.length ||
    finalMetadata.size !== metadata.size ||
    finalMetadata.mtimeMs !== metadata.mtimeMs ||
    finalMetadata.ctimeMs !== metadata.ctimeMs
  ) {
    output.fill(0);
    throw new Error("Workspace file changed while it was being read.");
  }
  return output;
};

export const readWorkspaceFileNoFollow = async (
  filePath: string,
  workspaceRoot: string,
  maxBytes: ReadBudget,
  options: BoundaryHooks & { owner?: WorkspaceFileOwner } = {},
): Promise<{
  path: string;
  bytes: Buffer;
  stat: Awaited<ReturnType<FileHandle["stat"]>>;
}> => {
  const opened = await openWorkspaceFile({
    filePath,
    workspaceRoot,
    flags: fsConstants.O_RDONLY,
    ...(options.owner
      ? { owner: options.owner, expectedFileOwner: options.owner }
      : {}),
  });
  try {
    const stat = await opened.handle.stat();
    await options.afterOpen?.();
    const bytes = await readBounded(opened.handle, maxBytes);
    try {
      await assertEntryStillOpenedFile(opened);
    } catch (error) {
      bytes.fill(0);
      throw error;
    }
    return { path: opened.displayPath, bytes, stat };
  } finally {
    await closeAll([...opened.parentHandles, opened.handle]);
  }
};

export const withWorkspaceFileNoFollow = async <T>(
  filePath: string,
  workspaceRoot: string,
  use: (
    handle: FileHandle,
    stat: Awaited<ReturnType<FileHandle["stat"]>>,
  ) => Promise<T>,
  options: { owner?: WorkspaceFileOwner } = {},
): Promise<T> => {
  const opened = await openWorkspaceFile({
    filePath,
    workspaceRoot,
    flags: fsConstants.O_RDONLY,
    ...(options.owner
      ? { owner: options.owner, expectedFileOwner: options.owner }
      : {}),
  });
  try {
    const value = await use(opened.handle, await opened.handle.stat());
    await assertEntryStillOpenedFile(opened);
    return value;
  } finally {
    await closeAll([...opened.parentHandles, opened.handle]);
  }
};

export const statWorkspaceFileNoFollow = async (
  filePath: string,
  workspaceRoot: string,
  options: { owner?: WorkspaceFileOwner } = {},
): Promise<Awaited<ReturnType<FileHandle["stat"]>>> => {
  const opened = await openWorkspaceFile({
    filePath,
    workspaceRoot,
    flags: fsConstants.O_RDONLY,
    ...(options.owner
      ? { owner: options.owner, expectedFileOwner: options.owner }
      : {}),
  });
  try {
    const metadata = await opened.handle.stat();
    await assertEntryStillOpenedFile(opened);
    return metadata;
  } finally {
    await closeAll([...opened.parentHandles, opened.handle]);
  }
};

export type WorkspaceFileChunk = { offset: number; expected?: WorkspaceFileIdentity };

export const readWorkspaceChunkNoFollow = async (
  filePath: string,
  workspaceRoot: string,
  range: WorkspaceFileChunk,
  limit: number,
  options: { owner?: WorkspaceFileOwner } = {},
) => withWorkspaceFileNoFollow(filePath, workspaceRoot, async (handle, stat) => {
  if (range.offset > stat.size || (range.expected && !sameAuthorizedIdentity(stat, range.expected))) {
    throw new Error("The source file changed during transfer.");
  }
  const bytes = Buffer.alloc(Math.min(Number(stat.size) - range.offset, limit));
  let read = 0;
  while (read < bytes.length) {
    const { bytesRead } = await handle.read(bytes, read, bytes.length - read, range.offset + read);
    if (!bytesRead) throw new Error("The source file ended early.");
    read += bytesRead;
  }
  if (!sameAuthorizedIdentity(await handle.stat(), stat)) throw new Error("The source file changed during transfer.");
  return { bytes, stat };
}, options);

export const stageWorkspaceChunkNoFollow = async (
  filePath: string,
  workspaceRoot: string,
  range: WorkspaceFileChunk,
  bytes: Uint8Array,
  commitAs: string | undefined,
  options: { owner?: WorkspaceFileOwner } = {},
): Promise<WorkspaceFileIdentity> => {
  const opened = await openWorkspaceFile({
    filePath,
    workspaceRoot,
    flags: fsConstants.O_WRONLY | fsConstants.O_APPEND | (range.expected ? 0 : fsConstants.O_CREAT | fsConstants.O_EXCL),
    createParents: !range.expected,
    mode: 0o600,
    ...(options.owner ? { owner: options.owner, expectedFileOwner: options.owner } : {}),
  });
  try {
    const initial = await opened.handle.stat();
    if (initial.size !== range.offset || (range.expected && !sameAuthorizedIdentity(initial, range.expected))) {
      throw new Error("The partial file changed during transfer.");
    }
    await opened.handle.writeFile(bytes);
    const stat = await opened.handle.stat();
    if (stat.size !== range.offset + bytes.length) throw new Error("Incomplete file transfer.");
    await assertEntryStillOpenedFile(opened);
    if (commitAs !== undefined) {
      if (!commitAs || path.basename(commitAs) !== commitAs || commitAs === "." || commitAs === "..") {
        throw new Error("Invalid destination name.");
      }
      const destination = path.join(path.dirname(opened.entryPath), commitAs);
      const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (existing && (!existing.isFile() || !ownedBy(existing, options.owner))) {
        throw new Error("Can't replace a link, directory or foreign-owned file.");
      }
      await rename(opened.entryPath, destination);
    }
    return stat;
  } finally {
    await closeAll([...opened.parentHandles, opened.handle]);
  }
};

const writeWorkspaceBytesInternal = async (
  filePath: string,
  workspaceRoot: string,
  intended: Buffer,
  options: {
    exclusive?: boolean;
    hooks?: BoundaryHooks;
    owner?: WorkspaceFileOwner;
    expectedStat?: WorkspaceFileIdentity;
  } = {},
): Promise<string> => {
  const existingFlags = fsConstants.O_RDWR;
  const createFlags =
    fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL;
  let opened: OpenedWorkspaceFile;
  let created = false;
  if (options.exclusive) {
    opened = await openWorkspaceFile({
      filePath,
      workspaceRoot,
      flags: createFlags,
      createParents: true,
      mode: 0o666,
      ...(options.owner ? { owner: options.owner } : {}),
    });
    created = true;
  } else {
    try {
      opened = await openWorkspaceFile({
        filePath,
        workspaceRoot,
        flags: existingFlags,
        createParents: true,
        ...(options.owner
          ? { owner: options.owner, expectedFileOwner: options.owner }
          : {}),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      opened = await openWorkspaceFile({
        filePath,
        workspaceRoot,
        flags: createFlags,
        createParents: true,
        mode: 0o666,
        ...(options.owner ? { owner: options.owner } : {}),
      });
      created = true;
    }
  }

  try {
    if (
      options.expectedStat &&
      !sameAuthorizedIdentity(await opened.handle.stat(), options.expectedStat)
    ) {
      throw new Error("Workspace file changed after it was authorized.");
    }
    if (created && options.owner) {
      await opened.handle.chown(options.owner.uid, options.owner.gid);
    }
    await options.hooks?.afterOpen?.();
    await opened.handle.truncate(0);
    let offset = 0;
    while (offset < intended.length) {
      const { bytesWritten } = await opened.handle.write(
        intended,
        offset,
        intended.length - offset,
        offset,
      );
      if (bytesWritten === 0) {
        throw new Error("Workspace file write made no progress.");
      }
      offset += bytesWritten;
    }
    await opened.handle.truncate(intended.length);
    const verification = await readBounded(opened.handle, intended.length);
    const matches = Buffer.compare(verification, intended) === 0;
    verification.fill(0);
    if (!matches) {
      throw new Error("Workspace file write verification failed.");
    }
    await assertEntryStillOpenedFile(opened);
    return opened.displayPath;
  } finally {
    intended.fill(0);
    await closeAll([...opened.parentHandles, opened.handle]);
  }
};

export const writeWorkspaceBytesNoFollow = async (
  filePath: string,
  workspaceRoot: string,
  content: Uint8Array,
  options: {
    exclusive?: boolean;
    hooks?: BoundaryHooks;
    owner?: WorkspaceFileOwner;
    expectedStat?: WorkspaceFileIdentity;
  } = {},
): Promise<string> =>
  writeWorkspaceBytesInternal(
    filePath,
    workspaceRoot,
    Buffer.from(content),
    options,
  );

export const writeWorkspaceFileNoFollow = async (
  filePath: string,
  workspaceRoot: string,
  content: string,
  options: {
    exclusive?: boolean;
    hooks?: BoundaryHooks;
    owner?: WorkspaceFileOwner;
    expectedStat?: WorkspaceFileIdentity;
  } = {},
): Promise<string> =>
  writeWorkspaceBytesInternal(
    filePath,
    workspaceRoot,
    Buffer.from(content, "utf8"),
    options,
  );

export const unlinkWorkspaceFileNoFollow = async (
  filePath: string,
  workspaceRoot: string,
  options: BoundaryHooks & {
    owner?: WorkspaceFileOwner;
    expectedStat?: WorkspaceFileIdentity;
  } = {},
): Promise<string> => {
  const opened = await openWorkspaceFile({
    filePath,
    workspaceRoot,
    flags: fsConstants.O_RDONLY,
    ...(options.owner
      ? { owner: options.owner, expectedFileOwner: options.owner }
      : {}),
  });
  try {
    await options.afterOpen?.();
    if (
      options.expectedStat &&
      !sameAuthorizedIdentity(await opened.handle.stat(), options.expectedStat)
    ) {
      throw new Error("Workspace file changed after it was authorized.");
    }
    await assertEntryStillOpenedFile(opened);
    const { unlink } = await import("node:fs/promises");
    await unlink(opened.entryPath);
    return opened.displayPath;
  } finally {
    await closeAll([...opened.parentHandles, opened.handle]);
  }
};
