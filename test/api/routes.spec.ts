import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { apply, readStory } from '../../src/db/apply.ts';
import { paths } from '../../src/db/dataDir.ts';
import { openDb } from '../../src/db/open.ts';
import * as store from '../../src/db/store.ts';
import { loadToken } from '../../src/api/security.ts';
import { buildServer } from '../../src/api/server.ts';
import { recordDecision } from '../../src/supervisor/record.ts';
import { Supervisor } from '../../src/supervisor/supervisor.ts';
import { exit, scripted } from '../fixtures/scriptedLink.ts';
import { employee, gitIn, gitRepo, plus, run, T0, task, team, tempDir, world, type World } from '../helpers.ts';

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

type Api = { w: World; call: (method: string, url: string, body?: unknown) => Promise<{ status: number; json: any }> };

async function api(w: World): Promise<Api> {
  stop = () => w.sup.stop();
  const app = await buildServer({ db: w.db, dataDir: w.dir, supervisor: w.sup, port: 4317 });
  const headers = { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', authorization: `Bearer ${loadToken(path.join(w.dir, 'token'))}` };
  const call: Api['call'] = async (method, url, body) => {
    const response = await app.inject({ method: method as 'GET', url, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
    return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : null };
  };
  return { w, call };
}
const fresh = (spawn = scripted().spawn, over: Parameters<typeof world>[1] = {}) => api(world(spawn, over));

describe('setup', () => {
  it('creates the company and its chief of staff, once', async () => {
    const dir = tempDir();
    const db = openDb(paths(dir).db);
    const sup = new Supervisor({ db, dataDir: dir, spawn: scripted().spawn });
    const { call } = await api({ dir, db, sup, clock: { now: () => T0, advance: () => {} } });
    expect((await call('GET', '/api/snapshot')).json).toMatchObject({ company: null, tasks: [] });
    const made = await call('POST', '/api/setup', { name: 'Receipts Inc.', rules: 'Nothing invented.', chiefName: 'Neo' });
    expect(made.status).toBe(200);
    const snapshot = (await call('GET', '/api/snapshot')).json;
    expect(snapshot.company).toMatchObject({ name: 'Receipts Inc.', auth: 'subscription', concurrency: 3, models: { lead: 'claude-opus-5-5', member: 'claude-sonnet-5-5', routine: 'claude-haiku-5-5' } });
    expect(snapshot.employees).toMatchObject([{ name: 'Neo', model: 'claude-opus-5-5' }]);
    expect(snapshot.company.chiefOfStaffId).toBe(snapshot.employees[0].id);
    expect(snapshot.teams).toMatchObject([{ leadId: snapshot.employees[0].id }]);
    expect((await call('POST', '/api/setup', { name: 'Again', rules: '' })).status).toBe(409);
  });
});

describe('tasks and the snapshot', () => {
  it('creates a task and shows it queued in the snapshot, with the last event id to stream from', async () => {
    const { call, w } = await fresh();
    const made = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'Write the note', brief: 'Write it.', priority: 1, capUsd: 3 });
    expect(made.status).toBe(200);
    expect(made.json.task).toMatchObject({ title: 'Write the note', state: 'queued', priority: 1, capUsd: 3, createdBy: 'user' });
    const snapshot = (await call('GET', '/api/snapshot')).json;
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.requests).toMatchObject([{ taskId: made.json.task.id, mode: 'work' }]);
    expect(snapshot.lastEventId).toBe(store.getTask(w.db, made.json.task.id) ? snapshot.lastEventId : -1);
    expect(snapshot.lastEventId).toBeGreaterThan(0);
    expect(snapshot.version).toBe(1);
    expect(snapshot.spend).toEqual({ company: 0, byTeam: {}, byEmployee: {} });
  });

  it('refuses an unassigned task on a self-managed team, and a body that does not fit, with a reason', async () => {
    const { call } = await fresh();
    const unassigned = await call('POST', '/api/tasks', { teamId: 'team1', title: 'T', brief: 'B' });
    expect(unassigned).toMatchObject({ status: 400, json: { error: expect.stringContaining('assignee') } });
    expect((await call('POST', '/api/tasks', { teamId: 'team1', title: '' })).status).toBe(400);
    expect((await call('GET', '/api/tasks/nope')).status).toBe(404);
  });

  it("returns a task with its children, runs and events, and keeps it in the snapshot after its day is over", async () => {
    const fake = scripted((worker) => worker.say(exit('done')));
    const { call, w } = await fresh(fake.spawn);
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'Write the note', brief: 'Write it.' });
    await w.sup.tick();
    await w.sup.settle();
    const detail = (await call('GET', `/api/tasks/${json.task.id}`)).json;
    expect(detail.task.state).toBe('done');
    expect(detail.runs).toMatchObject([{ outcome: 'done', mode: 'work' }]);
    expect(detail.events.map((e: any) => e.event.kind)).toEqual(expect.arrayContaining(['task_changed', 'run_started', 'run_ended']));
    expect(detail.children).toEqual([]);
    expect((await call('GET', '/api/snapshot')).json.tasks).toHaveLength(1);
    // Two days on it is one of the last things that finished, so the board can still open it.
    w.clock.advance(2 * 86400);
    const later = (await call('GET', '/api/snapshot')).json;
    expect(later.tasks).toMatchObject([{ id: json.task.id, state: 'done' }]);
    expect(later.runs).toMatchObject([{ taskId: json.task.id }]);
  });

  it("gives a task's story apart from what its sessions typed, so a long run does not push its start out of view", async () => {
    const fake = scripted((worker) => worker.say(exit('done')));
    const { call, w } = await fresh(fake.spawn);
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'Write the note', brief: 'Write it.' });
    await w.sup.tick();
    await w.sup.settle();
    const runId = store.runsOf(w.db, json.task.id)[0]!.id;
    apply(w.db, (tx) => {
      for (let n = 0; n < 250; n++) tx.emit({ kind: 'run_event', runId, taskId: json.task.id, employeeId: 'emp1', teamId: 'team1', event: { kind: 'assistant_text', text: `Line ${n}` } });
    });
    const detail = (await call('GET', `/api/tasks/${json.task.id}`)).json;
    // The feed is the last of everything, and here that is all typing.
    expect(detail.events).toHaveLength(200);
    expect(detail.events.every((e: any) => e.event.kind === 'run_event')).toBe(true);
    // The story is what the engine recorded about the task, oldest first, from the day it was asked for.
    expect(detail.story.some((e: any) => e.event.kind === 'run_event')).toBe(false);
    expect(detail.story[0].event).toMatchObject({ kind: 'task_changed', cause: 'created' });
    expect(detail.story.map((e: any) => e.event.kind)).toEqual(expect.arrayContaining(['run_started', 'run_ended']));
    expect(detail.story.map((e: any) => e.id)).toEqual([...detail.story.map((e: any) => e.id)].sort((a: number, b: number) => a - b));
  });

  it("keeps a task's beginning in its story however long it gets, and counts nothing against it that the story does not tell", async () => {
    const { call, w } = await fresh();
    const created = task({ id: 'long', title: 'A long task', state: 'running', assigneeId: 'emp1' });
    const worked = run({ id: 'r1', taskId: 'long', employeeId: 'emp1' });
    apply(w.db, (tx) => {
      tx.emit({ kind: 'task_changed', task: created, cause: 'created' });
      tx.emit({ kind: 'run_started', run: worked, requestId: null, teamId: 'team1' });
      // A day of work: a status line when the focus changes, and a file claimed the first time each is written.
      for (let n = 0; n < 120; n++) tx.emit({ kind: 'run_activity', runId: 'r1', taskId: 'long', employeeId: 'emp1', text: `Building part ${n}` });
      for (let n = 0; n < 180; n++) tx.emit({ kind: 'task_changed', task: { ...created, claims: Array.from({ length: n + 1 }, (_, i) => `src/file${i}.ts`) }, cause: 'edited' });
    });
    const story = (await call('GET', '/api/tasks/long')).json.story;
    expect(story.map((row: any) => [row.event.kind, row.event.cause])).toEqual([['task_changed', 'created'], ['run_started', undefined]]);
    // More to tell than the story holds: its beginning, then the last of it.
    apply(w.db, (tx) => {
      for (let n = 0; n < 10; n++) tx.emit({ kind: 'run_started', run: { ...worked, id: `again${n}` }, requestId: null, teamId: 'team1' });
    });
    const short = readStory(w.db, 'long', 4);
    expect(short).toHaveLength(5);
    expect(short[0]!.event).toMatchObject({ kind: 'task_changed', cause: 'created' });
    expect(short.slice(1).map((row) => (row.event.kind === 'run_started' ? row.event.run.id : ''))).toEqual(['again6', 'again7', 'again8', 'again9']);
  });

  it("gives a person's page their whole week: every run of the last seven days, and a line for each task, also those the board no longer holds", async () => {
    const { call, w } = await fresh();
    const daysAgo = (days: number, minute = 0) => new Date(T0.getTime() - days * 24 * 3600_000 + minute * 60_000).toISOString();
    apply(w.db, (tx) => {
      // Long ago, one thing. This week, forty reviews for Ada, and eight tasks finished by Grace two days ago.
      tx.emit({ kind: 'task_changed', task: task({ id: 'old', title: 'Old work', state: 'done', mergedInto: 'main', assigneeId: 'emp2', updatedAt: daysAgo(20) }), cause: 'state' });
      tx.emit({ kind: 'run_ended', run: run({ id: 'old', taskId: 'old', employeeId: 'emp2', outcome: 'done', startedAt: daysAgo(20), endedAt: daysAgo(20) }), teamId: 'team1' });
      for (let i = 0; i < 40; i++) {
        tx.emit({ kind: 'task_changed', task: task({ id: `rev${i}`, title: `Reviewed ${i}`, state: 'review', assigneeId: 'emp2' }), cause: 'state' });
        tx.emit({ kind: 'run_ended', run: run({ id: `rev${i}`, taskId: `rev${i}`, employeeId: 'emp1', mode: 'review', outcome: 'done', reason: 'sent_back', startedAt: daysAgo(1, i), endedAt: daysAgo(1, i) }), teamId: 'team1' });
      }
      for (let i = 0; i < 8; i++) {
        tx.emit({ kind: 'task_changed', task: task({ id: `t${i}`, title: `Ticket ${i}`, state: 'done', assigneeId: 'emp2', createdAt: daysAgo(2, i), updatedAt: daysAgo(2, i) }), cause: 'state' });
        tx.emit({ kind: 'run_ended', run: run({ id: `t${i}`, taskId: `t${i}`, employeeId: 'emp2', outcome: 'done', startedAt: daysAgo(2, i), endedAt: daysAgo(2, i) }), teamId: 'team1' });
      }
    });
    // More than thirty runs in the week: all of them.
    const ada = (await call('GET', '/api/employees/emp1')).json;
    expect(ada.runs).toHaveLength(40);
    expect(ada.tasks).toHaveLength(40);
    // Fewer than thirty: the week's, and what came before, up to thirty. Each task is named, though the board holds five of the finished ones.
    const grace = (await call('GET', '/api/employees/emp2')).json;
    expect(grace.runs.map((one: any) => one.id)).toEqual(['old', 't0', 't1', 't2', 't3', 't4', 't5', 't6', 't7']);
    expect(grace.tasks).toContainEqual({ id: 'old', title: 'Old work', kind: 'work', state: 'done', mergedInto: 'main' });
    expect(grace.tasks.map((one: any) => one.title).sort()).toEqual(['Old work', ...Array.from({ length: 8 }, (_, i) => `Ticket ${i}`)]);
    const held = (await call('GET', '/api/snapshot')).json.tasks.filter((one: any) => one.state === 'done');
    expect(held).toHaveLength(5);
  });

  it('cancel fails the task and stops its run', async () => {
    const fake = scripted();
    const { call, w } = await fresh(fake.spawn);
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B' });
    await w.sup.tick();
    expect((await call('PATCH', `/api/tasks/${json.task.id}`, { cancel: true })).status).toBe(200);
    await w.sup.settle();
    expect(store.getTask(w.db, json.task.id)?.state).toBe('failed');
    expect(fake.workers[0]!.killed).toBe(true);
    expect(store.liveRuns(w.db)).toHaveLength(0);
    expect(store.openDecisions(w.db)).toHaveLength(0);
  });

  it('changes the priority of a task, and reassigns one that has not started', async () => {
    const { call, w } = await fresh();
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B' });
    await call('PATCH', `/api/tasks/${json.task.id}`, { priority: 1, assigneeId: 'emp2' });
    expect(store.getTask(w.db, json.task.id)).toMatchObject({ priority: 1, assigneeId: 'emp2' });
    expect(store.openRequests(w.db)).toMatchObject([{ employeeId: 'emp2' }]);
  });

  it('sends the page what is open, what finished today, and the last five things that finished before today with their runs', async () => {
    const { call, w } = await fresh();
    const at = (daysAgo: number, minute: number) => new Date(T0.getTime() - daysAgo * 24 * 3600_000 + minute * 60_000).toISOString();
    apply(w.db, (tx) => {
      for (let i = 0; i < 7; i++) tx.emit({ kind: 'task_changed', task: task({ id: `old${i}`, state: 'done', updatedAt: at(2, i) }), cause: 'state' });
      tx.emit({ kind: 'task_changed', task: task({ id: 'today', state: 'done', updatedAt: T0.toISOString() }), cause: 'state' });
      tx.emit({ kind: 'task_changed', task: task({ id: 'open', state: 'running', updatedAt: at(3, 0) }), cause: 'state' });
      tx.emit({ kind: 'task_changed', task: task({ id: 'old-chat', kind: 'chat', state: 'done', updatedAt: at(1, 0) }), cause: 'state' });
      tx.emit({ kind: 'run_ended', run: run({ id: 'r-old', taskId: 'old6', outcome: 'done' }), teamId: 'team1' });
      tx.emit({ kind: 'run_ended', run: run({ id: 'r-gone', taskId: 'old0', outcome: 'done' }), teamId: 'team1' });
    });
    const snapshot = (await call('GET', '/api/snapshot')).json;
    expect(snapshot.tasks.map((t: { id: string }) => t.id).sort()).toEqual(['old2', 'old3', 'old4', 'old5', 'old6', 'open', 'today']);
    expect(snapshot.runs.map((r: { id: string }) => r.id)).toEqual(['r-old']);
  });

  it('sends every part of a task that is shown, however long ago the part finished', async () => {
    const { call, w } = await fresh();
    const lastWeek = plus(T0, -7 * 86_400).toISOString();
    apply(w.db, (tx) => {
      tx.emit({ kind: 'task_changed', task: task({ id: 'whole', title: 'The whole', state: 'running' }), cause: 'created' });
      for (let i = 0; i < 8; i++) tx.emit({ kind: 'task_changed', task: task({ id: `part${i}`, parentId: 'whole', title: `Part ${i}`, state: 'done', updatedAt: lastWeek }), cause: 'created' });
    });
    const snapshot = (await call('GET', '/api/snapshot')).json;
    expect(snapshot.tasks.filter((entry: { parentId: string | null }) => entry.parentId === 'whole')).toHaveLength(8);
  });

  it('lists what a task without a repository wrote, with the text of small files, and follows no link out of the folder', async () => {
    const { call, w } = await fresh();
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B' });
    const folder = path.join(w.dir, 'folders', json.task.id);
    fs.mkdirSync(path.join(folder, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(folder, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'market-brief.md'), '# Brief\n');
    fs.writeFileSync(path.join(folder, 'notes/sources.txt'), 'one\n');
    fs.writeFileSync(path.join(folder, 'node_modules/pkg/index.js'), 'x');
    fs.writeFileSync(path.join(folder, 'chart.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    fs.writeFileSync(path.join(folder, 'huge.log'), 'x'.repeat(300_000));
    fs.symlinkSync('/etc/hosts', path.join(folder, 'hosts-link'));
    const listed = (await call('GET', `/api/tasks/${json.task.id}/files`)).json;
    expect(listed.folder).toBe(folder);
    expect(listed.more).toBe(0);
    expect(listed.files).toEqual([
      { path: 'chart.png', bytes: 4, text: null },
      { path: 'huge.log', bytes: 300_000, text: null },
      { path: 'market-brief.md', bytes: 8, text: '# Brief\n' },
      { path: 'notes/sources.txt', bytes: 4, text: 'one\n' },
    ]);
  });

  it('lists no files for a task that has a repository, whose diff is its view, or for one that has written nothing', async () => {
    const repoPath = gitRepo();
    const { call } = await fresh(scripted().spawn, { repos: [{ id: 'repo1', path: repoPath, gates: [] }], teams: [team({ selfManaged: true, repos: [{ repoId: 'repo1', baseBranch: 'team', mergeTarget: null }] })] });
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B' });
    expect((await call('GET', `/api/tasks/${json.task.id}/files`)).json).toEqual({ folder: null, files: [], more: 0 });
    const plain = await fresh();
    const made = await plain.call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B' });
    expect((await plain.call('GET', `/api/tasks/${made.json.task.id}/files`)).json).toMatchObject({ files: [], more: 0 });
  });

  it("returns a task's diff stat and patch", async () => {
    const repoPath = gitRepo();
    const { call, w } = await fresh(scripted().spawn, { repos: [{ id: 'repo1', path: repoPath, gates: [] }], teams: [team({ selfManaged: true, repos: [{ repoId: 'repo1', baseBranch: 'team', mergeTarget: null }] })] });
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B' });
    gitIn(repoPath, 'checkout', '-q', '-b', 'task/t-000000', 'team');
    fs.writeFileSync(path.join(repoPath, 'NOTE.md'), 'a note\n');
    gitIn(repoPath, 'add', '-A');
    gitIn(repoPath, 'commit', '-q', '-m', 'note');
    gitIn(repoPath, 'checkout', '-q', 'main');
    apply(w.db, (tx) => tx.emit({ kind: 'task_changed', task: { ...store.getTask(w.db, json.task.id)!, branch: 'task/t-000000' }, cause: 'edited' }));
    const diff = (await call('GET', `/api/tasks/${json.task.id}/diff`)).json;
    expect(diff.stat).toContain('NOTE.md');
    expect(diff.patch).toContain('+a note');
    expect(diff.lines).toBe(1);
  });

  it('sends a message to the assignee of a task, and stops a run', async () => {
    const fake = scripted();
    const { call, w } = await fresh(fake.spawn);
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B' });
    await w.sup.tick();
    const sent = await call('POST', `/api/tasks/${json.task.id}/message`, { text: 'Stop at the test step.' });
    expect(sent.json.message).toMatchObject({ toId: 'emp1', state: 'waiting', taskId: json.task.id });
    expect(fake.workers[0]!.received.some((m) => m.t === 'message')).toBe(true);
    expect((await call('POST', `/api/runs/${store.liveRuns(w.db)[0]!.id}/stop`)).status).toBe(200);
    expect(store.liveRuns(w.db)).toHaveLength(0);
  });

  it('adds to the brief of a task for the user, named by its id or its title, and answers a refusal with its words', async () => {
    const fake = scripted();
    const { call, w } = await fresh(fake.spawn);
    const { json } = await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'Build the footer', brief: 'Build it.' });
    await w.sup.tick();
    const told = await call('POST', `/api/tasks/${json.task.id}/tell`, { text: 'One floating row.' });
    expect(told).toEqual({ status: 200, json: { text: 'Added to the brief of "Build the footer". Ada is working on it and gets it as the next turn.' } });
    expect(store.getTask(w.db, json.task.id)!.brief).toBe('Build it.\n\nAdded by the user on 2026-11-09:\nOne floating row.');
    expect(fake.workers[0]!.received).toContainEqual({ t: 'message', id: expect.any(String), text: 'Message from the user: About "Build the footer", now part of its brief: One floating row.' });
    expect((await call('POST', `/api/tasks/${encodeURIComponent('build the footer')}/tell`, { text: 'No new colours.' })).status).toBe(200);
    expect(store.getTask(w.db, json.task.id)!.brief).toMatch(/One floating row\.\n\nAdded by the user on 2026-11-09:\nNo new colours\.$/);
    const refused = await call('POST', '/api/tasks/nothing-like-it/tell', { text: 'Anything.' });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toBe('There is no open task "nothing-like-it". Name one that is still open by its exact title, or any task by its id.');
    expect((await call('POST', `/api/tasks/${json.task.id}/tell`, {})).status).toBe(400);
  });
});

