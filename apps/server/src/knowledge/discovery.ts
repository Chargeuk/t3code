// @effect-diagnostics nodeBuiltinImport:off -- Descriptor containment and open flags are not exposed by FileSystem.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { KnowledgeOperationError } from "../../../../packages/contracts/src/knowledge.ts";
import { splitNullSeparatedGitStdoutPaths } from "../vcs/GitVcsDriverCore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import type { KnowledgeDiscoveredFile, KnowledgeFileFilters } from "./types.ts";

const defaultFileFilters: KnowledgeFileFilters = {
  includes: [
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "json",
    "jsonc",
    "md",
    "mdx",
    "txt",
    "py",
    "java",
    "kt",
    "kts",
    "go",
    "rs",
    "rb",
    "php",
    "cs",
    "cpp",
    "cc",
    "c",
    "h",
    "hpp",
    "swift",
    "scala",
    "clj",
    "cljs",
    "edn",
    "sh",
    "bash",
    "zsh",
    "ps1",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "env",
    "sql",
  ],
  excludes: ["node_modules", ".git", "dist", "build", "coverage", "logs", "vendor", ".repos"],
};

export type IndexedFile = { readonly relPath: string; readonly fileHash: string };
export type ReadableDiscoveredFile = KnowledgeDiscoveredFile & {
  readonly identity: { readonly device: string; readonly inode: string };
};
export type DiscoveredFileHash = KnowledgeDiscoveredFile & { readonly fileHash: string };
export type DeltaPlan = {
  readonly unchanged: ReadonlyArray<IndexedFile>;
  readonly changed: ReadonlyArray<DiscoveredFileHash>;
  readonly added: ReadonlyArray<DiscoveredFileHash>;
  readonly deleted: ReadonlyArray<IndexedFile>;
};

// oxlint-disable-next-line t3code/no-global-process-runtime -- Descriptor path support is an OS property.
const isLinux = () => NodeOS.platform() === "linux";

const matchesExclude = (relPath: string, excludes: ReadonlyArray<string>) => {
  const segments = relPath.split("/");
  const base = segments.at(-1) ?? "";
  return excludes.some((pattern) => {
    if (!pattern) return false;
    return pattern.includes("*")
      ? base.endsWith(pattern.replace(/^\*/, ""))
      : segments.includes(pattern);
  });
};

