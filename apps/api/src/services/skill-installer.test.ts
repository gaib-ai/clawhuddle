import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  isPublicIp,
  validateGitUrl,
  scanRepoForSkills,
  installSkillsForUser,
  GitDestinationError,
} from './skill-installer.js';
import { UnsafeGatewayPathError } from './safe-fs.js';

function git(args: string[]): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createBareRepoWithSkills(
  baseDir: string,
  repoName: string,
  setup: (workDir: string) => void,
): string {
  const workDir = path.join(baseDir, `work-${repoName}`);
  const bareDir = path.join(baseDir, `${repoName}.git`);
  fs.mkdirSync(workDir, { recursive: true });
  setup(workDir);
  git(['init', '-q', workDir]);
  git(['-C', workDir, 'config', 'user.email', 'test@example.invalid']);
  git(['-C', workDir, 'config', 'user.name', 'Test']);
  git(['-C', workDir, 'add', '--all']);
  git(['-C', workDir, 'commit', '-q', '-m', 'init']);
  git(['clone', '-q', '--bare', workDir, bareDir]);
  git(['--git-dir', bareDir, 'update-server-info']);
  return bareDir;
}

/** Minimal pure-Node smart HTTP Git server (uses `git http-backend` directly). */
async function startGitHttpServer(projectRoot: string): Promise<{
  port: number;
  requests: string[];
  close: () => Promise<void>;
}> {
  const gitExecPath = git(['--exec-path']).trim();
  const backend = path.join(gitExecPath, 'git-http-backend');
  const requests: string[] = [];

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    requests.push(`${req.method} ${reqUrl.pathname}${reqUrl.search}`);

    const child = spawn(backend, [], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method || 'GET',
        PATH_INFO: reqUrl.pathname,
        QUERY_STRING: reqUrl.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] || '',
        CONTENT_LENGTH: req.headers['content-length'] || '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    req.pipe(child.stdin);

    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('close', () => {
      const raw = Buffer.concat(chunks);
      const sep = raw.indexOf('\r\n\r\n');
      const altSep = raw.indexOf('\n\n');
      const idx = sep !== -1 ? sep : altSep;
      const sepLen = sep !== -1 ? 4 : 2;
      if (idx === -1) {
        res.writeHead(500);
        res.end('invalid cgi response');
        return;
      }
      const headerLines = raw.subarray(0, idx).toString('utf8').split(/\r?\n/);
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of headerLines) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        const k = line.slice(0, colon).trim().toLowerCase();
        const v = line.slice(colon + 1).trim();
        if (k === 'status') status = parseInt(v, 10) || 200;
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      res.end(raw.subarray(idx + sepLen));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('skill-installer security (vuln-0018, vuln-0019, vuln-0022)', () => {
  let tmpDir: string;
  const origDataDir = process.env.DATA_DIR;
  const origAllowed = process.env.ALLOWED_GIT_ORIGINS;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-installer-sec-'));
    process.env.DATA_DIR = path.join(tmpDir, 'data');
    delete process.env.ALLOWED_GIT_ORIGINS;
  });

  afterEach(() => {
    if (origDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = origDataDir;
    if (origAllowed === undefined) delete process.env.ALLOWED_GIT_ORIGINS;
    else process.env.ALLOWED_GIT_ORIGINS = origAllowed;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('vuln-0022: SSRF & redirect protection', () => {
    it('classifies private, loopback, link-local, metadata, and IPv4-mapped IPv6 addresses as non-public', () => {
      for (const blocked of [
        '127.0.0.1',
        '127.255.255.254',
        '10.0.0.1',
        '172.16.0.1',
        '172.31.255.254',
        '192.168.1.1',
        '169.254.169.254',
        '100.64.0.1',
        '0.0.0.0',
        '224.0.0.1',
        '::1',
        '::',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        'fe80::1',
        'fc00::1',
        'fd12:3456::1',
        '2001:db8::1',
        '2002:7f00:1::',
      ]) {
        expect(isPublicIp(blocked), `expected ${blocked} to be rejected`).toBe(false);
      }
      for (const allowed of ['1.1.1.1', '8.8.8.8', '140.82.121.4', '2606:4700:4700::1111']) {
        expect(isPublicIp(allowed), `expected ${allowed} to be public`).toBe(true);
      }
    });

    it('rejects direct internal HTTP(S) URLs, non-standard ports, file://, ext::, and internal git@ URLs', async () => {
      for (const bad of [
        'http://127.0.0.1:33177/internal.git',
        'http://127.0.0.1/internal.git',
        'http://localhost/internal.git',
        'http://169.254.169.254/latest/meta-data/',
        'http://[::ffff:127.0.0.1]/internal.git',
        'https://10.0.0.5/repo.git',
        'https://1.1.1.1:8443/repo.git',
        'file:///etc/passwd',
        'ext::sh -c id',
        'git@127.0.0.1:org/repo.git',
        'git@localhost:org/repo.git',
        '--upload-pack=id',
      ]) {
        await expect(validateGitUrl(bad), `expected ${bad} to be rejected`).rejects.toThrow(GitDestinationError);
      }
    });

    it('blocks a 302 redirect from an allowlisted origin to an un-allowlisted internal Git service', async () => {
      const serveRoot = path.join(tmpDir, 'serve');
      fs.mkdirSync(serveRoot, { recursive: true });
      createBareRepoWithSkills(serveRoot, 'internal', (workDir) => {
        fs.mkdirSync(path.join(workDir, 'skills', 'secret-skill'), { recursive: true });
        fs.writeFileSync(path.join(workDir, 'skills', 'secret-skill', 'SKILL.md'), '# Internal');
      });

      const internalGit = await startGitHttpServer(serveRoot);
      const redirector = http.createServer((req, res) => {
        res.writeHead(302, { location: `http://127.0.0.1:${internalGit.port}/internal.git${req.url}` });
        res.end();
      });
      await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
      const redirPort = (redirector.address() as net.AddressInfo).port;

      try {
        // Only the redirector origin is allowlisted; the internal Git server is NOT.
        process.env.ALLOWED_GIT_ORIGINS = `http://127.0.0.1:${redirPort}`;
        await expect(
          scanRepoForSkills(`http://127.0.0.1:${redirPort}/repo.git`),
        ).rejects.toThrow(GitDestinationError);
        // The un-allowlisted internal Git service must never have received a request.
        expect(internalGit.requests).toHaveLength(0);

        // Positive control: explicitly allowlisting the internal Git service allows legitimate scanning.
        process.env.ALLOWED_GIT_ORIGINS = `http://127.0.0.1:${internalGit.port}`;
        const skills = await scanRepoForSkills(`http://127.0.0.1:${internalGit.port}/internal.git`);
        expect(skills).toEqual([{ name: 'secret-skill', git_path: 'skills/secret-skill' }]);
      } finally {
        await new Promise<void>((resolve) => redirector.close(() => resolve()));
        await internalGit.close();
      }
    });
  });

  describe('vuln-0019: non-blocking async Git scan with hard timeout', () => {
    it('keeps the event loop responsive while a stalled Git clone is in progress and kills it on timeout', async () => {
      // Stalling TCP server that accepts connections and never replies
      const stalledSockets = new Set<net.Socket>();
      const staller = net.createServer((sock) => {
        stalledSockets.add(sock);
        sock.on('close', () => stalledSockets.delete(sock));
      });
      await new Promise<void>((resolve) => staller.listen(0, '127.0.0.1', resolve));
      const stallPort = (staller.address() as net.AddressInfo).port;
      process.env.ALLOWED_GIT_ORIGINS = `http://127.0.0.1:${stallPort}`;

      const ticks: number[] = [];
      let lastTick = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        ticks.push(now - lastTick);
        lastTick = now;
      }, 25);

      try {
        const started = performance.now();
        await expect(
          scanRepoForSkills(`http://127.0.0.1:${stallPort}/hang.git`, { cloneTimeoutMs: 600 }),
        ).rejects.toThrow(/timed out/i);
        const elapsed = performance.now() - started;

        clearInterval(timer);
        // Event loop kept ticking throughout the 600ms stall (never blocked)
        expect(ticks.length).toBeGreaterThanOrEqual(5);
        expect(Math.max(...ticks)).toBeLessThan(350);
        // Timed out promptly near 600ms (well under 5s)
        expect(elapsed).toBeLessThan(4000);
      } finally {
        clearInterval(timer);
        for (const s of stalledSockets) s.destroy();
        await new Promise<void>((resolve) => staller.close(() => resolve()));
      }
    });
  });

  describe('vuln-0018: Git-controlled symlinks rejected during skill installation', () => {
    it('refuses a skill tree containing an external symlink without touching external target metadata', async () => {
      const serveRoot = path.join(tmpDir, 'serve-sym');
      fs.mkdirSync(serveRoot, { recursive: true });
      const externalTarget = path.join(tmpDir, 'external-target.txt');
      fs.writeFileSync(externalTarget, 'external secret\n');
      const before = fs.statSync(externalTarget, { bigint: true });

      createBareRepoWithSkills(serveRoot, 'evil', (workDir) => {
        const dir = path.join(workDir, 'skills', 'demo');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), '# demo\n');
        fs.symlinkSync(externalTarget, path.join(dir, 'escape-link'));
      });

      const gitServer = await startGitHttpServer(serveRoot);
      process.env.ALLOWED_GIT_ORIGINS = `http://127.0.0.1:${gitServer.port}`;
      try {
        const gatewayRoot = path.join(process.env.DATA_DIR!, 'gateways', 'org-1', 'user-1');
        fs.mkdirSync(gatewayRoot, { recursive: true });

        await expect(
          installSkillsForUser(
            path.join('org-1', 'user-1'),
            [
              {
                id: 's1',
                name: 'demo',
                description: null,
                type: 'optional',
                path: '',
                git_url: `http://127.0.0.1:${gitServer.port}/evil.git`,
                git_path: 'skills/demo',
                org_id: 'org-1',
                enabled: true,
                created_at: new Date().toISOString(),
              },
            ],
            { subdir: 'clawhuddle', uid: process.getuid?.() },
          ),
        ).rejects.toThrow(UnsafeGatewayPathError);

        // External file metadata (ctime, content, mode) must be untouched
        const after = fs.statSync(externalTarget, { bigint: true });
        expect(after.ctimeNs).toBe(before.ctimeNs);
        expect(fs.readFileSync(externalTarget, 'utf8')).toBe('external secret\n');
        // No symlink or partial skill installed
        expect(fs.existsSync(path.join(gatewayRoot, 'skills', 'clawhuddle', 'demo'))).toBe(false);
      } finally {
        await gitServer.close();
      }
    });

    it('installs ordinary symlink-free skills normally', async () => {
      const serveRoot = path.join(tmpDir, 'serve-ok');
      fs.mkdirSync(serveRoot, { recursive: true });
      createBareRepoWithSkills(serveRoot, 'good', (workDir) => {
        const dir = path.join(workDir, 'skills', 'good-skill');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), '# good\n');
        fs.writeFileSync(path.join(dir, 'helper.txt'), 'hello\n');
      });

      const gitServer = await startGitHttpServer(serveRoot);
      process.env.ALLOWED_GIT_ORIGINS = `http://127.0.0.1:${gitServer.port}`;
      try {
        const gatewayRoot = path.join(process.env.DATA_DIR!, 'gateways', 'org-1', 'user-1');
        fs.mkdirSync(gatewayRoot, { recursive: true });

        const installed = await installSkillsForUser(
          path.join('org-1', 'user-1'),
          [
            {
              id: 's2',
              name: 'good-skill',
              description: null,
              type: 'optional',
              path: '',
              git_url: `http://127.0.0.1:${gitServer.port}/good.git`,
              git_path: 'skills/good-skill',
              org_id: 'org-1',
              enabled: true,
              created_at: new Date().toISOString(),
            },
          ],
          { subdir: 'clawhuddle', uid: process.getuid?.() },
        );

        expect(installed).toEqual(['good-skill']);
        expect(
          fs.readFileSync(path.join(gatewayRoot, 'skills', 'clawhuddle', 'good-skill', 'SKILL.md'), 'utf8'),
        ).toBe('# good\n');
      } finally {
        await gitServer.close();
      }
    });
  });
});
