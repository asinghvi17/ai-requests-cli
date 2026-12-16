// `deliver: pr` from a fork (spec/v0.md §6): the branch goes only to the serving account's own fork
// `<login>/<name>`, created when it is missing, and the pull request on the target is cross-repo
// (`<login>:air/<N>`), a draft by default. Real git against local bare repos; GitHub through the gh fakes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGh } from '../gh/gh.ts';
import { requestsRepo } from '../gh/issues.ts';
import { fakeGitHub } from '../gh/testing/fake.ts';
import { fakeGh } from '../gh/testing/fake-gh.ts';
import { insteadOfAll, makeBareRepo } from '../lib/git-fixture.ts';
import { parseFrontMatter } from '../request/frontmatter.ts';
import { createTrust } from '../request/trust.ts';
import type { Config } from '../setup/config.ts';
import { claim } from './claim.ts';
import type { ServeContext } from './context.ts';
import { checkpoint, deliver } from './deliver.ts';
import { serveGitHub } from './github.ts';
import type { Tmux } from './tmux/tmux.ts';
import { readState, updateState } from './workspace-state.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'air-deliver-fork-'));
  dirs.push(d);
  return d;
};

const UPSTREAM = 'https://github.com/o/service';
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
/** The branches of a bare repo, as `name sha`. */
const heads = (bare: string) => git(bare, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads').split('\n').filter(Boolean);

const body = (repo: string[]) =>
  `---\nair: 0\neffort: S\ndeliver: pr\nrepos:\n  - url: ${UPSTREAM}\n    ref: main\n${repo.map((l) => `    ${l}\n`).join('')}---\n\n## Task\n\nDo it.\n\n## Done when\n\n- done\n\n## Context\n\nThe repo.\n`;

/**
 * Issue 7 claimed by `bot` with the agent's work committed in repo/service. With `forked`, bot's fork
 * bot/service has a bare repo on disk (GitHub knows it only if `setup` adds it, or `createFork` makes it);
 * `setup` arranges the fake GitHub before the claim.
 */
async function claimed(repo: string[], forked: boolean, setup: (gh: ReturnType<typeof fakeGitHub>) => void) {
  const d = tmp();
  const up = makeBareRepo(join(d, 'up'));
  const forkBare = join(d, 'fork.git');
  git(d, 'clone', '-q', '--bare', up.bare, forkBare);
  const pairs: [string, string][] = [[up.bare, UPSTREAM]];
  if (forked) pairs.push([forkBare, 'https://github.com/bot/service.git']);
  const env = insteadOfAll(pairs, GIT_ENV);

  const store = fakeGitHub();
  const b = body(repo);
  store.addIssue({ number: 7, body: b, author: 'alice', title: 'Fix it' });
  store.addRepo('o/service');
  setup(store);
  const fg = fakeGh(store);
  const gh = requestsRepo('o/requests', createGh(fg.run, { timeoutMs: 5000 }));
  const root = tmp();
  const won = await claim({ gh, issue: 7, root, host: 'box', waitMs: 0, nonce: 'aaaaaaaaaaaa', ghHost: 'github.com', env });
  if (won.status !== 'won') throw new Error(`should win: ${JSON.stringify(won)}`);
  updateState(won.dir, { phase: 'ready', job: { status: 'delivering', harness: 'claude', subscription: 'max', model: 'sonnet', runMs: 0, starts: 1 } }, new Date());

  const work = join(won.dir, 'repo', 'service');
  git(won.dir, 'clone', '-q', '-b', 'main', up.bare, work);
  writeFileSync(join(work, 'README'), 'fixed\n');
  git(work, 'checkout', '-q', '-b', 'fix');
  git(work, 'commit', '-q', '-am', 'fix');
  const sha = git(work, 'rev-parse', 'HEAD');
  writeFileSync(join(won.dir, 'out', 'REPORT.md'), 'Fixed it.\n');

  const logs: string[] = [];
  const ctx: ServeContext = {
    gh, api: serveGitHub('o/requests', createGh(fg.run, { timeoutMs: 5000 })), tmux: {} as Tmux, config: {} as Config,
    root, host: 'box', ghHost: 'github.com', env, stateDir: tmp(), trust: createTrust(gh),
    usage: async () => [], agentEnv: () => ({}), log: (s) => logs.push(s), now: () => new Date(), stopGraceMs: 0, resumeCheckMs: 0, agentReadyMs: 0,
  };
  const fm = parseFrontMatter(b);
  if (!fm.ok) throw new Error('bad body');
  return { ctx, store, fg, dir: won.dir, request: fm.request, up: up.bare, forkBare, sha, logs };
}

/** Each test makes repos and runs git many times: more than bun's default 5 s on a slow runner. */
const SLOW = { timeout: 60_000 };

/** GitHub knows o/service and, with `fork`, bot's fork of it. */
const withFork = (gh: ReturnType<typeof fakeGitHub>) => {
  gh.addRepo('o/service');
  gh.addRepo('bot/service', 'o/service');
};

test("fork exists: the branch goes to the server's own fork only, and a draft cross-repo PR is opened on the target", SLOW, async () => {
  const w = await claimed(['fork: true'], true, withFork);
  const upBefore = heads(w.up);
  const r = await deliver(w.ctx, w.dir, readState(w.dir), w.request, 'footer', undefined);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(heads(w.forkBare).includes(`air/7 ${w.sha}`));
  assert.deepEqual(heads(w.up), upBefore, 'nothing is pushed to the target');
  assert.equal(w.fg.pulls.length, 1);
  const pr = w.fg.pulls[0]!;
  assert.deepEqual([pr.repo, pr.head, pr.base, pr.draft], ['o/service', 'bot:air/7', 'main', true]);
  assert.match(pr.body, /^Part of o\/requests#7\n\nFixed it\./);
  // The result comment links the cross-repo PR, and its result block lists it.
  if (!r.ok) return;
  assert.match(r.comment, /^Opened a pull request:\n\n- `service`: draft https:\/\/github\.com\/o\/service\/pull\/100 from branch `bot:air\/7`/);
  assert.match(r.comment, /prs:\n {2}- repo: service\n {4}url: https:\/\/github\.com\/o\/service\/pull\/100/);
  assert.ok(!w.store.log.some((l) => l.startsWith('createFork')));
});

test('fork missing: serve creates it with gh, then pushes there', SLOW, async () => {
  const w = await claimed(['fork: true'], true, (gh) => gh.addRepo('o/service'));
  const r = await deliver(w.ctx, w.dir, readState(w.dir), w.request, 'footer', undefined);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(w.store.log.includes('createFork o/service'));
  assert.ok(w.fg.calls.includes('api repos/o/service/forks --method POST --input -'), w.fg.calls.join('\n'));
  assert.deepEqual(w.store.repos.get('bot/service'), { fullName: 'bot/service', parent: 'o/service', source: 'o/service', allowForking: true });
  assert.ok(w.logs.includes('#7: forked o/service to bot/service'));
  assert.ok(heads(w.forkBare).includes(`air/7 ${w.sha}`));
  assert.deepEqual(w.fg.pulls.map((p) => [p.head, p.draft]), [['bot:air/7', true]]);
});

test("at delivery, a repo in the fork's place that is not a fork of the target, or a fork under another name, is not pushed to", SLOW, async () => {
  // bot has made a repo called `service` of its own since the claim.
  const mine = await claimed(['fork: true'], true, (gh) => gh.addRepo('o/service'));
  mine.store.addRepo('bot/service');
  await assert.rejects(deliver(mine.ctx, mine.dir, readState(mine.dir), mine.request, 'footer', undefined), /bot\/service is not a fork of o\/service/);
  assert.deepEqual(heads(mine.forkBare).filter((h) => h.startsWith('air/')), []);
  assert.deepEqual(mine.fg.pulls, []);
  // bot's fork of o/service is renamed: GitHub hands back that fork, which is not bot/service.
  const renamed = await claimed(['fork: true'], true, (gh) => gh.addRepo('o/service'));
  renamed.store.addRepo('bot/svc', 'o/service');
  await assert.rejects(deliver(renamed.ctx, renamed.dir, readState(renamed.dir), renamed.request, 'footer', undefined), /GitHub forked o\/service to bot\/svc, not bot\/service/);
  assert.deepEqual(heads(renamed.forkBare).filter((h) => h.startsWith('air/')), []);
  assert.deepEqual(renamed.fg.pulls, []);
});

test("resumed from a checkpoint in another server's fork: the work goes to a new branch of this server's own fork", SLOW, async () => {
  const resume = (owner: string) => ({ branches: [{ repo: 'service', branch: 'air/7-2', sha: 'c'.repeat(40), owner }] });
  const other = await claimed(['fork: true'], true, withFork);
  const r = await deliver(other.ctx, other.dir, readState(other.dir), { ...other.request, resume: resume('carol') }, 'footer', undefined);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(heads(other.forkBare).includes(`air/7 ${other.sha}`));
  assert.deepEqual(other.fg.pulls.map((p) => p.head), ['bot:air/7']);
  // In its own fork, the server moves the checkpoint branch on (here gone since, so free to take).
  const own = await claimed(['fork: true'], true, withFork);
  const o = await deliver(own.ctx, own.dir, readState(own.dir), { ...own.request, resume: resume('Bot') }, 'footer', undefined);
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.ok(heads(own.forkBare).includes(`air/7-2 ${own.sha}`));
  assert.deepEqual(own.fg.pulls.map((p) => p.head), ['bot:air/7-2']);
});

test('draft: false from a fork opens a ready PR; draft: true without a fork opens a draft on the repo itself', SLOW, async () => {
  const ready = await claimed(['fork: true', 'draft: false'], true, withFork);
  const r = await deliver(ready.ctx, ready.dir, readState(ready.dir), ready.request, 'footer', undefined);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(ready.fg.pulls.map((p) => [p.head, p.draft]), [['bot:air/7', undefined]]);
  assert.doesNotMatch(r.ok ? r.comment : '', /draft/);

  const same = await claimed(['draft: true'], false, (gh) => {
    gh.setPermission('o/service', 'bot', 'write');
    gh.setPermission('o/service', 'alice', 'write');
  });
  const s = await deliver(same.ctx, same.dir, readState(same.dir), same.request, 'footer', undefined);
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.ok(heads(same.up).includes(`air/7 ${same.sha}`));
  assert.deepEqual(same.fg.pulls.map((p) => [p.repo, p.head, p.draft]), [['o/service', 'air/7', true]]);
  assert.match(s.ok ? s.comment : '', /- `service`: draft https:\/\/github\.com\/o\/service\/pull\/100 from branch `air\/7`/);
});

test('a lost PR response is found again by its cross-repo head', SLOW, async () => {
  const w = await claimed(['fork: true'], true, withFork);
  w.fg.failNextPull = true;
  const r = await deliver(w.ctx, w.dir, readState(w.dir), w.request, 'footer', undefined);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(w.fg.pulls.length, 1);
  assert.ok(w.fg.calls.includes(`api repos/o/service/pulls?state=open&head=${encodeURIComponent('bot:air/7')} --method GET`), w.fg.calls.join('\n'));
});

test("a checkpoint pushes to the fork too, with no pull request, and names the fork's owner", SLOW, async () => {
  const w = await claimed(['fork: true'], true, withFork);
  const upBefore = heads(w.up);
  const c = await checkpoint(w.ctx, w.dir, readState(w.dir), w.request);
  assert.deepEqual(c.resume?.branches, [{ repo: 'service', branch: 'air/7', sha: w.sha, owner: 'bot' }]);
  assert.match(c.text, /pushed to branch `air\/7` of https:\/\/github\.com\/bot\/service\.git/);
  assert.ok(heads(w.forkBare).includes(`air/7 ${w.sha}`));
  assert.deepEqual(heads(w.up), upBefore);
  assert.deepEqual(w.fg.pulls, []);
});