export const findRepoRoot = Effect.fn("Knowledge.findRepoRoot")(function* (startPath: string) {
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const fs = yield* FileSystem.FileSystem;
  const vcs = yield* VcsProcess.VcsProcess;
  const normalized = yield* workspacePaths
    .normalizeWorkspaceRoot(startPath)
    .pipe(
      Effect.mapError(
        (cause) => new KnowledgeOperationError({ code: "source_unavailable", cause }),
      ),
    );
  const result = yield* vcs
    .run({
      operation: "Knowledge.findRepoRoot",
      command: "git",
      args: ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
      cwd: normalized,
      outputMode: "error",
      allowNonZeroExit: true,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const gitRoot = result?.stdout.replace(/\r?\n$/, "");
  const root =
    result?.exitCode === 0 && !result.stdoutTruncated && !result.stdoutInvalidUtf8 && gitRoot
      ? gitRoot
      : normalized;
  return yield* fs
    .realPath(root)
    .pipe(
      Effect.mapError(
        (cause) => new KnowledgeOperationError({ code: "source_unavailable", cause }),
      ),
    );
});

export const discoverFiles = Effect.fn("Knowledge.discoverFiles")(function* (
  startPath: string,
  filters?: KnowledgeFileFilters,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const root = yield* findRepoRoot(startPath);
  if (isLinux())
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.realpath("/proc/self/fd");
      },
      catch: (cause) => new KnowledgeOperationError({ code: "discovery_failed", cause }),
    });
  const includes = filters?.includes.length ? filters.includes : defaultFileFilters.includes;
  const excludes = [...new Set([...defaultFileFilters.excludes, ...(filters?.excludes ?? [])])];
  const hasGit = yield* fs
    .exists(path.join(root, ".git"))
    .pipe(
      Effect.mapError((cause) => new KnowledgeOperationError({ code: "discovery_failed", cause })),
    );
  const gitResult = hasGit
    ? yield* vcs
        .run({
          operation: "Knowledge.discoverFiles",
          command: "git",
          args: ["-c", "core.fsmonitor=false", "ls-files", "--cached", "-z"],
          cwd: root,
          outputMode: "error",
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  let relPaths: string[];
  if (gitResult?.exitCode === 0 && !gitResult.stdoutTruncated && !gitResult.stdoutInvalidUtf8) {
    relPaths = splitNullSeparatedGitStdoutPaths(gitResult);
  } else {
    relPaths = [];
    const directories = [root];
    const excludedSegments = excludes.filter((pattern) => !pattern.includes("*"));
    while (directories.length > 0) {
      const directory = directories.pop()!;
      const entries = yield* fs
        .readDirectoryEntries(directory)
        .pipe(
          Effect.mapError(
            (cause) => new KnowledgeOperationError({ code: "discovery_failed", cause }),
          ),
        );
      for (const entry of entries) {
        const absPath = path.join(directory, entry.name);
        const relPath = path.relative(root, absPath).split(path.sep).join("/");
        if (matchesExclude(relPath, excludedSegments)) continue;
        let type = entry.type;
        if (type === "Unknown") {
          const link = yield* fs.readLink(absPath).pipe(Effect.orElseSucceed(() => undefined));
          if (link !== undefined) continue;
          type = (yield* fs
            .stat(absPath)
            .pipe(
              Effect.mapError(
                (cause) => new KnowledgeOperationError({ code: "discovery_failed", cause }),
              ),
            )).type;
        }
        if (type === "Directory") directories.push(absPath);
        else if (type === "File") relPaths.push(relPath);
      }
    }
  }

  const files: ReadableDiscoveredFile[] = [];
  for (const relPath of [...new Set(relPaths)].sort()) {
    if (matchesExclude(relPath, excludes)) continue;
    const ext = path.extname(relPath).slice(1).toLowerCase();
    if (!includes.includes(ext)) continue;
    const absPath = yield* fs
      .realPath(path.resolve(root, relPath))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (absPath === undefined || !isWithinRoot(path, absPath, root)) continue;
    const admitted = yield* withGuardedFile(root, absPath, undefined, async (handle, stat) => {
      const buffer = new Uint8Array(2048);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, null);
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      return buffer.subarray(0, bytesRead).includes(0)
        ? undefined
        : {
            size: Number(stat.size),
            identity: { device: String(stat.dev), inode: String(stat.ino) },
          };
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (admitted) files.push({ absPath, relPath, ext, ...admitted });
  }
  return { root, files };
});

const withGuardedFile = Effect.fn("Knowledge.withGuardedFile")(function* <A>(
  root: string,
  absPath: string,
  identity: ReadableDiscoveredFile["identity"] | undefined,
  read: (handle: NodeFSP.FileHandle, stat: NodeFS.BigIntStats) => Promise<A>,
) {
  const path = yield* Path.Path;
  return yield* Effect.tryPromise({
    try: async () => {
      if (!isWithinRoot(path, absPath, root)) throw new Error("File is outside the root");
      const before = isLinux() ? undefined : await NodeFSP.lstat(absPath, { bigint: true });
      if (
        before &&
        (!before.isFile() || before.ino === 0n || (await NodeFSP.realpath(absPath)) !== absPath)
      ) {
        throw new Error("File identity could not be validated");
      }
      const handle = await NodeFSP.open(
        absPath,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const stat = await handle.stat({ bigint: true });
        if (
          !stat.isFile() ||
          stat.ino === 0n ||
          (identity &&
            (String(stat.dev) !== identity.device || String(stat.ino) !== identity.inode)) ||
          (before && (stat.dev !== before.dev || stat.ino !== before.ino)) ||
          (isLinux() && (await NodeFSP.realpath(`/proc/self/fd/${handle.fd}`)) !== absPath)
        ) {
          throw new Error("File identity could not be validated");
        }
        return await read(handle, stat);
      } finally {
        await handle.close();
      }
    },
    catch: (cause) => new KnowledgeOperationError({ code: "file_read_failed", cause }),
  });
});

export const readDiscoveredFile = Effect.fn("Knowledge.readDiscoveredFile")(function* (
  root: string,
  file: ReadableDiscoveredFile,
) {
  return yield* withGuardedFile(root, file.absPath, file.identity, (handle) => handle.readFile());
});

export const hashFile = Effect.fn("Knowledge.hashFile")(function* (
  root: string,
  file: ReadableDiscoveredFile,
) {
  const bytes = yield* readDiscoveredFile(root, file);
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
});

const byRelPath = (a: IndexedFile, b: IndexedFile) => a.relPath.localeCompare(b.relPath);

export function buildDeltaPlan(params: {
  readonly previous: ReadonlyArray<IndexedFile>;
  readonly discovered: ReadonlyArray<DiscoveredFileHash>;
}): DeltaPlan {
  const previous = new Map(params.previous.map((file) => [file.relPath, file]));
  const discovered = new Map<string, DiscoveredFileHash>();
  for (const file of [...params.discovered].sort(byRelPath)) {
    if (!discovered.has(file.relPath)) discovered.set(file.relPath, file);
  }
  const unchanged: IndexedFile[] = [];
  const changed: DiscoveredFileHash[] = [];
  const added: DiscoveredFileHash[] = [];
  for (const file of discovered.values()) {
    const before = previous.get(file.relPath);
    if (!before) added.push(file);
    else if (before.fileHash !== file.fileHash) changed.push(file);
    else unchanged.push(before);
  }
  const deleted = params.previous.filter((file) => !discovered.has(file.relPath));
  return {
    unchanged: unchanged.sort(byRelPath),
    changed: changed.sort(byRelPath),
    added: added.sort(byRelPath),
    deleted: deleted.sort(byRelPath),
  };
}
