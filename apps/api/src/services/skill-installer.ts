import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Skill } from '@clawhuddle/shared';
import { ensureDirInRoot, UnsafeGatewayPathError } from './safe-fs.js';

const MAX_CONCURRENT_GIT_OPS = Number(process.env.MAX_CONCURRENT_GIT_OPS) || 4;
const MAX_ORG_GIT_OPS = Number(process.env.MAX_ORG_GIT_OPS) || 2;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_PULL_TIMEOUT_MS = 30_000;
const DEFAULT_CLONE_TIMEOUT_MS = 60_000;
const SIGKILL_GRACE_MS = 1_500;
const MAX_SCAN_DEPTH = 10;
const MAX_SCAN_ENTRIES = 5_000;
const MAX_SCAN_RESULTS = 200;

export class GitDestinationError extends Error {
  constructor(message = 'Git repository URL is not allowed') {
    super(message);
    this.name = 'GitDestinationError';
  }
}

export class GitConcurrencyError extends Error {
  constructor(message = 'Too many skill repository operations in progress; please try again shortly') {
    super(message);
    this.name = 'GitConcurrencyError';
  }
}

function getDataDir(): string {
  return process.env.DATA_DIR || path.resolve('./data');
}

function getRepoDir(gitUrl: string): string {
  const hash = crypto.createHash('sha256').update(gitUrl).digest('hex').slice(0, 16);
  return path.join(getDataDir(), 'skill-repos', hash);
}

// --- IP & destination policy (SSRF protection) ------------------------------

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function isPublicIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return false; // 0.0.0.0/8 unspecified
  if (a === 10) return false; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}

function expandIpv6(raw: string): number[] | null {
  if (raw.includes('%')) return null; // reject zone-scoped link-local addresses
  let addr = raw.toLowerCase();
  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) into two hex groups
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const parts = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
    groups.push(parseInt(p, 16));
  }
  return groups;
}

export function isPublicIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const octets = parseIpv4Octets(ip);
    return octets !== null && isPublicIpv4(octets);
  }
  if (family === 6) {
    const g = expandIpv6(ip);
    if (!g) return false;
    // IPv4-mapped ::ffff:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPublicIpv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPublicIpv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
    }
    // Only allow global unicast 2000::/3
    if ((g[0] & 0xe000) !== 0x2000) return false;
    // Reject documentation 2001:db8::/32, Teredo 2001::/32, ORCHID 2001:10::/28 & 2001:20::/28, 6to4 2002::/16
    if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0x0000 || (g[1] >= 0x0010 && g[1] <= 0x002f))) {
      return false;
    }
    if (g[0] === 0x2002) return false;
    return true;
  }
  return false;
}

function normalizeOrigin(protocol: string, hostname: string, port: number): string {
  const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  return `${protocol.toLowerCase()}//${host.toLowerCase()}:${port}`;
}

function parseAllowedGitOrigins(raw = process.env.ALLOWED_GIT_ORIGINS): Set<string> {
  const set = new Set<string>();
  if (!raw) return set;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (/^git@/i.test(trimmed)) {
      set.add(trimmed.toLowerCase());
      continue;
    }
    try {
      const u = new URL(trimmed);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
      const host = u.hostname.replace(/^\[|\]$/g, '');
      set.add(normalizeOrigin(u.protocol, host, port));
    } catch {
      // ignore malformed allowlist entry
    }
  }
  return set;
}

function isDisallowedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal');
}

interface ResolvedDestination {
  ip: string;
  family: 4 | 6;
  port: number;
  origin: string;
  allowlisted: boolean;
}

