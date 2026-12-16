// Workspace layout and `state.json`. Each claim gets a fresh directory
// `<workspace_root>/<owner>__<name>/<issue>-<nonce>/` holding the spec's layout (spec/v0.md §5) plus
// `state.json` and `setup.log`, so a restarted `air serve` can find and re-adopt its work.
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkRepo } from '../gh/index.ts';
import type { Subscription } from '../agents/index.ts';

export const STATE_FILE = 'state.json';
export const LOG_FILE = 'setup.log';
export const REQUEST_FILE = 'request.md';

/**
 * claiming: the claim is being posted and checked; recorded first, so a claim cut off by a crash is found
 * and given back. claimed: won the claim, body snapshotted. setting-up: setup started. ready: setup and check passed and
 * AIR_TASK.md is written. failed: setup failed and the claim was released. released: given back.
 * lost: another server holds the issue (found when setup re-checked the claim). done: delivered (`air:done`);
 * the claim is not released. While the agent runs, the phase stays `ready` and `job` tracks it.
 */
export type Phase = 'claiming' | 'claimed' | 'setting-up' | 'ready' | 'failed' | 'released' | 'lost' | 'done';
/** Phases past the claim: this machine no longer holds the issue. */
export const ENDED_PHASES: readonly Phase[] = ['failed', 'released', 'lost', 'done'];

/**
 * The agent's lifecycle once setup passed (`air serve`, `air run/stop/start`). ready: waiting for a start
 * (`--manual`). running: in its tmux window. stopping: being stopped by `air stop` or the server, so pane
 * death is not a finish. paused: stopped, claim and workspace kept. delivering: the agent finished and
 * the result is going back. failing: giving the issue up as failed (retried until the release posts).
 * checkpointing: stopped early (spec §11), keeping the work so far and posting `partial` (retried likewise).
 * done / failed / partial / cancelled: over.
 */
export type JobStatus = 'ready' | 'running' | 'stopping' | 'paused' | 'delivering' | 'failing' | 'checkpointing' | 'done' | 'failed' | 'partial' | 'cancelled';
/** Job statuses after which the server does nothing more for the job. */
export const ENDED: readonly JobStatus[] = ['done', 'failed', 'partial', 'cancelled'];

/** Whether air is through with a workspace: its claim ended (delivered, failed, released, lost) or its job did. */
export function isEnded(s: State): boolean {
  return ENDED_PHASES.includes(s.phase) || (s.job !== undefined && ENDED.includes(s.job.status));
}
/**
 * operator: `air stop`, or the volunteer closed the window. quota: the subscription ran out (spec §11 rules
 * 1, 2). restart: the window was lost while the server was down. exit: the agent exited without AIR_DONE and
 * gets its one resume (§11 rule 3).
 */
export type PauseReason = 'operator' | 'quota' | 'restart' | 'exit';

/** A release asset air uploaded (an artifact zip or an over-long report), as its `air-result` block needs it. */
export interface UploadedAsset { name: string; id: number; url: string; sha256: string; bytes: number; files?: number }

/** Delivery steps done for one repo. */
export interface RepoDelivery { branch?: string; sha?: string; prUrl?: string; linked?: boolean }

export interface JobRecord {
  status: JobStatus;
  harness: 'claude' | 'codex';
  /** The local subscription it runs on, and the concrete model for the requested tier. */
  subscription: string;
  model: string;
  /** The effort's cost in US dollars at API prices (spec §2), as matched. */
  expectedCost?: number;
  /** The agent's own session id, for `claude --resume` / `codex resume`. */
  sessionId?: string;
  /** Every Claude Code session id the job started, for reading what it spent. */
  sessions?: string[];
  /** `@air_nonce` of the job's tmux pane, so a different pane for the same issue is never adopted. */
  paneNonce?: string;
  /** A fresh start whose agent has not been sent its task yet (`sendTask`): it waits for the agent's screen. */
  taskPending?: boolean;
  /** Start of the current run; agent time before it is in `runMs`. */
  startedAt?: string;
  runMs: number;
  starts: number;
  pausedAt?: string;
  pauseReason?: PauseReason;
  /** A quota pause restarts at or after this time (the window's reset), if the claim still holds. */
  resumeAfter?: string;
  /** Usage reading of `subscription` when the job first started, for effort calibration. */
  usageBefore?: Subscription;
  /**
   * Delivery (or checkpoint) steps already done, so a retry doesn't repeat them: per repo (by `path`) the
   * branch chosen, the commit pushed there, the PR and whether its siblings were added to its body; the
   * uploaded asset (artifact, long report or checkpoint `out/` zip). The final comment is not recorded here:
   * `postResult` finds it on the issue.
   */
  delivery?: { repos?: Record<string, RepoDelivery>; asset?: UploadedAsset };
  /** How many times the agent was resumed after exiting without AIR_DONE (spec §11 rule 3: once). */
  exitResumes?: number;
  /** Why the job is `checkpointing`. With `timeout`, an empty checkpoint makes the result `failed` (§11 rule 5). */
  partial?: { why: string; timeout?: boolean };
  /** Last error from a delivery attempt that will be retried, and how many attempts failed so far. */
  lastError?: string;
  deliveryAttempts?: number;
  /** Why the job is `failing`, so a retried failure posts the same reason. */
  failure?: { step: string; detail: string };
  /**
   * What the ended job cost at API prices (US dollars), from its agent's records, with the models the price
   * table doesn't cover; for a manual subscription, whether that was charged to the budget, or why not.
   * Recorded so the job is settled once.
   */
  spend?: { usd?: number; unpriced?: string[]; charged: boolean; why?: string };
  /**
   * The running agent seems to wait on a person (a prompt on its screen, or a screen that stopped changing):
   * what for, the fix, since when, and whether the issue was told. Cleared when its screen moves on.
   */
  waiting?: { prompt: string; what: string; fix: string; since: string; notified?: boolean };
  /** Issue comments posted so far about waiting on the volunteer (at most MAX_WAITING_COMMENTS). */
  waitingComments?: number;
}