describe('decisions', () => {
  it('answers a decision by option id, reports ignored the second time, and keeps a log', async () => {
    const fake = scripted((worker) => worker.say({ t: 'tool', askId: 'q', name: 'request_decision', input: { question: 'Blue or green?', options: ['Blue', 'Green'] } }));
    const { call, w } = await fresh(fake.spawn);
    await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B' });
    await w.sup.tick();
    await Promise.resolve();
    const [card] = (await call('GET', '/api/snapshot')).json.decisions;
    expect(card).toMatchObject({ kind: 'question', options: expect.arrayContaining([expect.objectContaining({ id: 'choice1', label: 'Blue' })]) });
    expect((await call('POST', `/api/decisions/${card.id}/answer`, { optionId: 'choice1' })).json).toEqual({ result: 'applied' });
    expect((await call('POST', `/api/decisions/${card.id}/answer`, { optionId: 'stop' })).json).toEqual({ result: 'ignored' });
    expect((await call('POST', `/api/decisions/${card.id}/answer`, { optionId: 'nope' })).json).toEqual({ result: 'ignored' });
    expect((await call('POST', '/api/decisions/missing/answer', { optionId: 'x' })).status).toBe(404);
    expect((await call('GET', '/api/snapshot')).json.decisions).toHaveLength(0);
    expect((await call('GET', '/api/decisions?answered=1')).json.decisions).toMatchObject([{ id: card.id, answer: { optionId: 'choice1' } }]);
  });
});