async function resolveAndValidateHttpDestination(
  protocol: 'http:' | 'https:',
  rawHostname: string,
  port: number,
  allowedOrigins: Set<string>,
): Promise<ResolvedDestination> {
  const hostname = rawHostname.replace(/^\[|\]$/g, '');
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new GitDestinationError();
  }
  const origin = normalizeOrigin(protocol, hostname, port);
  const allowlisted = allowedOrigins.has(origin);

  if (!allowlisted) {
    const defaultPort = protocol === 'https:' ? 443 : 80;
    if (port !== defaultPort) {
      throw new GitDestinationError();
    }
    if (isDisallowedHostname(hostname)) {
      throw new GitDestinationError();
    }
  }

  const literalFamily = net.isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!allowlisted && !isPublicIp(hostname)) {
      throw new GitDestinationError();
    }
    return { ip: hostname, family: literalFamily, port, origin, allowlisted };
  }

  let records: dns.LookupAddress[];
  try {
    records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new GitDestinationError('Git repository host could not be resolved');
  }
  if (!records.length) {
    throw new GitDestinationError('Git repository host could not be resolved');
  }
  if (!allowlisted && records.some((r) => !isPublicIp(r.address))) {
    throw new GitDestinationError();
  }
  return {
    ip: records[0].address,
    family: records[0].family === 6 ? 6 : 4,
    port,
    origin,
    allowlisted,
  };
}

export interface ParsedGitUrl {
  kind: 'http' | 'ssh';
  normalizedUrl: string;
  initialOrigin: string;
}

/**
 * Validates a Git URL and its resolved destination before any network call.
 * Rejects non-HTTP(S)/SCP-SSH transports, non-standard ports, and private,
 * loopback, link-local, or reserved IP destinations unless explicitly listed in
 * `ALLOWED_GIT_ORIGINS`.
 */
export async function validateGitUrl(gitUrl: string): Promise<ParsedGitUrl> {
  if (!gitUrl || typeof gitUrl !== 'string' || /[\r\n\0]/.test(gitUrl) || gitUrl.startsWith('-')) {
    throw new GitDestinationError('Invalid git URL');
  }
  const allowedOrigins = parseAllowedGitOrigins();

  if (/^https?:\/\//i.test(gitUrl)) {
    let u: URL;
    try {
      u = new URL(gitUrl);
    } catch {
      throw new GitDestinationError('Invalid git URL');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new GitDestinationError('Invalid git URL');
    }
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    const dest = await resolveAndValidateHttpDestination(u.protocol, u.hostname, port, allowedOrigins);
    return { kind: 'http', normalizedUrl: u.toString(), initialOrigin: dest.origin };
  }

  const sshMatch = /^git@([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):([^\s]+)$/.exec(gitUrl);
  if (sshMatch) {
    const rawHost = sshMatch[1].replace(/^\[|\]$/g, '');
    const repoPath = sshMatch[2];
    if (!repoPath || repoPath.startsWith('-')) {
      throw new GitDestinationError('Invalid git URL');
    }
    const sshOrigin = `git@${rawHost.toLowerCase()}`;
    const allowlisted = allowedOrigins.has(sshOrigin);
    if (!allowlisted) {
      if (isDisallowedHostname(rawHost)) throw new GitDestinationError();
      const literalFamily = net.isIP(rawHost);
      if (literalFamily) {
        if (!isPublicIp(rawHost)) throw new GitDestinationError();
      } else {
        let records: dns.LookupAddress[];
        try {
          records = await dns.promises.lookup(rawHost, { all: true, verbatim: true });
        } catch {
          throw new GitDestinationError('Git repository host could not be resolved');
        }
        if (!records.length || records.some((r) => !isPublicIp(r.address))) {
          throw new GitDestinationError();
        }
      }
    }
    return { kind: 'ssh', normalizedUrl: gitUrl, initialOrigin: sshOrigin };
  }

  throw new GitDestinationError('Invalid git URL');
}

// --- Ephemeral validating HTTP/CONNECT proxy --------------------------------
// Routes every Git HTTP(S) connection (including redirects) through a single
// per-invocation loopback proxy that resolves DNS once, enforces the IP/port
// policy on every hop, connects directly to the validated IP (preventing DNS
// rebinding), and strips Authorization across redirect origins.

interface ValidatingProxy {
  url: string;
  close: () => Promise<void>;
}

function parseAuthority(authority: string, defaultPort: number): { hostname: string; port: number } | null {
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']');
    if (closeBracket === -1) return null;
    const hostname = authority.slice(1, closeBracket);
    const rest = authority.slice(closeBracket + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : defaultPort;
    return Number.isInteger(port) ? { hostname, port } : null;
  }
  const colon = authority.lastIndexOf(':');
  if (colon === -1) return { hostname: authority, port: defaultPort };
  const hostname = authority.slice(0, colon);
  const port = Number(authority.slice(colon + 1));
  return Number.isInteger(port) ? { hostname, port } : null;
}