/** A `repos` entry (by `path`) and the commit its `ref` or `pr` resolved to when the claim was made (spec §5). */
export interface ResolvedRepo { path: string; sha: string }

export interface State {
  version: 1;
  repo: string;
  issue: number;
  title: string;
  author: string;
  url: string;
  host: string;
  /** This server's GitHub login: it pushes, and owns the fork a `fork` entry is pushed to. */
  login: string;
  nonce: string;
  /** The claim comment, once it is posted. */
  claimCommentId?: number;
  /** Every `repos` entry, in order, with the commit every checkout of this claim uses. */
  repos: ResolvedRepo[];
  phase: Phase;
  /** Failing step, when phase is `failed`. */
  failure?: string;
  job?: JobRecord;
  createdAt: string;
  updatedAt: string;
}

export function repoDir(root: string, repo: string): string {
  checkRepo(repo);
  return join(root, repo.replace('/', '__'));
}

export function workspaceDir(root: string, repo: string, issue: number, nonce: string): string {
  if (!Number.isSafeInteger(issue) || issue < 1) throw new Error(`bad issue number ${issue}`);
  if (!/^[A-Za-z0-9]{8,64}$/.test(nonce)) throw new Error(`bad nonce ${nonce}`);
  return join(repoDir(root, repo), `${issue}-${nonce}`);
}

/** Creates the workspace (it must not exist yet) with `out/` and the body being claimed, and writes state.json. */
export function createWorkspace(root: string, state: State, body: string): string {
  const dir = workspaceDir(root, state.repo, state.issue, state.nonce);
  mkdirSync(repoDir(root, state.repo), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 }); // throws EEXIST: a workspace is always fresh
  mkdirSync(join(dir, 'out'));
  writeFileSync(join(dir, REQUEST_FILE), body, { flag: 'wx' });
  writeState(dir, state);
  return dir;
}

export function writeState(dir: string, state: State): void {
  const tmp = join(dir, `.${STATE_FILE}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, join(dir, STATE_FILE));
}

export function readState(dir: string): State {
  const s = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as State;
  if (s.version !== 1) throw new Error(`${join(dir, STATE_FILE)}: unsupported state version ${String(s.version)}`);
  return s;
}

export function updateState(dir: string, patch: Partial<State>, now = new Date()): State {
  const s = { ...readState(dir), ...patch, updatedAt: now.toISOString() };
  writeState(dir, s);
  return s;
}

/** Every workspace for `issue` with a readable state.json, newest first. */
export function findWorkspaces(root: string, repo: string, issue: number): { dir: string; state: State }[] {
  let names: string[];
  try {
    names = readdirSync(repoDir(root, repo));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: { dir: string; state: State }[] = [];
  for (const name of names) {
    if (!name.startsWith(`${issue}-`)) continue;
    const dir = join(repoDir(root, repo), name);
    try {
      const state = readState(dir);
      if (state.issue === issue && state.repo === repo) out.push({ dir, state });
    } catch {
      // not a workspace, or a half-written one
    }
  }
  return out.sort((a, b) => b.state.createdAt.localeCompare(a.state.createdAt));
}

/** Every workspace of `repo` with a readable state.json. */
export function allWorkspaces(root: string, repo: string): { dir: string; state: State }[] {
  let names: string[];
  try {
    names = readdirSync(repoDir(root, repo));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: { dir: string; state: State }[] = [];
  for (const name of names) {
    if (!/^\d+-[A-Za-z0-9]+$/.test(name)) continue;
    const dir = join(repoDir(root, repo), name);
    try {
      const state = readState(dir);
      if (state.repo === repo) out.push({ dir, state });
    } catch {
      // not a workspace, or a half-written one
    }
  }
  return out.sort((a, b) => a.state.createdAt.localeCompare(b.state.createdAt));
}

/** Every workspace under `root`, of every requests repo with a directory there (`<owner>__<name>`). */
export function everyWorkspace(root: string): { dir: string; state: State }[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: { dir: string; state: State }[] = [];
  for (const name of names.sort()) {
    const repo = name.replace('__', '/');
    try {
      checkRepo(repo);
    } catch {
      continue; // not a repo directory of air's
    }
    if (repoDir(root, repo) === join(root, name)) out.push(...allWorkspaces(root, repo));
  }
  return out;
}

/** The newest workspace whose claim is still ours (claimed, setting up or ready). */
export function activeWorkspace(root: string, repo: string, issue: number): { dir: string; state: State } | undefined {
  return findWorkspaces(root, repo, issue).find((w) => ['claimed', 'setting-up', 'ready'].includes(w.state.phase));
}
