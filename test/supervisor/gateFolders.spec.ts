import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readEvents } from '../../src/db/apply.ts';
import * as store from '../../src/db/store.ts';
import type { Gate } from '../../src/shared/types.ts';
import { inProcess, type InProcess } from '../fixtures/inProcess.ts';
import { looked, staged, type Scene } from '../fixtures/staged.ts';
import { employee, fileAt, gitIn, gitRepo, repo, team, world, type World } from '../helpers.ts';

// Real git and real gates.
vi.setConfig({ testTimeout: 30_000 });

let open: World | undefined;
afterEach(async () => {
  await open?.sup.stop();
  open = undefined;
});

// Each gate fails once the file it names is there. Another team's work brings that file while the task is under way,
// so a gate that is run on the two put together fails, and one that is not run lets the task land.
const stopsAt = (name: string, file: string, paths?: string[]): Gate => ({ name, command: `test ! -f ${file}`, timeoutMinutes: 1, lock: null, ...(paths ? { paths } : {}) });
type Setup = { w: World; fixture: InProcess; repoPath: string };

function oneWorker(gates: Gate[], play: (scene: Scene, repoPath: string) => Promise<void> | void): Setup {
  const repoPath = gitRepo(['team'], { 'README.md': 'hello\n', 'ios/APP.md': 'app\n', 'backend/API.md': 'api\n' });
  const fixture = inProcess(staged((scene) => play(scene, repoPath)));
  const w = (open = world(fixture.spawn, {
    repos: [repo({ path: repoPath, gates })],
    teams: [team({ selfManaged: true, repos: [{ repoId: 'repo1', baseBranch: 'team', mergeTarget: 'team' }] })],
    employees: [employee({ capabilities: ['read_files', 'run_commands', 'write_code'] })],
  }));
  return { w, fixture, repoPath };
}
async function drain({ w, fixture }: Setup, max = 40): Promise<void> {
  let quiet = 0;
  for (let i = 0; i < max && quiet < 2; i++) {
    await w.sup.tick();
    await fixture.idle();
    await w.sup.settle();
    quiet = store.liveRuns(w.db).length === 0 && store.openRequests(w.db).length === 0 ? quiet + 1 : 0;
  }
}
const task = (setup: Setup, gates: string[]) => setup.w.sup.createTask({ teamId: 'team1', assigneeId: 'emp1', title: 'Greet', brief: 'Write the greeting.', doneCondition: 'It greets.', gates });
/** Another team lands on the branch while the task is under way: a commit on it that the task's folder has not seen. */
function landsMeanwhile(repoPath: string, file: string): void {
  if (gitIn(repoPath, 'ls-tree', '--name-only', 'team', '--', file) !== '') return; // it landed already: a later session of the same task
  gitIn(repoPath, 'checkout', '-q', 'team');
  fs.mkdirSync(path.dirname(path.join(repoPath, file)), { recursive: true });
  fs.writeFileSync(path.join(repoPath, file), 'from another team\n');
  gitIn(repoPath, 'add', '-A');
  gitIn(repoPath, 'commit', '-q', '-m', `Another team: ${file}`);
  gitIn(repoPath, 'checkout', '-q', 'main');
}
const started = (setup: Setup): string[] => readEvents(setup.w.db, 0, 10_000).flatMap((row) => (row.event.kind === 'gate_started' ? [row.event.name] : []));

