// Git for a swarm: the worktree an isolated team works in, and what a team changed, as a patch or a list.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { dataDir, toPosix } from './config.mjs';
import { changedFiles, classifyFiles } from './digest.mjs';
import { outsideScope, sensitivePath } from './planning.mjs';

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trim();
}

async function isGitRepo(cwd) {
  try {
    return (await git(cwd, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  } catch {
    return false;
  }
}

/** NUL-separated output of a git listing command, as paths. */
async function gitPaths(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean);
}

// The snapshot commit in a swarm's own worktree must not depend on the user's identity, signing, or hooks.
const SNAPSHOT_GIT = ['-c', 'user.name=DotSwarm', '-c', 'user.email=dotswarm@localhost', '-c', 'commit.gpgsign=false'];

/**
 * Copy what the checkout holds but has not committed (changed, deleted, and untracked files that
 * are not ignored) into a fresh worktree, so a team sees the pattern the coordinator just wrote.
 * @returns {Promise<number>} how many paths were carried over
 */
async function carryUncommitted(root, worktree) {
  const paths = new Set([
    ...(await gitPaths(root, ['diff', '--name-only', '-z', 'HEAD'])),
    ...(await gitPaths(root, ['ls-files', '-z', '--others', '--exclude-standard'])),
  ]);
  let carried = 0;
  for (const rel of paths) {
    const from = path.join(root, rel);
    const to = path.join(worktree, rel);
    try {
      const stat = fs.lstatSync(from, { throwIfNoEntry: false });
      if (!stat) fs.rmSync(to, { force: true });
      else if (stat.isFile()) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); }
      else continue; // a nested repository or a link: not ours to copy
      carried += 1;
    } catch { /* an unreadable file stays behind; the team works from HEAD for it */ }
  }
  return carried;
}

export function isGitRepoSync(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() === 'true';
  } catch {
    return false;
  }
}

// Worktrees are added one at a time: git locks the repository while it adds one, and a queue starts several swarms at once.
let worktreeChain = Promise.resolve();
function oneWorktreeAtATime(fn) {
  const run = worktreeChain.then(fn);
  worktreeChain = run.catch(() => {});
  return run;
}

/**
 * Cut a worktree on a branch of its own from the repository that holds `workspace`. A swarm owns a
 * worktree only once this returns: one that could not be finished is taken away again here, so nothing
 * later can mistake the checkout for it.
 * @returns {Promise<{workspace: string, branch: string, carried: number, spec: object}>} where the
 *   team works, how many uncommitted paths came along, and what the swarm's spec must remember
 */
export function createWorktree(id, workspace) {
  return oneWorktreeAtATime(async () => {
    if (!(await isGitRepo(workspace))) throw new Error('isolate requires the workspace to be a git repository');
    const root = await git(workspace, ['rev-parse', '--show-toplevel']);
    const prefix = await git(workspace, ['rev-parse', '--show-prefix']);
    const worktree = path.join(dataDir(), 'worktrees', id);
    const branch = `swarm/${id}`;
    await git(root, ['worktree', 'add', '-b', branch, worktree, 'HEAD']);
    try {
      // A worktree starts from HEAD. Bring the checkout's uncommitted work along and commit it on the
      // swarm branch, so the team builds on it and the team's own changes are everything after it.
      const carried = await carryUncommitted(root, worktree);
      if (carried) {
        await git(worktree, ['add', '-A']);
        if (await git(worktree, ['status', '--porcelain'])) {
          await git(worktree, [...SNAPSHOT_GIT, 'commit', '--no-verify', '-q', '-m', 'DotSwarm: uncommitted work in the checkout when the swarm started']);
        }
      }
      return {
        // A workspace below the repository root stays below it in the worktree.
        workspace: prefix ? path.join(worktree, prefix) : worktree,
        branch,
        carried,
        spec: { scopePrefix: prefix, sourceRepo: root, worktree, baseCommit: await git(worktree, ['rev-parse', 'HEAD']) },
      };
    } catch (error) {
      await discard(root, worktree, branch).catch(() => {});
      throw error;
    }
  });
}

