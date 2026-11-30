// The `repos` checks a server makes before it claims (spec/v0.md §5 Repos, §6 `pr`): every entry that gets a
// pull request is on the requests repo's host, its author may write to where it is pushed (the repo, or its
// `fork` unless that is this server's own) and this server's account can push there; then every entry is
// resolved to the commit it names now.
import type { RepoInfo, RequestsRepo } from '../gh/index.ts';
import { code, type RepoEntry, type Request } from '../request/index.ts';
import { githubRepo, resolveRepo, type ResolveOptions } from '../lib/index.ts';
import type { ResolvedRepo } from './workspace-state.ts';

const WRITE = ['write', 'maintain', 'admin'];

/** Whether `entry` gets a pull request: the request delivers `pr` and the entry isn't `deliver: none`. */
export function delivers(request: Request, entry: RepoEntry): boolean {
  return request.deliver === 'pr' && entry.deliver !== 'none';
}

export type RepoCheck =
  | { ok: true; repos: ResolvedRepo[] }
  /** `requester`: the request (or its author's access) must change; otherwise only this server can't serve it. */
  | { ok: false; requester: boolean; message: string };

export interface RepoCheckOptions {
  gh: RequestsRepo;
  request: Request;
  /** The issue author, whose write access a pull request needs. */
  author: string;
  /** This server's account, which pushes. */
  viewer: string;
  /** The requests repo's GitHub host. */
  ghHost: string;
  /** git's environment for resolving (the server's credentials). */
  env?: NodeJS.ProcessEnv;
  resolve?: (entry: RepoEntry, opts: ResolveOptions) => ReturnType<typeof resolveRepo>;
}

/** GitHub logins compare case-insensitively. */
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether `info` is a fork of `target`: its parent or the root of its fork network is `target`. */
export function isForkOf(info: RepoInfo, target: string): boolean {
  return [info.parent, info.source].some((r) => r !== undefined && same(r, target));
}

/**
 * A `fork` entry's fork `push` (spec §6): `exists` as a fork of `target`, or `create`, missing but this server's
 * own to create when it first pushes. Anything else is a refusal: missing under another account, or a repo
 * that isn't a fork of `target`.
 */
async function forkCheck(o: RepoCheckOptions, name: string, push: string, target: string, owner: string): Promise<'exists' | 'create' | RepoCheck> {
  let info;
  try {
    info = await o.gh.repoInfo(push);
  } catch (e) {
    return { ok: false, requester: false, message: `${name}: could not look up the fork ${push}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!info) {
    if (same(owner, o.viewer)) return 'create';
    return { ok: false, requester: true, message: `${name}: the fork ${push} doesn't exist, and air creates a missing fork only for a server running as ${owner}; fork ${target} to ${owner} first` };
  }
  if (!isForkOf(info, target)) {
    return { ok: false, requester: true, message: `${name}: ${info.fullName} is not a fork of ${target}${info.parent ? ` (it is a fork of ${info.parent})` : ''}, so \`fork: ${owner}\` can't deliver there` };
  }
  return 'exists';
}

export async function checkRepos(o: RepoCheckOptions): Promise<RepoCheck> {
  const { gh, request } = o;
  const role = async (repo: string, login: string) => {
    try {
      return await gh.permission(repo, login);
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };
  for (const [i, entry] of request.repos.entries()) {
    if (!delivers(request, entry)) continue;
    const name = `\`repos[${i}]\` (${code(entry.path)})`;
    const target = githubRepo(entry.url, o.ghHost);
    if ('error' in target) return { ok: false, requester: true, message: `${name}: ${target.error}; \`deliver: pr\` can only push there` };
    // With `fork`, only the fork is pushed to: the checks are on it, and the target needs nothing of anyone.
    let push = target.repo;
    if (entry.fork !== undefined) {
      push = `${entry.fork}/${target.repo.split('/')[1]}`;
      const fork = await forkCheck(o, name, push, target.repo, entry.fork);
      if (fork !== 'exists') {
        if (fork === 'create') continue;
        return fork;
      }
    }
    // Our own access first: without push, GitHub won't tell us anyone's role (403, read as none), and the
    // requester would be blamed for the server's lack.
    const mine = await role(push, o.viewer);
    if (mine !== 'write' && mine !== 'maintain' && mine !== 'admin') {
      return { ok: false, requester: false, message: `${name}: this server's account (${o.viewer}) can't push to ${push} (${typeof mine === 'string' ? `${mine} access` : mine.error})` };
    }
    // The server's own fork is pushed to on anyone's request, but only on air's own branches (spec §6).
    if (entry.fork !== undefined && same(entry.fork, o.viewer)) continue;
    const author = await role(push, o.author);
    if (typeof author !== 'string') return { ok: false, requester: false, message: `${name}: could not read @${o.author}'s permission on ${push}: ${author.error}` };
    if (!WRITE.includes(author)) {
      return { ok: false, requester: true, message: `${name}: @${o.author} has ${author} access to ${push}; \`deliver: pr\` needs write or admin there` };
    }
  }
  const resolve = o.resolve ?? resolveRepo;
  const repos: ResolvedRepo[] = [];
  for (const [i, entry] of request.repos.entries()) {
    const r = await resolve(entry, { ...(o.env ? { env: o.env } : {}), branch: delivers(request, entry) });
    if ('error' in r) return { ok: false, requester: true, message: `\`repos[${i}]\` (${code(entry.path)}) can't be resolved to a commit: ${r.error}` };
    repos.push({ path: entry.path, sha: r.sha });
  }
  return { ok: true, repos };
}
