import { afterEach, describe, expect, it, vi } from 'vitest';
import { apply } from '../../src/db/apply.ts';
import * as store from '../../src/db/store.ts';
import type { Gate } from '../../src/shared/types.ts';
import { inProcess, type InProcess } from '../fixtures/inProcess.ts';
import { looked, staged, type Scene } from '../fixtures/staged.ts';
import { employee, fileAt, gitRepo, repo, team, world, type World } from '../helpers.ts';

// Real git.
vi.setConfig({ testTimeout: 30_000 });

let open: World | undefined;
afterEach(async () => {
  await open?.sup.stop();
  open = undefined;
});

type Setup = { w: World; fixture: InProcess; repoPath: string; prompts: Map<string, string[]> };
const able = { capabilities: ['read_files', 'run_commands', 'write_code'] as const };

/**
 * Two teams on one branch. Government (Gia leads Ada) builds a feature and owns its two folders. Core (Rui leads) owns
 * the backend, where the router is: shared ground that Government's feature has to touch.
 */
function twoTeams(play: (scene: Scene) => Promise<void> | void, over: { coreLead?: string | null; maxReviewRounds?: number; gates?: Gate[] } = {}): Setup {
  const prompts = new Map<string, string[]>();
  const fixture = inProcess(
    staged(async (scene) => {
      prompts.set(scene.who, [...(prompts.get(scene.who) ?? []), scene.input.prompt]);
      await play(scene);
    }),
  );
  const repoPath = gitRepo(['team'], { 'README.md': 'hello\n', 'backend/router.md': 'routes\n', 'backend/government/API.md': 'api\n', 'ios/Government/VIEW.md': 'view\n' });
  const on = { repoId: 'repo1', baseBranch: 'team', mergeTarget: 'team' };
  const w = (open = world(fixture.spawn, {
    repos: [repo({ path: repoPath, gates: over.gates ?? [] })],
    teams: [
      team({ id: 'gov', name: 'Government', leadId: 'govpm', repos: [{ ...on, owns: ['backend/government', 'ios/Government'] }], ...(over.maxReviewRounds ? { maxReviewRounds: over.maxReviewRounds } : {}) }),
      team({ id: 'core', name: 'Core', leadId: over.coreLead === undefined ? 'corepm' : over.coreLead, repos: [{ ...on, owns: ['backend'] }] }),
    ],
    employees: [
      employee({ id: 'govpm', teamId: 'gov', name: 'Gia', capabilities: [...able.capabilities] }),
      employee({ id: 'goveng', teamId: 'gov', name: 'Ada', capabilities: [...able.capabilities] }),
      employee({ id: 'corepm', teamId: 'core', name: 'Rui', capabilities: [...able.capabilities] }),
      employee({ id: 'coreeng', teamId: 'core', name: 'Kai', capabilities: [...able.capabilities] }),
    ],
  }));
  return { w, fixture, repoPath, prompts };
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
const page = (setup: Setup) => setup.w.sup.createTask({ teamId: 'gov', title: 'A politician page', brief: 'One page, end to end.', doneCondition: 'The page shows a politician.', capUsd: 2 });
const approve = (s: Scene) => s.engine('submit_review', { verdict: 'approve', notes: '', ...looked(s) });
const finding = (file: string, title = 'Not like this') => ({ severity: 'blocking', file, line: 1, title, why: 'It breaks what others lean on.', fix: 'Do it the other way.' });
/** Who ran on the task, in order, and how each run ended. */
const story = (setup: Setup, taskId: string): string[] => store.runsOf(setup.w.db, taskId).map((run) => `${store.getEmployee(setup.w.db, run.employeeId)!.name} ${run.mode}${run.reason ? ` ${run.reason}` : ''}`);

describe('a change to another team\'s folders', () => {
  it('goes to that team\'s lead to approve, then to the work\'s own reviewer, and lands: nobody else is asked', async () => {
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review') return void (await approve(s));
      // The lead does the task itself: its own folder, and one line in the router, which is Core's.
      s.write('backend/government/API.md', 'api, with politicians\n');
      s.write('backend/router.md', 'routes\n/politicians\n');
      await s.engine('report_done', { summary: 'A route and its handler.' });
    });
    const made = page(setup);
    await drain(setup);
    expect(store.allDecisions(setup.w.db).map((card) => [card.kind, card.text])).toEqual([]);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Rui review approved', 'Ada review approved']);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
    expect(fileAt(setup.repoPath, 'team', 'backend/router.md')).toBe('routes\n/politicians');
    // Core's lead is asked about its own folders only, and is shown that part of the work.
    const asked = setup.prompts.get('Rui')![0]!;
    expect(asked).toMatch(/It changes files in the folders of your team, Core \(backend\): backend\/router\.md\./);
    expect(asked).toMatch(/Your review is of those changes only/);
    expect(asked).toMatch(/Check those changes as the one who keeps these folders/);
    expect(asked).not.toMatch(/Check the work against the brief and the done-condition/);
    expect(asked).toContain('+/politicians');
    expect(asked).not.toContain('with politicians');
    // The work's own reviewer sees all of it, as before.
    expect(setup.prompts.get('Ada')![0]).toContain('with politicians');
    expect(setup.prompts.get('Ada')![0]).not.toMatch(/Your review is of those changes only/);
  });

  it('goes back to its author when that lead sends it back, and is shown to that lead again once fixed', async () => {
    let reports = 0;
    let coreReviews = 0;
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review' && s.who === 'Rui') return void (await (++coreReviews === 1 ? s.engine('submit_review', { verdict: 'send_back', notes: 'Not in the router.', findings: [finding('backend/router.md')] }) : approve(s)));
      if (s.mode === 'review') return void (await approve(s));
      s.write('backend/government/API.md', 'api, with politicians\n');
      s.write('backend/router.md', ++reports === 1 ? 'routes, rewritten\n' : 'routes\n/politicians\n');
      await s.engine('report_done', { summary: 'A route and its handler.' });
    });
    const made = page(setup);
    await drain(setup);
    expect(store.allDecisions(setup.w.db).map((card) => [card.kind, card.text])).toEqual([]);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Rui review sent_back', 'Gia work', 'Rui review approved', 'Ada review approved']);
    expect(setup.prompts.get('Gia')!.at(-1)).toMatch(/reviewed by Rui and sent back/);
    expect(fileAt(setup.repoPath, 'team', 'backend/router.md')).toBe('routes\n/politicians');
  });

  it('is not shown to that lead again when the work comes back with those files as they were approved', async () => {
    let reports = 0;
    let ownReviews = 0;
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review' && s.who === 'Ada') return void (await (++ownReviews === 1 ? s.engine('submit_review', { verdict: 'send_back', notes: 'Say more.', findings: [finding('backend/government/API.md')] }) : approve(s)));
      if (s.mode === 'review') return void (await approve(s));
      s.write('backend/router.md', 'routes\n/politicians\n');
      s.write('backend/government/API.md', ++reports === 1 ? 'api, with politicians\n' : 'api, with politicians and their parties\n');
      await s.engine('report_done', { summary: 'A route and its handler.' });
    });
    const made = page(setup);
    await drain(setup);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Rui review approved', 'Ada review sent_back', 'Gia work', 'Ada review approved']);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
  });

  it('is shown to that lead again when one of those files changed after the approval', async () => {
    let reports = 0;
    let ownReviews = 0;
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review' && s.who === 'Ada') return void (await (++ownReviews === 1 ? s.engine('submit_review', { verdict: 'send_back', notes: 'Another path.', findings: [finding('backend/router.md')] }) : approve(s)));
      if (s.mode === 'review') return void (await approve(s));
      s.write('backend/government/API.md', 'api, with politicians\n');
      s.write('backend/router.md', ++reports === 1 ? 'routes\n/politicians\n' : 'routes\n/people\n');
      await s.engine('report_done', { summary: 'A route and its handler.' });
    });
    const made = page(setup);
    await drain(setup);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Rui review approved', 'Ada review sent_back', 'Gia work', 'Rui review approved', 'Ada review approved']);
    expect(fileAt(setup.repoPath, 'team', 'backend/router.md')).toBe('routes\n/people');
  });

  it('still asks by card about a file that is in no team\'s folders, and about that file only', async () => {
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review') return void (await approve(s));
      s.write('backend/router.md', 'routes\n/politicians\n');
      s.write('README.md', 'hello, politicians\n');
      await s.engine('report_done', { summary: 'A route, and a word in the README.' });
    });
    const made = page(setup);
    await drain(setup);
    const cards = store.openDecisions(setup.w.db);
    expect(cards.map((card) => card.kind)).toEqual(['ownership']);
    expect(cards[0]!.text).toMatch(/Gia changed files outside what "A politician page" owns .*: README\.md\.?$/m);
    expect(cards[0]!.text).not.toMatch(/: .*router/);
    expect(cards[0]!.subject).toEqual({ files: ['README.md'] });
    expect(story(setup, made.id)).toEqual(['Gia brief']);
  });

  it('asks by card as before when the team whose folders they are has no lead to review it', async () => {
    const setup = twoTeams(
      async (s) => {
        if (s.mode === 'review') return void (await approve(s));
        s.write('backend/router.md', 'routes\n/politicians\n');
        await s.engine('report_done', { summary: 'A route.' });
      },
      { coreLead: null },
    );
    page(setup);
    await drain(setup);
    const cards = store.openDecisions(setup.w.db);
    expect(cards.map((card) => card.kind)).toEqual(['ownership']);
    expect(cards[0]!.subject).toEqual({ files: ['backend/router.md'] });
  });

  it('may be written while the work is under way: the run is not stopped for a card, as it is for a file in nobody\'s folders', async () => {
    const allowed: boolean[] = [];
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review') return void (await approve(s));
      allowed.push(await s.tool('Write', { file_path: `${s.cwd}/backend/government/API.md`, content: 'api\n' }));
      allowed.push(await s.tool('Edit', { file_path: `${s.cwd}/backend/router.md`, old_string: 'routes', new_string: 'routes\n/politicians' }));
      allowed.push(await s.tool('Write', { file_path: `${s.cwd}/README.md`, content: 'hello\n' }));
    });
    const made = page(setup);
    await drain(setup);
    expect(allowed).toEqual([true, true, false]);
    const cards = store.openDecisions(setup.w.db);
    expect(cards.map((card) => card.kind)).toEqual(['tool']);
    expect(cards[0]!.text).toMatch(/Gia wants to change README\.md, which is outside what this task owns/);
    expect(store.getTask(setup.w.db, made.id)?.state).toBe('blocked');
  });

  it('is reviewed on the part that made it, and what that lead approved there stands when the parts are put together', async () => {
    const parts = {
      subtasks: [
        { title: 'Handler', assigneeId: 'goveng', ownership: ['backend/government'] },
        { title: 'View', assigneeId: 'goveng', ownership: ['ios/Government'] },
      ].map((part) => ({ brief: 'Do it.', doneCondition: 'Done.', gates: [], priority: 2, capUsd: 0.5, retryAllowed: true, ...part })),
    };
    const setup = twoTeams(async (s) => {
      if (s.mode === 'brief') return void (await s.engine('propose_subtasks', parts));
      if (s.mode === 'review') return void (await approve(s));
      if (s.mode === 'integrate') return void (await s.engine('report_done', { summary: 'Both parts are in.' }));
      if (s.input.prompt.includes('# Task: Handler')) {
        s.write('backend/government/API.md', 'api, with politicians\n');
        s.write('backend/router.md', 'routes\n/politicians\n');
      } else s.write('ios/Government/VIEW.md', 'view, of a politician\n');
      await s.engine('report_done', { summary: 'Done.' });
    });
    const made = page(setup);
    await drain(setup, 80);
    expect(store.allDecisions(setup.w.db).map((card) => [card.kind, card.text])).toEqual([]);
    const [handler, view] = store.listTasks(setup.w.db, { parentId: made.id }).sort((a, b) => a.title.localeCompare(b.title));
    // Core's lead looks at the router once, on the part that changed it, before that part's own lead does.
    expect(story(setup, handler!.id)).toEqual(['Ada work', 'Rui review approved', 'Gia review approved']);
    expect(story(setup, view!.id)).toEqual(['Ada work', 'Gia review approved']);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Gia integrate', 'Ada review approved']);
    expect(store.getTask(setup.w.db, handler!.id)!.ownerApprovals).toMatchObject([{ teamId: 'core', by: 'corepm', files: { 'backend/router.md': expect.stringMatching(/^[0-9a-f]{40}$/) } }]);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
    expect(fileAt(setup.repoPath, 'team', 'backend/router.md')).toBe('routes\n/politicians');
  });

  it('is shown to that lead again when the one who put the parts together changed the file after the approval', async () => {
    const parts = {
      subtasks: [
        { title: 'Handler', assigneeId: 'goveng', ownership: ['backend/government'] },
        { title: 'View', assigneeId: 'goveng', ownership: ['ios/Government'] },
      ].map((part) => ({ brief: 'Do it.', doneCondition: 'Done.', gates: [], priority: 2, capUsd: 0.5, retryAllowed: true, ...part })),
    };
    const setup = twoTeams(async (s) => {
      if (s.mode === 'brief') return void (await s.engine('propose_subtasks', parts));
      if (s.mode === 'review') return void (await approve(s));
      if (s.mode === 'integrate') {
        s.write('backend/router.md', 'routes\n/politicians\n/parties\n');
        return void (await s.engine('report_done', { summary: 'Both parts are in, and one more route.' }));
      }
      if (s.input.prompt.includes('# Task: Handler')) {
        s.write('backend/government/API.md', 'api, with politicians\n');
        s.write('backend/router.md', 'routes\n/politicians\n');
      } else s.write('ios/Government/VIEW.md', 'view, of a politician\n');
      await s.engine('report_done', { summary: 'Done.' });
    });
    const made = page(setup);
    await drain(setup, 80);
    expect(store.allDecisions(setup.w.db).map((card) => [card.kind, card.text])).toEqual([]);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Gia integrate', 'Rui review approved', 'Ada review approved']);
    expect(fileAt(setup.repoPath, 'team', 'backend/router.md')).toBe('routes\n/politicians\n/parties');
  });

  it('tells whoever works on the task which folders are another team\'s, and that their lead reviews a change there', async () => {
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review') return void (await approve(s));
      s.write('backend/government/API.md', 'api, with politicians\n');
      await s.engine('report_done', { summary: 'A handler.' });
    });
    page(setup);
    await drain(setup);
    expect(setup.prompts.get('Gia')![0]).toMatch(/Files this task owns: backend\/government, ios\/Government/);
    expect(setup.prompts.get('Gia')![0]).toMatch(/Folders that are another team's: backend \(Core, led by Rui\)\. Where the task cannot be done without a change there, make it, and keep it small: that team's lead reviews it before the work lands\./);
  });
});

