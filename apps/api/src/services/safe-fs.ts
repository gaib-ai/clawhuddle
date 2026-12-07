import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Safe filesystem primitives for accessing files inside untrusted,
 * agent-writable container bind mounts (OpenClaw `/root/.openclaw`, Hermes
 * `/opt/data`).
 *
 * Agents inside containers can replace files or subdirectories with symlinks
 * pointing at other tenants' directories or host files such as `/data/db.sqlite`.
 * Every API-side read, write, rename, and SQLite open beneath a gateway mount
 * must go through these helpers so symlinks and non-regular files are rejected
 * without following them.
 */

export class UnsafeGatewayPathError extends Error {
  code = "unsafe_gateway_path" as const;
  constructor(
    public readonly targetPath: string,
    reason: string,
  ) {
    super(`Refused unsafe path in gateway directory (${reason})`);
    this.name = "UnsafeGatewayPathError";
  }
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const USE_PROC_FD = process.platform === "linux" && fs.existsSync("/proc/self/fd");

/** chown/fchown that tolerates non-root environments (local dev, unit tests). */
function fchownSafe(fd: number, uid?: number, gid?: number): void {
  if (uid === undefined || gid === undefined) return;
  try {
    fs.fchownSync(fd, uid, gid);
  } catch (err: any) {
    if (err?.code !== "EPERM") throw err;
  }
}

function chownNoFollowSafe(target: string, uid?: number, gid?: number): void {
  if (uid === undefined || gid === undefined) return;
  try {
    fs.lchownSync(target, uid, gid);
  } catch (err: any) {
    if (err?.code !== "EPERM") throw err;
  }
}

/** Validate and split a relative path inside a mount root. */
function normalizeSegments(relPath: string): string[] {
  if (!relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
    throw new UnsafeGatewayPathError(relPath, "invalid relative path");
  }
  const parts = relPath.split(/[\\/]+/);
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new UnsafeGatewayPathError(relPath, "path traversal segment");
  }
  return parts;
}

/** Returns true iff `candidate` equals `realRoot` or lies strictly beneath it. */
function isWithin(realRoot: string, candidate: string): boolean {
  return candidate === realRoot || candidate.startsWith(realRoot + path.sep);
}

/** Ensures `rootDir` is an existing real directory (not a symlink) and returns its realpath. */
export function assertRealRoot(rootDir: string, createIfMissing = false): string {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(rootDir);
  } catch (err: any) {
    if (err?.code === "ENOENT" && createIfMissing) {
      fs.mkdirSync(rootDir, { recursive: true });
      st = fs.lstatSync(rootDir);
    } else {
      throw err;
    }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new UnsafeGatewayPathError(rootDir, "gateway root is not a real directory");
  }
  return fs.realpathSync(rootDir);
}

/**
 * Ensures the API-private staging directory exists on the same volume as
 * `dataDir` (never mounted into any container).
 */
export function ensurePrivateStagingDir(dataDir: string): string {
  const dir = path.join(dataDir, ".clawhuddle-staging");
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(dir);
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (!st) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    st = fs.lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new UnsafeGatewayPathError(dir, "staging directory is not a real directory");
  }
  return dir;
}

/**
 * Creates a brand-new 0600 file inside an API-private staging directory using
 * O_CREAT | O_EXCL | O_NOFOLLOW and returns its path.
 */