async function discard(sourceRepo, worktree, branch) {
  await git(sourceRepo, ['worktree', 'remove', '--force', worktree]);
  await git(sourceRepo, ['branch', '-D', branch]).catch(() => {});
}

/** The checkout an isolated swarm was cut from, and the root of its worktree. */
async function worktreePaths({ spec, workspace }) {
  const worktree = spec.worktree ?? await git(workspace, ['rev-parse', '--show-toplevel']);
  const sourceRepo = spec.sourceRepo
    ?? path.dirname(await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  return { worktree, sourceRepo };
}

/** Delete an isolated swarm's worktree and branch. Whatever was not applied to the checkout is lost. */
export async function removeWorktree(swarm) {
  if (!swarm.branch) return { worktree: 'this swarm has no worktree' };
  if (!fs.existsSync(swarm.workspace)) return { worktree: 'already removed' };
  try {
    const { worktree, sourceRepo } = await worktreePaths(swarm);
    await discard(sourceRepo, worktree, swarm.branch);
    return { worktree: 'removed', branch: `${swarm.branch} deleted` };
  } catch (error) {
    return { worktree: `not removed: ${error.message.slice(0, 300)}` };
  }
}

/**
 * What an isolated team changed since it started, as one patch the coordinator applies to its
 * checkout. The team commits nothing, so the branch alone carries no work; staging everything
 * in the swarm's own worktree lets the diff include new files.
 */
async function worktreeChanges(swarm) {
  const { worktree, sourceRepo } = await worktreePaths(swarm);
  const base = swarm.spec.baseCommit ?? 'HEAD';
  await git(worktree, ['add', '-A']);
  const paths = await gitPaths(worktree, ['diff', '--cached', '--no-renames', '--name-only', '-z', base]);
  const files = classifyFiles(paths);
  const declared = swarm.spec.parallel?.writeScopes;
  const ignoreCase = declared?.length && await git(worktree, ['config', '--bool', '--default', 'false', 'core.ignorecase']) === 'true';
  const violations = outsideScope(paths, declared, swarm.spec.scopePrefix, ignoreCase);
  const gitInfo = { changedFiles: files.count, diffStat: (await git(worktree, ['diff', '--cached', '--stat', base])).slice(-1500) };
  const prefix = swarm.spec.scopePrefix ?? '';
  if (swarm.spec.parallel?.hybrid && paths.some((p) => sensitivePath(p.startsWith(prefix) ? p.slice(prefix.length) : p))) gitInfo.independentReview = true;
  if (violations.length) gitInfo.outsideScope = violations.slice(0, 20);
  if (files.count) {
    const patch = path.join(swarm.dir, 'changes.patch');
    await git(worktree, ['diff', '--cached', '--binary', `--output=${patch}`, base]);
    gitInfo.patch = toPosix(patch);
    gitInfo.repo = toPosix(sourceRepo);
    gitInfo.apply = `git -C "${toPosix(sourceRepo)}" apply --whitespace=nowarn "${toPosix(patch)}"`;
  }
  return { files, gitInfo };
}

/**
 * What a swarm changed: a patch from its own worktree, or the checkout's state when it worked in place.
 * @returns {Promise<{files?: object, gitInfo?: object}>} empty when there is no repository to read
 */
export async function workspaceChanges(swarm) {
  if (!fs.existsSync(swarm.workspace) || !(await isGitRepo(swarm.workspace))) return {};
  try {
    if (swarm.branch) return await worktreeChanges(swarm);
    const files = changedFiles(await git(swarm.workspace, ['status', '--porcelain', '--untracked-files=all']));
    return { files, gitInfo: { changedFiles: files.count, diffStat: (await git(swarm.workspace, ['diff', '--stat'])).slice(-1500) } };
  } catch (error) {
    return { gitInfo: { error: error.message } };
  }
}