describe("the review of another team's lead is of that team's folders, and of no more", () => {
  const routed = async (s: Scene) => {
    s.write('backend/government/API.md', 'api, with politicians\n');
    s.write('backend/router.md', 'routes\n/politicians\n');
    await s.engine('report_done', { summary: 'A route and its handler.' });
  };

  it('does not land the work on that approval when the team got another lead meanwhile: its own reviewer is still asked', async () => {
    let setup: Setup;
    setup = twoTeams(async (s) => {
      if (s.mode === 'review' && s.who === 'Rui') {
        const core = store.getTeam(setup.w.db, 'core')!;
        apply(setup.w.db, (tx) => tx.emit({ kind: 'team_changed', team: { ...core, leadId: 'coreeng' } }), setup.w.clock.now());
        return void (await approve(s));
      }
      if (s.mode === 'review') return void (await approve(s));
      await routed(s);
    });
    const made = page(setup);
    await drain(setup);
    // What Rui approved as the lead it was asked as stands for the team: the new lead is not asked about the same lines.
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Rui review approved', 'Ada review approved']);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team', ownerApprovals: [{ teamId: 'core', by: 'corepm' }] });
  });

  it('does not land the work on that approval when the team stopped naming the folder meanwhile', async () => {
    let setup: Setup;
    setup = twoTeams(async (s) => {
      if (s.mode === 'review' && s.who === 'Rui') {
        const core = store.getTeam(setup.w.db, 'core')!;
        apply(setup.w.db, (tx) => tx.emit({ kind: 'team_changed', team: { ...core, repos: core.repos.map((entry) => ({ ...entry, owns: ['backend/core'] })) } }), setup.w.clock.now());
        return void (await approve(s));
      }
      if (s.mode === 'review') return void (await approve(s));
      await routed(s);
    });
    const made = page(setup);
    await drain(setup);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Rui review approved', 'Ada review approved']);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
  });

  it('is what "Accept as it is" settles on the card of a lead that could not decide: the work\'s own reviewer is asked next', async () => {
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review' && s.who === 'Rui') return void (await s.engine('submit_review', { verdict: 'escalate', notes: 'Whether the router may change is not mine to say.' }));
      if (s.mode === 'review') return void (await approve(s));
      await routed(s);
    });
    const made = page(setup);
    await drain(setup);
    const cards = store.openDecisions(setup.w.db);
    expect(cards.map((card) => card.kind)).toEqual(['review']);
    setup.w.sup.answer(cards[0]!.id, { optionId: 'accept' });
    await drain(setup);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Rui review escalated', 'Ada review approved']);
    const done = store.getTask(setup.w.db, made.id)!;
    expect(done).toMatchObject({ state: 'done', mergedInto: 'team' });
    // Accepted by the user, not approved by that lead: nobody is named as having approved it.
    expect(done.ownerApprovals).toMatchObject([{ teamId: 'core', files: { 'backend/router.md': expect.any(String) } }]);
    expect(done.ownerApprovals![0]!.by).toBeUndefined();
  });

  it('is what "Accept as it is" settles when that lead sent the work back once too often', async () => {
    const setup = twoTeams(
      async (s) => {
        if (s.mode === 'review' && s.who === 'Rui') return void (await s.engine('submit_review', { verdict: 'send_back', notes: 'Not in the router.', findings: [finding('backend/router.md')] }));
        if (s.mode === 'review') return void (await approve(s));
        await routed(s);
      },
      { maxReviewRounds: 1 },
    );
    const made = page(setup);
    await drain(setup);
    const cards = store.openDecisions(setup.w.db);
    expect(cards.map((card) => card.kind)).toEqual(['review']);
    expect(store.getTask(setup.w.db, made.id)?.mergedInto ?? null).toBeNull();
    setup.w.sup.answer(cards[0]!.id, { optionId: 'accept' });
    await drain(setup);
    expect(story(setup, made.id).slice(-2)).toEqual(['Rui review sent_back', 'Ada review approved']);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
  });

  it('is what "Accept as it is" settles when that lead approved on a gate that then failed, once too often', async () => {
    let rui = 0;
    const setup = twoTeams(
      async (s) => {
        if (s.mode === 'review' && s.who === 'Rui')
          return void (await (++rui === 1
            ? s.engine('submit_review', { verdict: 'send_back', notes: 'Not in the router.', findings: [finding('backend/router.md')] })
            : s.engine('submit_review', { verdict: 'approve', notes: '', checks: [{ gate: 'routes' }] })));
        if (s.mode === 'review') return void (await approve(s));
        await routed(s);
      },
      // Nobody ran this gate before that lead named it: the engine runs it for the approval, and it fails.
      { maxReviewRounds: 1, gates: [{ name: 'routes', command: 'false', timeoutMinutes: 1, lock: null }] },
    );
    const made = page(setup);
    await drain(setup);
    const cards = store.openDecisions(setup.w.db);
    expect(cards.map((card) => card.kind)).toEqual(['review']);
    expect(cards[0]!.text).toMatch(/failed its gate "routes"/);
    setup.w.sup.answer(cards[0]!.id, { optionId: 'accept' });
    await drain(setup);
    expect(story(setup, made.id).at(-1)).toBe('Ada review approved');
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
  });

  it('lands the work as before when "Accept as it is" is pressed on the card of its own reviewer', async () => {
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review' && s.who === 'Ada') return void (await s.engine('submit_review', { verdict: 'escalate', notes: 'Whether parties belong here is not mine to say.' }));
      if (s.mode === 'review') return void (await approve(s));
      await routed(s);
    });
    const made = page(setup);
    await drain(setup);
    const cards = store.openDecisions(setup.w.db);
    expect(cards.map((card) => card.kind)).toEqual(['review']);
    setup.w.sup.answer(cards[0]!.id, { optionId: 'accept' });
    await drain(setup);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Rui review approved', 'Ada review escalated']);
    expect(store.getTask(setup.w.db, made.id)).toMatchObject({ state: 'done', mergedInto: 'team' });
  });

  it("shows the work's own reviewer what it found last time, though another team's lead sent the work back in between", async () => {
    let reports = 0;
    let ada = 0;
    let rui = 0;
    const setup = twoTeams(async (s) => {
      if (s.mode === 'review' && s.who === 'Ada') return void (await (++ada === 1 ? s.engine('submit_review', { verdict: 'send_back', notes: 'Say more.', findings: [finding('backend/government/API.md', 'Parties are missing')] }) : approve(s)));
      if (s.mode === 'review' && s.who === 'Rui') return void (await (++rui === 1 ? s.engine('submit_review', { verdict: 'send_back', notes: 'Not like this.', findings: [finding('backend/router.md', 'Router rewritten')] }) : approve(s)));
      reports++;
      s.write('backend/government/API.md', reports === 1 ? 'api, with politicians\n' : 'api, with politicians and parties\n');
      if (reports === 2) s.write('backend/router.md', 'routes, rewritten\n');
      if (reports === 3) s.write('backend/router.md', 'routes\n/politicians\n');
      await s.engine('report_done', { summary: 'A route and its handler.' });
    });
    const made = page(setup);
    await drain(setup, 80);
    expect(story(setup, made.id)).toEqual(['Gia brief', 'Ada review sent_back', 'Gia work', 'Rui review sent_back', 'Gia work', 'Rui review approved', 'Ada review approved']);
    const [, again] = setup.prompts.get('Ada')!;
    expect(again).toMatch(/This work was sent back before\. What Ada found then:[\s\S]*Parties are missing/);
    // What Rui found in Core's folders was Rui's to check again, and Rui did.
    expect(again).not.toMatch(/Router rewritten/);
    const asked = setup.prompts.get('Rui')!;
    expect(asked).toHaveLength(2);
    expect(asked[1]).toMatch(/What Rui found then:[\s\S]*Router rewritten/);
    expect(asked[1]).not.toMatch(/Parties are missing/);
  });
});