describe('company, teams and people', () => {
  it('hire-options lists presets, skills, models and what each team may be given', async () => {
    const { call } = await fresh(scripted().spawn, { teams: [team({ selfManaged: true }), team({ id: 'pushers', name: 'Release', mayPush: true })], options: { skillDirs: { userSkills: '/nowhere', pluginCache: '/nowhere', companySkills: '/nowhere' } } });
    const options = (await call('GET', '/api/hire-options')).json;
    expect(options.efforts.map((effort: { id: string }) => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(options.models.map((model: { id: string }) => model.id)).toEqual(expect.arrayContaining(['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']));
    expect(options.presets.map((p: any) => p.id)).toEqual(['chief_of_staff', 'engineering_lead', 'engineer', 'reviewer', 'marketing_writer', 'analyst']);
    expect(options.presets[2]).toMatchObject({ label: 'Engineer', model: 'claude-sonnet-5-5', lead: false });
    expect(options.skills.some((s: any) => s.id === 'dataviz')).toBe(true);
    expect(options.models).toEqual(expect.arrayContaining([{ id: 'claude-opus-5-5', label: 'Opus 5.5', tier: 'lead' }, { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', tier: 'member' }, { id: 'claude-haiku-5-5', label: 'Haiku 5.5', tier: 'routine' }]));
    expect(options.capabilities.map((c: any) => c.label)).toEqual(['read files', 'run commands', 'write code', 'web search', 'git push', 'send messages']);
    // "send messages" is off for every team; "git push" only where the team may push.
    expect(options.availableByTeam).toEqual({ team1: ['read_files', 'run_commands', 'write_code', 'web_search'], pushers: ['read_files', 'run_commands', 'write_code', 'web_search', 'git_push'] });
  });

  it('hires from the form and from a preset, edits, shows a person, and fires', async () => {
    const { call, w } = await fresh(scripted().spawn, { teams: [team()], employees: [] });
    const lead = await call('POST', '/api/employees', { preset: 'engineering_lead', name: 'Priya', teamId: 'team1' });
    expect(lead.json.employee).toMatchObject({ name: 'Priya', model: 'claude-opus-5-5' });
    expect(store.getTeam(w.db, 'team1')?.leadId).toBe(lead.json.employee.id);
    const ada = await call('POST', '/api/employees', { name: 'Ada', teamId: 'team1', role: 'Writes code for the app.', model: 'claude-sonnet-5-5', lead: false, skills: [], capabilities: ['read_files', 'write_code'] });
    expect(ada.status).toBe(200);
    expect((await call('POST', '/api/employees', { preset: 'engineering_lead', name: 'Second', teamId: 'team1' })).json.error).toMatch(/already has a lead/);
    expect((await call('PATCH', `/api/employees/${ada.json.employee.id}`, { role: 'Owns the roster client.' })).json.employee.role).toBe('Owns the roster client.');
    const person = (await call('GET', `/api/employees/${ada.json.employee.id}`)).json;
    expect(person).toMatchObject({ employee: { name: 'Ada' }, memoryIndex: '', runs: [], spentToday: 0 });
    expect((await call('POST', `/api/employees/${lead.json.employee.id}/fire`)).status).toBe(200);
    expect(store.getTeam(w.db, 'team1')?.leadId).toBeNull();
  });

  it('removes a team: it leaves the snapshot with its work, takes no new task, and cannot be edited', async () => {
    const { call, w } = await fresh();
    const made = (await call('POST', '/api/teams', { name: 'qa', purpose: 'Tests things.', selfManaged: true, repos: [] })).json.team;
    const hired = (await call('POST', '/api/employees', { name: 'shaheer', teamId: made.id, role: 'Tests.', model: 'claude-opus-5-5', capabilities: ['read_files'] })).json.employee;
    const removed = await call('POST', `/api/teams/${made.id}/remove`);
    expect(removed.status).toBe(200);
    expect(removed.json.team).toMatchObject({ id: made.id, removed: true });
    expect(store.getEmployee(w.db, hired.id)!.fired).toBe(true);
    const snapshot = (await call('GET', '/api/snapshot')).json;
    expect(snapshot.teams.map((team: { id: string }) => team.id)).not.toContain(made.id);
    expect((await call('POST', '/api/tasks', { teamId: made.id, assigneeId: hired.id, title: 'More', brief: 'x' })).json.error).toMatch(/qa was removed/);
    expect((await call('PATCH', `/api/teams/${made.id}`, { dailyCapUsd: 5 })).json.error).toMatch(/qa was removed/);
    expect((await call('POST', '/api/teams/nope/remove')).status).toBe(404);
  });

  it('runs a setup tool by name, and answers a refusal with its words', async () => {
    const { call, w } = await fresh();
    const made = await call('POST', '/api/admin/create_team', { name: 'Design', selfManaged: true });
    expect(made.json.text).toMatch(/Created the team Design/);
    expect(store.allTeams(w.db).map((entry) => entry.name)).toContain('Design');
    const refused = await call('POST', '/api/admin/hire', { team: 'Nowhere', name: 'x', role: 'x', model: 'Opus 5.5', tools: ['read_files'] });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/no team "Nowhere"/);
    expect((await call('POST', '/api/admin/make_coffee', {})).status).toBe(404);
  });

  it('creates and edits a team, registers a repository, and edits the company', async () => {
    const repoPath = gitRepo();
    const { call, w } = await fresh();
    const repo = await call('POST', '/api/repos', { path: repoPath, gates: [{ name: 'tests', command: 'npm test', timeoutMinutes: 10, lock: null }] });
    expect(repo.status).toBe(200);
    expect((await call('POST', '/api/repos', { path: path.join(repoPath, 'nope'), gates: [] })).json.error).toMatch(/missing/);
    // A gate whose folders are a pattern would be taken and then never run: it is refused wherever a gate is given.
    const vague = { name: 'tests', command: 'npm test', timeoutMinutes: 10, lock: null, paths: ['src/**/*.ts'] };
    const refused = await call('POST', '/api/repos', { path: gitRepo(), gates: [vague] });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/names no folder or file/);
    expect((await call('PATCH', `/api/repos/${repo.json.repo.id}`, { gates: [vague] })).json.error).toMatch(/names no folder or file/);
    const made = await call('POST', '/api/teams', { name: 'Engineering iOS', purpose: 'Ships the app.', repos: [{ repoId: repo.json.repo.id, baseBranch: 'team', mergeTarget: null }] });
    expect(made.json.team).toMatchObject({ name: 'Engineering iOS', selfManaged: false, leadId: null, leaseMinutes: 15, maxReviewRounds: 3, mayPush: false, dailyCapUsd: 20 });
    expect((await call('POST', '/api/teams', { name: 'Bad', purpose: '', repos: [{ repoId: repo.json.repo.id, baseBranch: 'no-such-branch', mergeTarget: null }] })).json.error).toMatch(/no-such-branch/);
    expect((await call('PATCH', `/api/teams/${made.json.team.id}`, { dailyCapUsd: 15, repos: [{ repoId: repo.json.repo.id, baseBranch: 'team', mergeTarget: 'team' }] })).json.team).toMatchObject({ dailyCapUsd: 15, repos: [{ mergeTarget: 'team' }] });
    expect((await call('PATCH', '/api/company', { dailyCapUsd: 60, concurrency: 2 })).json.company).toMatchObject({ dailyCapUsd: 60, concurrency: 2 });
    expect((await call('PATCH', '/api/company', { concurrency: 0 })).status).toBe(400);
    expect(store.getCompany(w.db)?.concurrency).toBe(2);
  });

  it('chat goes to the chief of staff, and a message to an idle employee is a chat with that employee', async () => {
    const { call, w } = await fresh(scripted().spawn, { company: { chiefOfStaffId: 'emp1' } });
    const sent = await call('POST', '/api/chat', { text: 'Make the open seamless.' });
    expect(sent.json.message).toMatchObject({ fromId: 'user', toId: 'emp1' });
    expect(store.listTasks(w.db)).toMatchObject([{ kind: 'chat' }]);
    const direct = await call('POST', '/api/employees/emp2/message', { text: 'Draft three taglines.' });
    expect(direct.json.message).toMatchObject({ toId: 'emp2', state: 'delivered' });
    expect(store.listTasks(w.db).map((task) => [task.kind, task.assigneeId])).toEqual([['chat', 'emp1'], ['chat', 'emp2']]);
    expect((await call('GET', '/api/snapshot')).json.messages).toHaveLength(2);
  });

  it("reports spend by team and by person, and a person's own spend today", async () => {
    const { call, w } = await fresh();
    apply(
      w.db,
      (tx) => {
        tx.emit({ kind: 'run_started', run: run(), requestId: null, teamId: 'team1' });
        tx.emit({ kind: 'run_event', runId: 'run1', taskId: 'task1', employeeId: 'emp1', teamId: 'team1', event: { kind: 'usage', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1.25, sessionCostUsd: 1.25 } });
      },
      plus(T0, 1),
    );
    w.clock.advance(60);
    expect((await call('GET', '/api/snapshot')).json.spend).toEqual({ company: 1.25, byTeam: { team1: 1.25 }, byEmployee: { emp1: 1.25 } });
    expect((await call('GET', '/api/employees/emp1')).json.spentToday).toBe(1.25);
  });

  it('reports machine health on request', async () => {
    const probes = { diskFreeGb: async () => 80, login: async () => ({ loggedIn: true, authMethod: 'claude.ai', expiresAt: null }), repoProblem: async () => null, service: async () => true };
    const { call } = await fresh(scripted().spawn, { options: { probes } });
    expect((await call('GET', '/api/health')).json).toMatchObject({ report: { diskFreeGb: 80, login: 'ok', failures: [] } });
  });
});

describe('what a plain mistake cannot break', () => {
  const empty = async () => {
    const dir = tempDir();
    const db = openDb(paths(dir).db);
    const sup = new Supervisor({ db, dataDir: dir, spawn: scripted().spawn });
    return api({ dir, db, sup, clock: { now: () => T0, advance: () => {} } });
  };

  it('makes no company when the repository named at setup cannot be used, and registers it with the company when it can', async () => {
    const { call, w } = await empty();
    const refused = await call('POST', '/api/setup', { name: 'Acme', repo: { path: path.join(tempDir(), 'nope'), gates: [] } });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/missing/);
    expect(store.getCompany(w.db)).toBeUndefined();
    // The same form again, corrected: nothing was left behind to refuse it.
    const repoPath = gitRepo();
    const made = await call('POST', '/api/setup', { name: 'Acme', repo: { path: `${repoPath}/`, gates: [{ name: 'tests', command: 'true', timeoutMinutes: 15, lock: null }] } });
    expect(made.status).toBe(200);
    expect(store.allRepos(w.db)).toMatchObject([{ path: repoPath, gates: [{ name: 'tests' }] }]);
  });

  it('registers a repository by the path it really has, and only once', async () => {
    const home = process.env.HOME;
    const repoPath = gitRepo();
    const { call } = await fresh();
    process.env.HOME = path.dirname(repoPath);
    try {
      expect((await call('POST', '/api/repos', { path: `~/${path.basename(repoPath)}/` })).json.repo).toMatchObject({ path: repoPath });
    } finally {
      process.env.HOME = home;
    }
    expect((await call('POST', '/api/repos', { path: repoPath })).json.error).toMatch(/already/);
  });

  it('keeps what a change did not name: a repository its gates, a team its purpose', async () => {
    const repoPath = gitRepo();
    const { call } = await fresh();
    const repo = (await call('POST', '/api/repos', { path: repoPath, gates: [{ name: 'tests', command: 'true', timeoutMinutes: 10, lock: null }] })).json.repo;
    expect((await call('PATCH', `/api/repos/${repo.id}`, { path: repoPath })).json.repo.gates).toMatchObject([{ name: 'tests' }]);
    const made = (await call('POST', '/api/teams', { name: 'Docs', purpose: 'Writes the handbook.', selfManaged: true })).json.team;
    expect((await call('PATCH', `/api/teams/${made.id}`, { dailyCapUsd: 15 })).json.team).toMatchObject({ purpose: 'Writes the handbook.', dailyCapUsd: 15, selfManaged: true });
  });

  it('does not fire the chief of staff, whom nothing could replace', async () => {
    const { call, w } = await empty();
    await call('POST', '/api/setup', { name: 'Acme', chiefName: 'Neo' });
    const chief = store.getCompany(w.db)!.chiefOfStaffId!;
    const refused = await call('POST', `/api/employees/${chief}/fire`);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/chief of staff/);
    expect(store.getEmployee(w.db, chief)!.fired).toBe(false);
    expect(store.getCompany(w.db)!.chiefOfStaffId).toBe(chief);
  });

  it('refuses a second person or team of the same name, since both are found by name', async () => {
    const { call } = await fresh();
    const second = { teamId: 'team1', role: 'Writes.', model: 'claude-sonnet-5-5', capabilities: ['read_files'] };
    expect((await call('POST', '/api/employees', { ...second, name: ' ada ' })).json.error).toMatch(/already someone called Ada/);
    expect((await call('PATCH', '/api/employees/emp2', { name: 'ADA' })).json.error).toMatch(/already someone called Ada/);
    expect((await call('PATCH', '/api/employees/emp1', { name: 'Ada', role: 'Writes more.' })).status).toBe(200);
    const made = await call('POST', '/api/admin/create_team', { name: 'Design ', selfManaged: true });
    expect(made.json.text).toMatch(/Created the team Design/);
    expect((await call('POST', '/api/admin/update_team', { team: 'Design', purpose: 'Draws.' })).status).toBe(200);
    expect((await call('POST', '/api/teams', { name: 'design', selfManaged: true })).json.error).toMatch(/already a team called Design/);
    expect((await call('POST', '/api/admin/update_team', { team: 'team1', name: 'DESIGN' })).json.error).toMatch(/already a team called Design/);
  });

  it('leaves a finished task finished when its priority is touched', async () => {
    const { call, w } = await fresh();
    const done = task({ id: 'old', state: 'done', updatedAt: plus(T0, -7 * 86_400).toISOString() });
    apply(w.db, (tx) => tx.emit({ kind: 'task_changed', task: done, cause: 'created' }));
    expect((await call('PATCH', '/api/tasks/old', { priority: 1 })).status).toBe(200);
    expect(store.getTask(w.db, 'old')).toMatchObject({ priority: 1, updatedAt: done.updatedAt });
  });

  it('does not take a repository away from a team that has unfinished work in it', async () => {
    const repoPath = gitRepo();
    const { call, w } = await fresh(scripted().spawn, { repos: [{ id: 'repo1', path: repoPath, gates: [] }], teams: [team({ selfManaged: true, repos: [{ repoId: 'repo1', baseBranch: 'team', mergeTarget: null }] })] });
    apply(w.db, (tx) => tx.emit({ kind: 'task_changed', task: task({ id: 'open', state: 'running', repoId: 'repo1' }), cause: 'created' }));
    const refused = await call('PATCH', '/api/teams/team1', { repos: [] });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/unfinished/);
    expect((await call('POST', '/api/admin/update_team', { team: 'team1', mergeTarget: 'team' })).status).toBe(200);
    apply(w.db, (tx) => tx.emit({ kind: 'task_changed', task: { ...store.getTask(w.db, 'open')!, state: 'done' }, cause: 'state' }));
    expect((await call('PATCH', '/api/teams/team1', { repos: [] })).status).toBe(200);
  });

  it('reads the record by words, by who decided and by when, and tells a task what it is built on', async () => {
    const { call, w } = await fresh(scripted().spawn, { company: { chiefOfStaffId: 'emp2' } });
    const add = (statement: string, by: 'user' | 'chief' | 'lead', at: Date) => apply(w.db, (tx) => void recordDecision(tx, w.db, at, { statement, why: 'Because.', by: { kind: by, employeeId: by === 'user' ? null : 'emp2' } }), at);
    add('The API speaks JSON.', 'lead', plus(T0, -10 * 86_400));
    add('Dates are ISO 8601.', 'chief', plus(T0, -3 * 86_400));
    add('Money is in cents.', 'user', plus(T0, -3600));
    const ids = async (query: string) => (await call('GET', `/api/record${query}`)).json.entries.map((entry: { id: string }) => entry.id);
    expect(await ids('')).toEqual(['D-3', 'D-2', 'D-1']);
    expect(await ids('?search=iso%20dates')).toEqual(['D-2']);
    expect(await ids('?by=chief')).toEqual(['D-2']);
    expect(await ids('?since=today')).toEqual(['D-3']);
    expect(await ids('?since=week')).toEqual(['D-3', 'D-2']);
    expect((await call('GET', '/api/record?by=nobody')).status).toBe(400);
    const made = (await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B', decisions: ['D-2'] })).json.task;
    expect(made.builtOn).toEqual({ decisions: ['D-2'], contract: null });
    expect((await call('GET', `/api/tasks/${made.id}`)).json.builtOn).toMatchObject({ entries: [{ id: 'D-2', statement: 'Dates are ISO 8601.' }], contract: null, changesContractTo: null });
    expect((await call('POST', '/api/tasks', { teamId: 'team1', assigneeId: 'emp1', title: 'T', brief: 'B', decisions: ['D-99'] })).json.error).toMatch(/no decision D-99/);
  });
});