async function startValidatingGitProxy(initialOrigin: string): Promise<ValidatingProxy> {
  const allowedOrigins = parseAllowedGitOrigins();
  const sockets = new Set<net.Socket>();

  const server = http.createServer(async (req, res) => {
    try {
      const targetUrl = new URL(req.url || '');
      if (targetUrl.protocol !== 'http:') {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('Forbidden protocol');
        return;
      }
      const port = targetUrl.port ? Number(targetUrl.port) : 80;
      const dest = await resolveAndValidateHttpDestination('http:', targetUrl.hostname, port, allowedOrigins);

      const headers: http.OutgoingHttpHeaders = { ...req.headers };
      delete headers['proxy-connection'];
      delete headers['proxy-authorization'];
      headers.host = targetUrl.host;
      if (dest.origin !== initialOrigin) {
        delete headers.authorization;
      }

      const upstream = http.request(
        {
          host: dest.ip,
          family: dest.family,
          port: dest.port,
          method: req.method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('Bad Gateway');
      });
      req.pipe(upstream);
    } catch {
      if (!res.headersSent) res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Forbidden destination');
    }
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  server.on('connect', async (req, clientSocket, head) => {
    sockets.add(clientSocket as net.Socket);
    clientSocket.on('close', () => sockets.delete(clientSocket as net.Socket));
    try {
      const parsed = parseAuthority(req.url || '', 443);
      if (!parsed) throw new GitDestinationError();
      const dest = await resolveAndValidateHttpDestination('https:', parsed.hostname, parsed.port, allowedOrigins);
      const upstream = net.connect({ host: dest.ip, family: dest.family, port: dest.port });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));

      upstream.once('connect', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => {
        if (!clientSocket.destroyed) {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
        }
      });
      clientSocket.on('error', () => upstream.destroy());
    } catch {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

// --- Async Git runner with process-group timeout & concurrency limits -------

let activeGlobalGitOps = 0;
const activeOrgGitOps = new Map<string, number>();
const repoLocks = new Map<string, Promise<void>>();

async function withConcurrencySlot<T>(orgId: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (activeGlobalGitOps >= MAX_CONCURRENT_GIT_OPS) {
    throw new GitConcurrencyError();
  }
  const orgCount = orgId ? activeOrgGitOps.get(orgId) ?? 0 : 0;
  if (orgId && orgCount >= MAX_ORG_GIT_OPS) {
    throw new GitConcurrencyError();
  }
  activeGlobalGitOps++;
  if (orgId) activeOrgGitOps.set(orgId, orgCount + 1);
  try {
    return await fn();
  } finally {
    activeGlobalGitOps--;
    if (orgId) {
      const next = (activeOrgGitOps.get(orgId) ?? 1) - 1;
      if (next <= 0) activeOrgGitOps.delete(orgId);
      else activeOrgGitOps.set(orgId, next);
    }
  }
}

async function withRepoLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(repoDir) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => current, () => current);
  repoLocks.set(repoDir, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(repoDir) === tail) {
      repoLocks.delete(repoDir);
    }
  }
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, signal);
    } else {
      process.kill(pid, signal);
    }
  } catch {
    // already exited
  }
}

