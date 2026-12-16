// The `repos` checks a server makes before it claims (spec/v0.md §5 Repos, §6 `pr`): every entry that gets a
// pull request is on the requests repo's host, and this server's account can push where it goes: with `fork`,
// its own fork (there, or to be created), and otherwise the repo itself, which the author may write to too;
// then every entry is resolved to the commit it names now.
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
  /** The issue author, whose write access a pull request to the repo itself (without `fork`) needs. */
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
 * A `fork` entry (spec §6): this server's own fork `push` of `target` is there, or can be created when it first
 * pushes. An account's own repo is pushable, so nobody's role is read. A repo of that name that isn't a fork of
 * `target` stops only this server; a `target` that doesn't allow forking stops every server.
 */
async function forkCheck(o: RepoCheckOptions, name: string, push: string, target: string): Promise<RepoCheck | undefined> {
  const lookup = async (repo: string) => {
    try {
      return await o.gh.repoInfo(repo);
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };
  const info = await lookup(push);
  if (info && 'error' in info) return { ok: false, requester: false, message: `${name}: could not look up the fork ${push}: ${info.error}` };
  if (info) {
    if (isForkOf(info, target)) return undefined;
    return { ok: false, requester: false, message: `${name}: this server's account has ${info.fullName}, which is not a fork of ${target}${info.parent ? ` (it is a fork of ${info.parent})` : ''}, so it can't fork ${target} there` };
  }
  // Missing: created at the first push, if the target may be forked.
  const up = await lookup(target);
  if (up && 'error' in up) return { ok: false, requester: false, message: `${name}: could not look up ${target}: ${up.error}` };
  if (up && !up.allowForking) return { ok: false, requester: true, message: `${name}: ${target} doesn't allow forking, so \`fork: true\` can't deliver there` };
  return undefined;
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
    // With `fork`, only this server's own fork is pushed to, on anyone's request but only on air's own branches
    // (spec §6): the target and the fork need nothing of the author.
    if (entry.fork) {
      const refused = await forkCheck(o, name, `${o.viewer}/${target.repo.split('/')[1]}`, target.repo);
      if (refused) return refused;
      continue;
    }
    const push = target.repo;
    // Our own access first: without push, GitHub won't tell us anyone's role (403, read as none), and the
    // requester would be blamed for the server's lack.
    const mine = await role(push, o.viewer);
    if (mine !== 'write' && mine !== 'maintain' && mine !== 'admin') {
      return { ok: false, requester: false, message: `${name}: this server's account (${o.viewer}) can't push to ${push} (${typeof mine === 'string' ? `${mine} access` : mine.error})` };
    }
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