describe('a gate knows the folders it checks', () => {
  it('does not run a gate at the report when the work changed nothing in the folders the gate checks, and says so', async () => {
    const setup = oneWorker([stopsAt('ios', 'NEVER', ['ios', 'docs/contract']), stopsAt('rust', 'NEVER', ['backend/'])], async (s) => {
      s.write('backend/API.md', 'api, with a route\n');
      await s.engine('report_done', { summary: 'A route.' });
    });
    const made = task(setup, ['ios', 'rust']);
    await drain(setup);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
    const [run] = store.runsOf(setup.w.db, made.id);
    expect(run!.gateResults.map((result) => [result.name, result.exitCode, result.skipped])).toEqual([
      ['ios', 0, true],
      ['rust', 0, undefined],
    ]);
    expect(run!.gateResults[0]!.output).toMatch(/Not run: it checks ios, docs\/contract, and this work changes nothing there/);
    expect(started(setup)).toEqual(['rust']);
  });

  it('runs a gate that names no folders whatever the work changed', async () => {
    const setup = oneWorker([stopsAt('all', 'NEVER')], async (s) => {
      s.write('backend/API.md', 'api, with a route\n');
      await s.engine('report_done', { summary: 'A route.' });
    });
    const made = task(setup, ['all']);
    await drain(setup);
    expect(store.runsOf(setup.w.db, made.id)[0]!.gateResults.map((result) => [result.name, result.skipped])).toEqual([['all', undefined]]);
    expect(started(setup)).toEqual(['all']);
  });

  it('does not take a gate that was not needed for one that passed: once the work reaches its folders it is run', async () => {
    let reports = 0;
    const setup = oneWorker([stopsAt('ios', 'ios/BROKEN.md', ['ios'])], async (s) => {
      // First only the backend, and the report is of work the gate does not check. Sent back by nobody: the second task brings the broken file.
      if (++reports === 1) s.write('backend/API.md', 'api, with a route\n');
      else s.write('ios/BROKEN.md', 'broken\n');
      await s.engine('report_done', { summary: 'Done.' });
    });
    const first = task(setup, ['ios']);
    await drain(setup);
    expect(store.runsOf(setup.w.db, first.id)[0]!.gateResults).toMatchObject([{ name: 'ios', exitCode: 0, skipped: true }]);
    const second = task(setup, ['ios']);
    await drain(setup);
    expect(store.runsOf(setup.w.db, second.id)[0]!.gateResults).toMatchObject([{ name: 'ios', exitCode: 1 }]);
    expect(store.runsOf(setup.w.db, second.id)[0]!.gateResults[0]!.skipped).toBeUndefined();
  });
});

describe('landing on a branch another team moved', () => {
  it('does not run a gate again when what came in changed nothing in the folders the gate checks', async () => {
    // The file that would fail it is outside its folders: run on the two together it would fail, and it is not run.
    const setup = oneWorker([stopsAt('ios', 'backend/OTHER.md', ['ios'])], async (s, repoPath) => {
      s.write('ios/APP.md', 'app, with a tab\n');
      landsMeanwhile(repoPath, 'backend/OTHER.md');
      await s.engine('report_done', { summary: 'A tab.' });
    });
    const made = task(setup, ['ios']);
    await drain(setup);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
    expect(fileAt(setup.repoPath, 'team', 'ios/APP.md')).toBe('app, with a tab');
    expect(fileAt(setup.repoPath, 'team', 'backend/OTHER.md')).toBe('from another team');
  });

  it('runs a gate again when both the work and what came in changed files in its folders', async () => {
    const setup = oneWorker([stopsAt('ios', 'ios/OTHER.md', ['ios'])], async (s, repoPath) => {
      if (s.resumed) return;
      s.write('ios/APP.md', 'app, with a tab\n');
      landsMeanwhile(repoPath, 'ios/OTHER.md');
      await s.engine('report_done', { summary: 'A tab.' });
    });
    const made = task(setup, ['ios']);
    await drain(setup, 6);
    // The two together fail the gate: the work is not landed, and its author is told which gate.
    expect(store.getTask(setup.w.db, made.id)?.mergedInto ?? null).toBeNull();
    expect(fileAt(setup.repoPath, 'team', 'ios/APP.md')).toBe('app');
    expect(store.requestsOf(setup.w.db, made.id).concat().length + store.runsOf(setup.w.db, made.id).length).toBeGreaterThan(1);
  });

  it('does not run a gate again for folders only the other team changed: the work brings nothing new there', async () => {
    const setup = oneWorker([stopsAt('ios', 'ios/OTHER.md', ['ios']), stopsAt('rust', 'NEVER', ['backend'])], async (s, repoPath) => {
      s.write('backend/API.md', 'api, with a route\n');
      landsMeanwhile(repoPath, 'ios/OTHER.md');
      await s.engine('report_done', { summary: 'A route.' });
    });
    const made = task(setup, ['ios', 'rust']);
    await drain(setup);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
    expect(fileAt(setup.repoPath, 'team', 'backend/API.md')).toBe('api, with a route');
  });

  it('runs a gate that names no folders again whenever the branch moved', async () => {
    const setup = oneWorker([stopsAt('all', 'backend/OTHER.md')], async (s, repoPath) => {
      if (s.resumed) return;
      s.write('ios/APP.md', 'app, with a tab\n');
      landsMeanwhile(repoPath, 'backend/OTHER.md');
      await s.engine('report_done', { summary: 'A tab.' });
    });
    const made = task(setup, ['all']);
    await drain(setup, 6);
    expect(store.getTask(setup.w.db, made.id)?.mergedInto ?? null).toBeNull();
    expect(fileAt(setup.repoPath, 'team', 'ios/APP.md')).toBe('app');
  });
});

