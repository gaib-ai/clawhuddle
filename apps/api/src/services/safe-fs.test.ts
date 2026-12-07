import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createPrivateTempFile,
  ensureDirInRoot,
  isRegularFileInRoot,
  readFileInRoot,
  renameInRoot,
  resolveSafeSqliteInRoot,
  UnsafeGatewayPathError,
  writeFileInRoot,
  writePrivateFile,
} from './safe-fs.js';

let tmpDir: string;
let rootDir: string;
let victimDir: string;
let victimFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawhuddle-safefs-'));
  rootDir = path.join(tmpDir, 'gw-root');
  victimDir = path.join(tmpDir, 'victim');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(victimDir, { recursive: true });
  victimFile = path.join(victimDir, 'secret.txt');
  fs.writeFileSync(victimFile, 'VICTIM-ORIGINAL-CONTENT');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('safe-fs containment and symlink refusal', () => {
  it('reads and writes regular top-level and nested files cleanly', () => {
    writeFileInRoot(rootDir, 'openclaw.json', '{"ok":true}', {
      mode: 0o600,
      stagingBaseDir: tmpDir,
    });
    expect(readFileInRoot(rootDir, 'openclaw.json')).toBe('{"ok":true}');
    expect(fs.statSync(path.join(rootDir, 'openclaw.json')).mode & 0o777).toBe(0o600);
    // Staging dir should hold no leftover temp files.
    const staging = path.join(tmpDir, '.clawhuddle-staging');
    expect(fs.readdirSync(staging)).toEqual([]);

    writeFileInRoot(rootDir, 'agents/main/agent/auth-profiles.json', '{"profiles":{}}', { mode: 0o600 });
    expect(readFileInRoot(rootDir, 'agents/main/agent/auth-profiles.json')).toBe('{"profiles":{}}');
    expect(isRegularFileInRoot(rootDir, 'agents/main/agent/auth-profiles.json')).toBe(true);
    expect(readFileInRoot(rootDir, 'does-not-exist.json')).toBeNull();
  });

  it('refuses absolute, relative, and dangling file symlinks on write and read', () => {
    const absLink = path.join(rootDir, 'abs-link.json');
    fs.symlinkSync(victimFile, absLink);
    expect(() => writeFileInRoot(rootDir, 'abs-link.json', 'PWNED', { stagingBaseDir: tmpDir }))
      .toThrow(UnsafeGatewayPathError);
    expect(() => readFileInRoot(rootDir, 'abs-link.json')).toThrow(UnsafeGatewayPathError);
    expect(fs.readFileSync(victimFile, 'utf-8')).toBe('VICTIM-ORIGINAL-CONTENT');

    const relLink = path.join(rootDir, 'rel-link.json');
    fs.symlinkSync('../victim/secret.txt', relLink);
    expect(() => writeFileInRoot(rootDir, 'rel-link.json', 'PWNED')).toThrow(UnsafeGatewayPathError);
    expect(isRegularFileInRoot(rootDir, 'rel-link.json')).toBe(false);
    expect(fs.readFileSync(victimFile, 'utf-8')).toBe('VICTIM-ORIGINAL-CONTENT');

    const danglingTarget = path.join(victimDir, 'created-via-dangling.txt');
    fs.symlinkSync(danglingTarget, path.join(rootDir, 'dangling.json'));
    expect(() => writeFileInRoot(rootDir, 'dangling.json', 'PWNED')).toThrow(UnsafeGatewayPathError);
    expect(fs.existsSync(danglingTarget)).toBe(false);
  });

  it('refuses symlinked parent directories for nested reads, writes, and ensureDirInRoot', () => {
    fs.mkdirSync(path.join(rootDir, 'agents'), { recursive: true });
    fs.symlinkSync(victimDir, path.join(rootDir, 'agents', 'main'));

    expect(() => writeFileInRoot(rootDir, 'agents/main/secret.txt', 'PWNED')).toThrow(UnsafeGatewayPathError);
    expect(() => readFileInRoot(rootDir, 'agents/main/secret.txt')).toThrow(UnsafeGatewayPathError);
    expect(() => ensureDirInRoot(rootDir, 'agents/main/sub')).toThrow(UnsafeGatewayPathError);
    expect(fs.readFileSync(victimFile, 'utf-8')).toBe('VICTIM-ORIGINAL-CONTENT');
    expect(fs.existsSync(path.join(victimDir, 'sub'))).toBe(false);
  });

  it('refuses directory targets and path traversal segments', () => {
    fs.mkdirSync(path.join(rootDir, 'a-dir'));
    expect(() => writeFileInRoot(rootDir, 'a-dir', 'PWNED')).toThrow(UnsafeGatewayPathError);
    expect(() => readFileInRoot(rootDir, 'a-dir')).toThrow(UnsafeGatewayPathError);

    for (const bad of ['../victim/secret.txt', '/etc/passwd', '', 'foo\0bar']) {
      expect(() => writeFileInRoot(rootDir, bad, 'PWNED')).toThrow(UnsafeGatewayPathError);
      expect(() => readFileInRoot(rootDir, bad)).toThrow(UnsafeGatewayPathError);
    }
  });

  it('renameInRoot refuses symlink source or destination', () => {
    fs.writeFileSync(path.join(rootDir, 'real.json'), 'real');
    fs.symlinkSync(victimFile, path.join(rootDir, 'link.json'));

    expect(() => renameInRoot(rootDir, 'link.json', 'held.json')).toThrow(UnsafeGatewayPathError);
    expect(() => renameInRoot(rootDir, 'real.json', 'link.json')).toThrow(UnsafeGatewayPathError);
    expect(fs.readFileSync(victimFile, 'utf-8')).toBe('VICTIM-ORIGINAL-CONTENT');

    renameInRoot(rootDir, 'real.json', 'held.json');
    expect(fs.existsSync(path.join(rootDir, 'real.json'))).toBe(false);
    expect(fs.readFileSync(path.join(rootDir, 'held.json'), 'utf-8')).toBe('real');
  });

  it('resolveSafeSqliteInRoot refuses symlinked DB files, parents, and WAL/SHM sidecars', () => {
    fs.mkdirSync(path.join(rootDir, 'state'), { recursive: true });
    const dbFile = path.join(rootDir, 'state', 'openclaw.sqlite');
    fs.writeFileSync(dbFile, 'sqlite-bytes');
    expect(resolveSafeSqliteInRoot(rootDir, 'state/openclaw.sqlite')).toBe(fs.realpathSync(dbFile));

    // Symlinked WAL sidecar must be rejected!
    fs.symlinkSync(victimFile, `${dbFile}-wal`);
    expect(() => resolveSafeSqliteInRoot(rootDir, 'state/openclaw.sqlite')).toThrow(UnsafeGatewayPathError);
    fs.rmSync(`${dbFile}-wal`);

    // Symlinked DB itself must be rejected!
    fs.rmSync(dbFile);
    fs.symlinkSync(victimFile, dbFile);
    expect(() => resolveSafeSqliteInRoot(rootDir, 'state/openclaw.sqlite')).toThrow(UnsafeGatewayPathError);
  });

  it('creates private staging temp files and private files with strict modes outside gateway root', () => {
    const tmp = createPrivateTempFile(tmpDir, 'auth', 'super-secret');
    expect(tmp.startsWith(rootDir)).toBe(false);
    expect(fs.statSync(tmp).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(tmp)).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(tmp, 'utf-8')).toBe('super-secret');
    fs.rmSync(tmp);

    const priv = path.join(tmpDir, 'meta', 'secrets.json');
    writePrivateFile(priv, '{"ok":1}', { mode: 0o600 });
    expect(fs.statSync(priv).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(priv, 'utf-8')).toBe('{"ok":1}');
  });
});