export function createPrivateTempFile(
  dataDir: string,
  prefix: string,
  content: string | Buffer,
  opts: { mode?: number; uid?: number; gid?: number } = {},
): string {
  const dir = ensurePrivateStagingDir(dataDir);
  const mode = opts.mode ?? 0o600;
  const filePath = path.join(dir, `${prefix}-${crypto.randomBytes(12).toString("hex")}`);
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
    mode,
  );
  try {
    writeAll(fd, Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8"));
    fs.fchmodSync(fd, mode);
    fchownSafe(fd, opts.uid, opts.gid);
  } catch (err) {
    fs.rmSync(filePath, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  return filePath;
}

function writeAll(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.length) {
    offset += fs.writeSync(fd, buf, offset, buf.length - offset);
  }
}

function isSymlinkOrTypeError(err: any): boolean {
  return err?.code === "ELOOP" || err?.code === "ENOTDIR" || err?.code === "EISDIR";
}

interface WalkOptions {
  createDirs?: boolean;
  dirMode?: number;
  dirUid?: number;
  dirGid?: number;
}

/**
 * Runs `fn` with the parent directory of `relPath` verified against symlink
 * traversal. On Linux, walks segment by segment via pinned directory fds and
 * `/proc/self/fd/<fd>/<seg>` (immune to concurrent parent-directory swap races);
 * on macOS, validates every segment with `lstatSync` + `realpathSync`.
 */
function withVerifiedParent<T>(
  rootDir: string,
  relPath: string,
  opts: WalkOptions,
  fn: (ctx: { parentPath: string; fileName: string; realRoot: string; isTopLevel: boolean }) => T,
): T {
  const segments = normalizeSegments(relPath);
  const realRoot = assertRealRoot(rootDir, opts.createDirs === true);
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];
  const dirMode = opts.dirMode ?? 0o755;

  if (USE_PROC_FD) {
    const dirFlags = fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
    let curFd: number;
    try {
      curFd = fs.openSync(realRoot, dirFlags);
    } catch (err: any) {
      if (isSymlinkOrTypeError(err)) throw new UnsafeGatewayPathError(realRoot, err.code);
      throw err;
    }
    try {
      for (const seg of parentSegments) {
        const step = `/proc/self/fd/${curFd}/${seg}`;
        let nextFd: number;
        try {
          nextFd = fs.openSync(step, dirFlags);
        } catch (err: any) {
          if (err?.code === "ENOENT" && opts.createDirs) {
            fs.mkdirSync(step, { mode: dirMode });
            nextFd = fs.openSync(step, dirFlags);
            fchownSafe(nextFd, opts.dirUid, opts.dirGid);
          } else if (isSymlinkOrTypeError(err)) {
            throw new UnsafeGatewayPathError(path.join(rootDir, relPath), `symlink or non-directory at ${seg}`);
          } else {
            throw err;
          }
        }
        fs.closeSync(curFd);
        curFd = nextFd;
      }
      return fn({
        parentPath: `/proc/self/fd/${curFd}`,
        fileName,
        realRoot,
        isTopLevel: parentSegments.length === 0,
      });
    } finally {
      fs.closeSync(curFd);
    }
  }

  // POSIX fallback (macOS local dev & unit tests)
  let cur = realRoot;
  for (const seg of parentSegments) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err: any) {
      if (err?.code === "ENOENT" && opts.createDirs) {
        fs.mkdirSync(cur, { mode: dirMode });
        st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new UnsafeGatewayPathError(cur, "created parent is not a real directory");
        }
        chownNoFollowSafe(cur, opts.dirUid, opts.dirGid);
      } else {
        throw err;
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UnsafeGatewayPathError(cur, `symlink or non-directory at ${seg}`);
    }
  }
  const parentReal = fs.realpathSync(cur);
  if (!isWithin(realRoot, parentReal)) {
    throw new UnsafeGatewayPathError(cur, "parent escapes gateway root");
  }
  return fn({
    parentPath: parentReal,
    fileName,
    realRoot,
    isTopLevel: parentSegments.length === 0,
  });
}

/**
 * Reads a UTF-8 regular file inside `rootDir` without following symlinks.
 * Returns `null` when the root, parent directory, or file does not exist.
 * Throws `UnsafeGatewayPathError` if any path component is a symlink or non-file.
 */
export function readFileInRoot(rootDir: string, relPath: string): string | null {
  try {
    return withVerifiedParent(rootDir, relPath, { createDirs: false }, ({ parentPath, fileName }) => {
      const target = path.join(parentPath, fileName);
      let fd: number;
      try {
        fd = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW);
      } catch (err: any) {
        if (err?.code === "ENOENT") return null;
        if (isSymlinkOrTypeError(err)) throw new UnsafeGatewayPathError(path.join(rootDir, relPath), err.code);
        throw err;
      }
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          throw new UnsafeGatewayPathError(path.join(rootDir, relPath), "target is not a regular file");
        }
        return fs.readFileSync(fd, "utf-8");
      } finally {
        fs.closeSync(fd);
      }
    });
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Returns true iff `relPath` exists inside `rootDir` as a real regular file
 * with no symlink in its path. Never follows symlinks.
 */
export function isRegularFileInRoot(rootDir: string, relPath: string): boolean {
  try {
    return withVerifiedParent(rootDir, relPath, { createDirs: false }, ({ parentPath, fileName }) => {
      const st = fs.lstatSync(path.join(parentPath, fileName));
      return !st.isSymbolicLink() && st.isFile();
    });
  } catch {
    return false;
  }
}

export interface WriteInRootOptions {
  mode?: number;
  uid?: number;
  gid?: number;
  createDirs?: boolean;
  dirMode?: number;
  dirUid?: number;
  dirGid?: number;
  /**
   * API-private data dir used to stage atomic renames for top-level files
   * (e.g. `openclaw.json`). Never inside `rootDir`.
   */
  stagingBaseDir?: string;
}