describe('a gate that was not needed is not something anyone checked', () => {
  // The gate fails whenever it is run, and checks only ios. The work changes the backend.
  const never: Gate = { name: 'ios', command: 'false', timeoutMinutes: 1, lock: null, paths: ['ios'] };
  function reviewed(review: (scene: Scene) => Promise<unknown>, mergeTarget: string | null = 'team'): Setup {
    const repoPath = gitRepo(['team'], { 'README.md': 'hello\n', 'ios/APP.md': 'app\n', 'backend/API.md': 'api\n' });
    const fixture = inProcess(
      staged(async (s) => {
        if (s.mode === 'review') return void (await review(s));
        if (s.resumed) return;
        s.write('backend/API.md', 'api, with a route\n');
        await s.engine('report_done', { summary: 'A route.' });
      }),
    );
    const w = (open = world(fixture.spawn, {
      repos: [repo({ path: repoPath, gates: [never, { name: 'rust', command: 'true', timeoutMinutes: 1, lock: null, paths: ['backend'] }] })],
      teams: [team({ selfManaged: true, repos: [{ repoId: 'repo1', baseBranch: 'team', mergeTarget }] })],
      employees: [employee({ capabilities: ['read_files', 'run_commands', 'write_code'] }), employee({ id: 'emp2', name: 'Grace', capabilities: ['read_files'] })],
    }));
    return { w, fixture, repoPath };
  }
  const asked = (setup: Setup, gates: string[]) => setup.w.sup.createTask({ teamId: 'team1', assigneeId: 'emp1', reviewerId: 'emp2', title: 'Greet', brief: 'Write the greeting.', doneCondition: 'It greets.', gates });

  it('refuses an approval that names nothing else, says why, and does not run the gate for it', async () => {
    const replies: { ok: boolean; text: string }[] = [];
    const setup = reviewed(async (s) => {
      replies.push(await s.engine('submit_review', { verdict: 'approve', notes: '', checks: [{ gate: 'ios' }] }));
      await s.engine('submit_review', { verdict: 'approve', notes: '', ...looked(s) });
    });
    const made = asked(setup, ['ios']);
    await drain(setup);
    expect(replies[0]).toMatchObject({ ok: false });
    expect(replies[0]!.text).toMatch(/The gate "ios" was not run on this work: nothing it checks was changed\. It is not something you checked/);
    expect(started(setup)).toEqual([]);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
    expect(store.runsOf(setup.w.db, made.id).find((run) => run.mode === 'review')).toMatchObject({ reason: 'approved', claimedGates: [] });
  });

  it('leaves it out of what an approval is recorded as having checked, named in the list or in the notes, and does not run it', async () => {
    const setup = reviewed((s) => s.engine('submit_review', { verdict: 'approve', notes: 'The ios gate passes, and so does rust.', checks: [{ gate: 'ios' }, ...looked(s).checks] }));
    const made = asked(setup, ['ios', 'rust']);
    await drain(setup);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
    const review = store.runsOf(setup.w.db, made.id).find((run) => run.mode === 'review')!;
    expect(review.reason).toBe('approved');
    expect(review.claimedGates).toEqual(['rust']);
    expect(review.checks).toHaveLength(1);
    // rust ran once, at the report. ios never did.
    expect(started(setup)).toEqual(['rust']);
  });

  it('is told apart from a gate that passed where a reviewer and a merge card are shown the gates', async () => {
    let prompt = '';
    const setup = reviewed(async (s) => {
      prompt = s.input.prompt;
      await s.engine('submit_review', { verdict: 'approve', notes: '', ...looked(s) });
    }, null);
    asked(setup, ['ios', 'rust']);
    await drain(setup);
    expect(prompt).toMatch(/- ios: not needed\. Not run: it checks ios, and this work changes nothing there\./);
    expect(prompt).not.toMatch(/ios: passed/);
    expect(prompt).toMatch(/- rust: passed \(exit 0\)/);
    const [card] = store.openDecisions(setup.w.db);
    expect(card).toMatchObject({ kind: 'merge' });
    expect(card!.text).toMatch(/Approved by Grace, gates green \(rust; not needed: ios\);/);
  });
});
