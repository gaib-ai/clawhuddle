import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Skill } from '@clawhuddle/shared';
import { ensureDirInRoot, UnsafeGatewayPathError } from './safe-fs.js';

function getDataDir(): string {
  return process.env.DATA_DIR || path.resolve('./data');
}

function getRepoDir(gitUrl: string): string {
  const hash = crypto.createHash('sha256').update(gitUrl).digest('hex').slice(0, 16);
  return path.join(getDataDir(), 'skill-repos', hash);
}

export function cloneOrUpdateRepo(gitUrl: string): string {
  if (!/^https?:\/\//.test(gitUrl) && !/^git@/.test(gitUrl)) {
    throw new Error(`Invalid git URL: ${gitUrl}`);
  }

  const repoDir = getRepoDir(gitUrl);

  if (fs.existsSync(path.join(repoDir, '.git'))) {
    const pull = spawnSync('git', ['pull'], { cwd: repoDir, stdio: 'pipe', timeout: 30_000 });
    if (pull.status !== 0) throw new Error(`git pull failed: ${pull.stderr?.toString()}`);
  } else {
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    const clone = spawnSync('git', ['clone', '--depth', '1', gitUrl, repoDir], { stdio: 'pipe', timeout: 60_000 });
    if (clone.status !== 0) throw new Error(`git clone failed: ${clone.stderr?.toString()}`);
  }

  return repoDir;
}

export function scanRepoForSkills(gitUrl: string): { name: string; git_path: string }[] {
  const repoDir = cloneOrUpdateRepo(gitUrl);
  const results: { name: string; git_path: string }[] = [];

  function walk(dir: string) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      const skillMd = path.join(fullPath, 'SKILL.md');
      if (fs.existsSync(skillMd)) {
        results.push({
          name: entry.name,
          git_path: path.relative(repoDir, fullPath),
        });
      }
      walk(fullPath);
    }
  }

  // Also check repo root for SKILL.md
  if (fs.existsSync(path.join(repoDir, 'SKILL.md'))) {
    results.push({
      name: path.basename(repoDir),
      git_path: '.',
    });
  }

  walk(repoDir);
  return results;
}

/** Hands a copied skill tree to the account the instance runs as. Never follows symlinks. */
function chownTree(target: string, uid: number): void {
  const st = fs.lstatSync(target);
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

    const repoDir = cloneOrUpdateRepo(skill.git_url);
    const srcDir = path.resolve(repoDir, skill.git_path);

    // Prevent path traversal outside repo directory
    if (!srcDir.startsWith(path.resolve(repoDir) + path.sep) && srcDir !== path.resolve(repoDir)) {
      console.warn(`Path traversal blocked: ${skill.git_path} (skill: ${skill.name})`);
      continue;
    }

    if (!fs.existsSync(srcDir)) {
      console.warn(`Skill source not found: ${srcDir} (skill: ${skill.name})`);
      continue;
    }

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
    fs.cpSync(srcDir, destDir, { recursive: true, verbatimSymlinks: true });
    if (opts.uid !== undefined) chownTree(destDir, opts.uid);
    installed.push(skillName);
  }
  return installed;
}