/**
 * Writes a UTF-8 regular file inside `rootDir` without following symlinks.
 *
 * - Rejects any pre-existing symlink or non-regular file at the destination
 *   or along its parent directory chain (`UnsafeGatewayPathError`).
 * - Top-level files with `stagingBaseDir` are staged in an API-private
 *   directory with `O_CREAT | O_EXCL | O_NOFOLLOW` and atomically renamed into
 *   place (POSIX `rename` never follows a final-component symlink, and the
 *   mount root cannot be replaced by the container).
 * - Nested files are opened via the pinned parent directory with `O_NOFOLLOW`,
 *   verified as regular files via `fstat` BEFORE truncation, then written and
 *   chmod/chown'd via the open file descriptor.
 */
export function writeFileInRoot(
  rootDir: string,
  relPath: string,
  content: string,
  opts: WriteInRootOptions = {},
): void {
  const mode = opts.mode ?? 0o644;
  const buf = Buffer.from(content, "utf-8");

  withVerifiedParent(
    rootDir,
    relPath,
    {
      createDirs: opts.createDirs ?? true,
      dirMode: opts.dirMode,
      dirUid: opts.dirUid,
      dirGid: opts.dirGid,
    },
    ({ parentPath, fileName, realRoot, isTopLevel }) => {
      const target = path.join(parentPath, fileName);

      // Fail closed if the destination already exists as a symlink or non-regular file.
      try {
        const existing = fs.lstatSync(target);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new UnsafeGatewayPathError(path.join(rootDir, relPath), "destination is not a regular file");
        }
      } catch (err: any) {
        if (err instanceof UnsafeGatewayPathError) throw err;
        if (err?.code !== "ENOENT") throw err;
      }

      if (isTopLevel && opts.stagingBaseDir) {
        const staged = createPrivateTempFile(opts.stagingBaseDir, "stage", buf, {
          mode,
          uid: opts.uid,
          gid: opts.gid,
        });
        try {
          fs.renameSync(staged, path.join(realRoot, fileName));
          return;
        } catch (err: any) {
          fs.rmSync(staged, { force: true });
          // Cross-device fallback (e.g. dev setups with separate mounts)
          if (err?.code !== "EXDEV") throw err;
        }
      }

      // Descriptor-based no-follow write (no O_TRUNC until fstat proves regular file).
      let fd: number;
      try {
        fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | O_NOFOLLOW, mode);
      } catch (err: any) {
        if (isSymlinkOrTypeError(err)) {
          throw new UnsafeGatewayPathError(path.join(rootDir, relPath), err.code);
        }
        throw err;
      }
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          throw new UnsafeGatewayPathError(path.join(rootDir, relPath), "opened target is not a regular file");
        }
        fs.ftruncateSync(fd, 0);
        writeAll(fd, buf);
        fs.fchmodSync(fd, mode);
        fchownSafe(fd, opts.uid, opts.gid);
      } finally {
        fs.closeSync(fd);
      }
    },
  );
}

/** Writes only when the existing regular file differs; rejects symlinks on read and write. */
export function writeIfChangedInRoot(
  rootDir: string,
  relPath: string,
  content: string,
  opts: WriteInRootOptions = {},
): boolean {
  const current = readFileInRoot(rootDir, relPath);
  if (current === content) return false;
  writeFileInRoot(rootDir, relPath, content, opts);
  return true;
}

/**
 * Ensures a directory inside `rootDir` exists as a real directory (not a
 * symlink), creating intermediate segments one at a time.
 */
export function ensureDirInRoot(
  rootDir: string,
  relDir: string,
  opts: { mode?: number; uid?: number; gid?: number } = {},
): string {
  const segments = normalizeSegments(relDir);
  const realRoot = assertRealRoot(rootDir, true);
  const mode = opts.mode ?? 0o755;
  let cur = realRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        fs.mkdirSync(cur, { mode });
        st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new UnsafeGatewayPathError(cur, "created directory is not a real directory");
        }
        chownNoFollowSafe(cur, opts.uid, opts.gid);
      } else {
        throw err;
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UnsafeGatewayPathError(cur, `symlink or non-directory at ${seg}`);
    }
  }
  const real = fs.realpathSync(cur);
  if (!isWithin(realRoot, real)) {
    throw new UnsafeGatewayPathError(cur, "directory escapes gateway root");
  }
  return real;
}

/**
 * Safely renames a regular file within the same parent directory inside
 * `rootDir`, rejecting symlinks along the parent chain or on either endpoint.
 * Returns false if `fromRel` does not exist.
 */