function runGitAsync(
  args: string[],
  opts: { cwd?: string; timeoutMs: number; proxyUrl?: string },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    // Never let ambient proxy/NO_PROXY env bypass our validating proxy
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
      delete env[k];
    }

    const prefixArgs = [
      '-c', 'protocol.allow=never',
      '-c', 'protocol.http.allow=always',
      '-c', 'protocol.https.allow=always',
      '-c', 'protocol.ssh.allow=always',
      '-c', 'submodule.recurse=false',
    ];
    if (opts.proxyUrl) {
      prefixArgs.push('-c', `http.proxy=${opts.proxyUrl}`);
    }

    const child = spawn('git', [...prefixArgs, ...args], {
      cwd: opts.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const onChunk = (target: 'stdout' | 'stderr', chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (target === 'stdout') {
        if (stdout.length < MAX_GIT_OUTPUT_BYTES) {
          stdout += text.slice(0, MAX_GIT_OUTPUT_BYTES - stdout.length);
        }
      } else if (stderr.length < MAX_GIT_OUTPUT_BYTES) {
        stderr += text.slice(0, MAX_GIT_OUTPUT_BYTES - stderr.length);
      }
    };

    child.stdout?.on('data', (c: Buffer) => onChunk('stdout', c));
    child.stderr?.on('data', (c: Buffer) => onChunk('stderr', c));

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        killProcessGroup(child.pid, 'SIGTERM');
        killTimer = setTimeout(() => {
          if (child.pid) killProcessGroup(child.pid, 'SIGKILL');
        }, SIGKILL_GRACE_MS);
        killTimer.unref();
      }
    }, opts.timeoutMs);
    timer.unref();

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    child.once('error', (err) => {
      cleanup();
      reject(err);
    });

    child.once('close', (code, signal) => {
      cleanup();
      if (timedOut) {
        reject(new Error(`git timed out after ${Math.round(opts.timeoutMs / 1000)}s`));
        return;
      }
      if (code !== 0) {
        if (/403|Forbidden/i.test(stderr)) {
          reject(new GitDestinationError());
          return;
        }
        reject(new Error(`git failed (${signal ?? `exit ${code}`}): ${stderr.trim().slice(0, 400)}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export interface GitOpOptions {
  orgId?: string;
  cloneTimeoutMs?: number;
  pullTimeoutMs?: number;
}

export async function cloneOrUpdateRepo(gitUrl: string, opts: GitOpOptions = {}): Promise<string> {
  const parsed = await validateGitUrl(gitUrl);
  const repoDir = getRepoDir(gitUrl);

  return withConcurrencySlot(opts.orgId, () =>
    withRepoLock(repoDir, async () => {
      const proxy = parsed.kind === 'http' ? await startValidatingGitProxy(parsed.initialOrigin) : null;
      try {
        if (fs.existsSync(path.join(repoDir, '.git'))) {
          await runGitAsync(['pull'], {
            cwd: repoDir,
            timeoutMs: opts.pullTimeoutMs ?? DEFAULT_PULL_TIMEOUT_MS,
            proxyUrl: proxy?.url,
          });
        } else {
          fs.mkdirSync(path.dirname(repoDir), { recursive: true });
          await runGitAsync(['clone', '--depth', '1', '--', gitUrl, repoDir], {
            timeoutMs: opts.cloneTimeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS,
            proxyUrl: proxy?.url,
          });
        }
      } finally {
        await proxy?.close();
      }
      return repoDir;
    }),
  );
}

async function isRegularFileNoFollow(filePath: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function scanRepoForSkills(
  gitUrl: string,
  opts: GitOpOptions = {},
): Promise<{ name: string; git_path: string }[]> {
  const repoDir = await cloneOrUpdateRepo(gitUrl, opts);
  const results: { name: string; git_path: string }[] = [];
  let scannedEntries = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || scannedEntries >= MAX_SCAN_ENTRIES || results.length >= MAX_SCAN_RESULTS) {
      return;
    }
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (scannedEntries >= MAX_SCAN_ENTRIES || results.length >= MAX_SCAN_RESULTS) break;
      scannedEntries++;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      const skillMd = path.join(fullPath, 'SKILL.md');
      if (await isRegularFileNoFollow(skillMd)) {
        results.push({
          name: entry.name,
          git_path: path.relative(repoDir, fullPath),
        });
      }
      await walk(fullPath, depth + 1);
    }
  }

  // Also check repo root for SKILL.md
  if (await isRegularFileNoFollow(path.join(repoDir, 'SKILL.md'))) {
    results.push({
      name: path.basename(repoDir),
      git_path: '.',
    });
  }

  await walk(repoDir, 0);
  return results;
}

/** Rejects any symbolic link or non-regular/non-directory entry inside a skill source tree. */
function assertSafeSourceTree(dir: string, root: string, depth = 0): void {
  if (depth > MAX_SCAN_DEPTH) {
    throw new UnsafeGatewayPathError(path.relative(root, dir), 'skill directory nesting exceeds limit');
  }
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) {
    throw new UnsafeGatewayPathError(path.relative(root, dir) || '.', 'skill source contains a symbolic link');
  }
  if (!st.isDirectory()) {
    if (!st.isFile()) {
      throw new UnsafeGatewayPathError(path.relative(root, dir), 'skill source contains a non-regular file');
    }
    return;
  }
  for (const entry of fs.readdirSync(dir)) {
    assertSafeSourceTree(path.join(dir, entry), root, depth + 1);
  }
}

/** Hands a copied skill tree to the account the instance runs as. Never follows symlinks. */
function chownTree(target: string, uid: number): void {
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink()) {
    throw new UnsafeGatewayPathError(target, 'refused chown on symbolic link');
  }
  try {
    fs.lchownSync(target, uid, uid);
  } catch (err: any) {
    if (err?.code !== 'EPERM') throw err;
    return;
  }
  if (!st.isDirectory()) return;
  for (const entry of fs.readdirSync(target)) chownTree(path.join(target, entry), uid);
}

/**
 * Copies the given skills into an instance's skills directory and returns the
 * directory names it installed. `relDir` is the instance's data dir relative
 * to `gateways/` (`<orgId>/<userId>[-slot]`).
 *
 * `subdir` installs into `skills/<subdir>/` instead (Hermes keeps platform
 * skills in a category of their own); `uid` makes that account the owner of
 * what was copied (Hermes does not run as root).
 */
export async function installSkillsForUser(
  relDir: string,
  skills: Skill[],
  opts: { subdir?: string; uid?: number } = {},
): Promise<string[]> {
  const gatewayRoot = path.join(getDataDir(), 'gateways', relDir);
  const relSkillsDir = opts.subdir ? path.join('skills', opts.subdir) : 'skills';
  const skillsDir = ensureDirInRoot(gatewayRoot, relSkillsDir, {
    uid: opts.uid,
    gid: opts.uid,
  });
  const installed: string[] = [];

  for (const skill of skills) {
    if (!skill.git_url || !skill.git_path) continue;

    const repoDir = await cloneOrUpdateRepo(skill.git_url);
    const realRepoDir = fs.realpathSync(repoDir);
    const srcDir = path.resolve(repoDir, skill.git_path);

    // Prevent path traversal outside repo directory (lexical + canonical)
    if (!srcDir.startsWith(path.resolve(repoDir) + path.sep) && srcDir !== path.resolve(repoDir)) {
      console.warn(`Path traversal blocked: ${skill.git_path} (skill: ${skill.name})`);
      continue;
    }

    let srcStat: fs.Stats;
    try {
      srcStat = fs.lstatSync(srcDir);
    } catch {
      console.warn(`Skill source not found: ${srcDir} (skill: ${skill.name})`);
      continue;
    }
    if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
      throw new UnsafeGatewayPathError(skill.git_path, 'skill source is not a real directory');
    }
    const realSrcDir = fs.realpathSync(srcDir);
    if (!realSrcDir.startsWith(realRepoDir + path.sep) && realSrcDir !== realRepoDir) {
      throw new UnsafeGatewayPathError(skill.git_path, 'skill source escapes repository');
    }
    // Reject any git-controlled symlinks before copying into the gateway mount (vuln-0018)
    assertSafeSourceTree(realSrcDir, realRepoDir);

    // Derive skill dir name from last segment of git_path
    const skillName = path.basename(skill.git_path);
    if (!skillName || skillName === '.' || skillName === '..') {
      throw new UnsafeGatewayPathError(skillName, 'invalid skill directory name');
    }
    const destDir = path.join(skillsDir, skillName);

    // Refuse symlinks at destDir and remove old version safely without following links.
    let existing: fs.Stats | null = null;
    try {
      existing = fs.lstatSync(destDir);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (existing?.isSymbolicLink()) {
      throw new UnsafeGatewayPathError(path.join(relSkillsDir, skillName), 'skill destination is a symlink');
    }
    if (existing) {
      fs.rmSync(destDir, { recursive: true, force: true });
    }
    fs.cpSync(realSrcDir, destDir, { recursive: true, verbatimSymlinks: true });
    if (opts.uid !== undefined) chownTree(destDir, opts.uid);
    installed.push(skillName);
  }
  return installed;
}
