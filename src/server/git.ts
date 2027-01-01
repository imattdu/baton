import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_DIFF_CHARS = 48_000;

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

export async function isGitRepository(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  try {
    const out = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

async function hasHeadCommit(repoDir: string): Promise<boolean> {
  try {
    await runGit(repoDir, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates an isolated git worktree OUTSIDE the target repository (under `dataDir/worktrees`)
 * so the main repo working tree stays 100% clean.
 * Returns null if the repo has no initial commit yet (unborn HEAD).
 */
export async function ensureTaskWorktree(
  repoDir: string,
  dataDir: string,
  taskId: string,
): Promise<{ worktreePath: string; branchName: string; baseCommit: string } | null> {
  if (!(await hasHeadCommit(repoDir))) {
    return null;
  }

  const baseCommit = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();
  const shortId = taskId.slice(0, 8);
  const repoHash = crypto.createHash('sha1').update(path.resolve(repoDir)).digest('hex').slice(0, 10);
  const branchName = `baton/${shortId}`;
  const worktreesBase = path.join(dataDir, 'worktrees', repoHash);
  const worktreePath = path.join(worktreesBase, shortId);

  if (fs.existsSync(path.join(worktreePath, '.git'))) {
    // Use merge-base between the task branch and repo HEAD so main-branch pulls don't pollute diff
    let stableBase = baseCommit;
    try {
      stableBase = (await runGit(repoDir, ['merge-base', branchName, 'HEAD'])).trim() || baseCommit;
    } catch {
      try {
        stableBase = (await runGit(worktreePath, ['rev-parse', 'HEAD'])).trim() || baseCommit;
      } catch {
        stableBase = baseCommit;
      }
    }
    return { worktreePath, branchName, baseCommit: stableBase };
  }

  // Clean up any stale empty directory without .git metadata
  if (fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }

  fs.mkdirSync(worktreesBase, { recursive: true });

  let branchExists = false;
  try {
    await runGit(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (branchExists) {
    await runGit(repoDir, ['worktree', 'add', worktreePath, branchName]);
  } else {
    await runGit(repoDir, ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD']);
  }

  return { worktreePath, branchName, baseCommit };
}

export async function removeTaskWorktree(repoDir: string, worktreePath: string): Promise<void> {
  if (!fs.existsSync(worktreePath)) return;
  try {
    if (await isGitRepository(repoDir)) {
      await runGit(repoDir, ['worktree', 'remove', '--force', worktreePath]);
      return;
    }
  } catch {
    // Fallback to filesystem cleanup + prune
  }
  fs.rmSync(worktreePath, { recursive: true, force: true });
  try {
    if (await isGitRepository(repoDir)) {
      await runGit(repoDir, ['worktree', 'prune']);
    }
  } catch {
    // Ignore cleanup errors
  }
}

export async function collectGitSummary(
  dir: string,
  baseCommit?: string,
): Promise<{
  branch: string;
  files: string[];
  diff: string;
} | null> {
  if (!(await isGitRepository(dir))) return null;

  try {
    const [branchOut, statusOut] = await Promise.all([
      runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
      runGit(dir, ['status', '--short']).catch(() => ''),
    ]);

    // Compare against baseCommit if available (captures staged, unstaged, AND local commits!)
    let diffOut = '';
    if (baseCommit) {
      diffOut = await runGit(dir, ['diff', '--no-color', baseCommit]).catch(() => '');
    } else if (await hasHeadCommit(dir)) {
      diffOut = await runGit(dir, ['diff', '--no-color', 'HEAD']).catch(() => '');
    } else {
      diffOut = await runGit(dir, ['diff', '--no-color']).catch(() => '');
    }

    const fileSet = new Set<string>();
    for (const line of statusOut.split('\n')) {
      const cleaned = line.trim();
      if (cleaned) fileSet.add(cleaned.replace(/^[MADRCU?!]+\s+/, ''));
    }
    if (baseCommit) {
      const nameOnly = await runGit(dir, ['diff', '--name-only', baseCommit]).catch(() => '');
      for (const f of nameOnly.split('\n')) {
        if (f.trim()) fileSet.add(f.trim());
      }
    }

    let diff = diffOut.trim();
    if (!diff && statusOut.trim()) {
      diff = `# Working tree status\n${statusOut.trim()}`;
    } else if (diff && statusOut.includes('??')) {
      const untracked = statusOut
        .split('\n')
        .filter((l) => l.startsWith('?? '))
        .join('\n');
      if (untracked) {
        diff = `${diff}\n\n# Untracked files\n${untracked}`;
      }
    }

    if (diff.length > MAX_DIFF_CHARS) {
      diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n\n... (diff truncated at ${MAX_DIFF_CHARS} chars)`;
    }

    return {
      branch: branchOut.trim(),
      files: [...fileSet],
      diff,
    };
  } catch {
    return null;
  }
}