export function renameInRoot(rootDir: string, fromRel: string, toRel: string): boolean {
  const fromSegs = normalizeSegments(fromRel);
  const toSegs = normalizeSegments(toRel);
  if (
    fromSegs.length !== toSegs.length ||
    fromSegs.slice(0, -1).some((s, i) => s !== toSegs[i])
  ) {
    throw new UnsafeGatewayPathError(fromRel, "rename across different directories is not supported");
  }

  let realRoot: string;
  try {
    realRoot = assertRealRoot(rootDir, false);
  } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }

  let cur = realRoot;
  for (const seg of fromSegs.slice(0, -1)) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err: any) {
      if (err?.code === "ENOENT") return false;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UnsafeGatewayPathError(cur, `symlink or non-directory at ${seg}`);
    }
  }
  const parentReal = fs.realpathSync(cur);
  if (!isWithin(realRoot, parentReal)) {
    throw new UnsafeGatewayPathError(cur, "parent escapes gateway root");
  }

  const fromPath = path.join(parentReal, fromSegs[fromSegs.length - 1]);
  const toPath = path.join(parentReal, toSegs[toSegs.length - 1]);

  let fromStat: fs.Stats;
  try {
    fromStat = fs.lstatSync(fromPath);
  } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  if (fromStat.isSymbolicLink() || !fromStat.isFile()) {
    throw new UnsafeGatewayPathError(fromPath, "rename source is not a regular file");
  }

  try {
    const toStat = fs.lstatSync(toPath);
    if (toStat.isSymbolicLink() || !toStat.isFile()) {
      throw new UnsafeGatewayPathError(toPath, "rename destination is not a regular file");
    }
  } catch (err: any) {
    if (err instanceof UnsafeGatewayPathError) throw err;
    if (err?.code !== "ENOENT") throw err;
  }

  fs.renameSync(fromPath, toPath);
  return true;
}

/**
 * Verifies a SQLite database file inside `rootDir` (and any companion `-wal` /
 * `-shm` sidecar files) contains no symlinks and resolves inside `rootDir`.
 * Returns the canonical path, or `null` when the database does not exist.
 */
export function resolveSafeSqliteInRoot(rootDir: string, relPath: string): string | null {
  const segments = normalizeSegments(relPath);
  let realRoot: string;
  try {
    realRoot = assertRealRoot(rootDir, false);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }

  let cur = realRoot;
  for (const seg of segments.slice(0, -1)) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err: any) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UnsafeGatewayPathError(cur, `symlink or non-directory at ${seg}`);
    }
  }

  const parentReal = fs.realpathSync(cur);
  if (!isWithin(realRoot, parentReal)) {
    throw new UnsafeGatewayPathError(cur, "sqlite parent escapes gateway root");
  }

  const filePath = path.join(parentReal, segments[segments.length - 1]);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new UnsafeGatewayPathError(filePath, "sqlite target is not a regular file");
  }

  // Sidecar files opened implicitly by SQLite must also not be symlinks.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = `${filePath}${suffix}`;
    try {
      const sideStat = fs.lstatSync(sidecar);
      if (sideStat.isSymbolicLink() || !sideStat.isFile()) {
        throw new UnsafeGatewayPathError(sidecar, `sqlite sidecar ${suffix} is not a regular file`);
      }
    } catch (err: any) {
      if (err instanceof UnsafeGatewayPathError) throw err;
      if (err?.code !== "ENOENT") throw err;
    }
  }

  const realFile = fs.realpathSync(filePath);
  if (!isWithin(realRoot, realFile)) {
    throw new UnsafeGatewayPathError(filePath, "sqlite target escapes gateway root");
  }
  return realFile;
}

/**
 * Atomic write for API-private files (outside any agent-writable mount),
 * using an unpredictable `O_CREAT | O_EXCL | O_NOFOLLOW` temp file.
 */
export function writePrivateFile(
  filePath: string,
  content: string,
  opts: { mode?: number; dirMode?: number; uid?: number; gid?: number } = {},
): boolean {
  let current: string | null = null;
  try {
    current = fs.readFileSync(filePath, "utf-8");
  } catch {
    // missing
  }
  if (current === content) return false;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: opts.dirMode ?? 0o700 });
  const mode = opts.mode ?? 0o600;
  const tmp = path.join(dir, `.tmp-${crypto.randomBytes(12).toString("hex")}`);
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
    mode,
  );
  try {
    writeAll(fd, Buffer.from(content, "utf-8"));
    fs.fchmodSync(fd, mode);
    fchownSafe(fd, opts.uid, opts.gid);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return true;
}
