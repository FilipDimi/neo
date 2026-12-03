import { afterEach, describe, expect, it } from 'vitest';
import { apply } from '../../src/db/apply.ts';
import * as store from '../../src/db/store.ts';
import { engineToolsFor } from '../../src/supervisor/jobs.ts';
import type { ToSupervisor } from '../../src/worker/protocol.ts';
import { exit, scripted } from '../fixtures/scriptedLink.ts';
import { employee, team, world, type World } from '../helpers.ts';

let open: World | undefined;
afterEach(async () => {
  await open?.sup.stop();
  open = undefined;
});

const RULE = 'Keep the footer one floating row.';
const ADDED = `Build it.\n\nAdded by Priya, who leads Core iOS, on 2026-11-09:\n${RULE}`;
const SAID = `About "Build the footer", now part of its brief: ${RULE}`;

/** Neo is chief of staff. Priya leads Ada and Ben on Core iOS; Ravi leads Rust. Ada has a part to build. */
function company() {
  const fake = scripted();
  const w = (open = world(fake.spawn, {
    company: { chiefOfStaffId: 'neo' },
    teams: [team({ id: 'office', name: 'Office', leadId: 'neo' }), team({ id: 'ios', name: 'Core iOS', leadId: 'lead' }), team({ id: 'rust', name: 'Rust', leadId: 'rl' })],
    employees: [
      employee({ id: 'neo', name: 'Neo', teamId: 'office' }),
      employee({ id: 'lead', name: 'Priya', teamId: 'ios' }),
      employee({ id: 'ada', name: 'Ada', teamId: 'ios' }),
      employee({ id: 'ben', name: 'Ben', teamId: 'ios' }),
      employee({ id: 'rl', name: 'Ravi', teamId: 'rust' }),
    ],
  }));
  const part = w.sup.createTask({ teamId: 'ios', assigneeId: 'ada', title: 'Build the footer', brief: 'Build it.' });
  const workerOf = (employeeId: string) => fake.workers.find((worker) => store.getRun(w.db, worker.job.runId)!.employeeId === employeeId)!;
  const brief = () => store.getTask(w.db, part.id)!.brief;
  return { w, fake, part, workerOf, brief };
}
const tool = (askId: string, input: unknown): ToSupervisor => ({ t: 'tool', askId, name: 'tell_task', input });
/** Long enough for the engine to answer a tool call. */
const answered = () => new Promise((resolve) => setImmediate(resolve));

describe('adding to a task that is queued or under way', () => {
  it('adds a lead\'s rule to the brief of a part that has not started, so the part starts with it and nobody is messaged', async () => {
    const { w, fake, part, brief } = company();
    expect(w.sup.tellTask('lead', 'build the footer', `  ${RULE}  `)).toEqual({ ok: true, text: 'Added to the brief of "Build the footer". It has not started, so it starts with it.' });
    expect(brief()).toBe(ADDED);
    expect(store.waitingMessages(w.db, 'ada')).toEqual([]);
    await w.sup.tick();
    expect(fake.workers.map((worker) => worker.job.runId)).toEqual([store.liveRuns(w.db)[0]!.id]);
    expect(fake.workers[0]!.job.firstTurn).toContain(`Added by Priya, who leads Core iOS, on 2026-11-09:\n${RULE}`);
    expect(store.getTask(w.db, part.id)!.state).toBe('running');
  });

  it('passes it into the session of a part that is running, as its next turn, and says when its run waits for a gate', async () => {
    const { w, part, workerOf, brief } = company();
    await w.sup.tick();
    expect(w.sup.tellTask('lead', part.id, RULE)).toEqual({ ok: true, text: 'Added to the brief of "Build the footer". Ada is working on it and gets it as the next turn.' });
    expect(brief()).toBe(ADDED);
    const passed = workerOf('ada').received.filter((message) => message.t === 'message');
    expect(passed).toEqual([{ t: 'message', id: expect.any(String), text: `Message from Priya: ${SAID}` }]);
    // The session took it: it is not said again at the start of a later run.
    workerOf('ada').say({ t: 'message_result', id: passed[0]!.id, delivered: true });
    expect(store.waitingMessages(w.db, 'ada')).toEqual([]);

    // A session that sits in a gate reads nothing until the gate is over: whoever adds something is told so.
    const run = store.liveRuns(w.db)[0]!;
    apply(w.db, (tx) => tx.emit({ kind: 'run_waiting', runId: run.id, taskId: run.taskId, waiting: { on: 'gate', what: 'ios-full', since: w.clock.now().toISOString() } }), w.clock.now());
    expect(w.sup.tellTask('neo', part.id, 'No new colours.')).toEqual({ ok: true, text: 'Added to the brief of "Build the footer". Ada is working on it and gets it as the next turn, once what the run waits for is over (ios-full).' });
    expect(brief()).toBe(`${ADDED}\n\nAdded by Neo, the chief of staff, on 2026-11-09:\nNo new colours.`);
    expect(workerOf('ada').received.filter((message) => message.t === 'message')).toHaveLength(2);
  });

  it('keeps it for the next run of a part that has run and is not running, from the chief of staff as from its lead', async () => {
    const { w, fake, part, workerOf } = company();
    await w.sup.tick();
    // Ada stops with a question, which goes to her lead: the part has run, and nobody is at work on it.
    workerOf('ada').say({ t: 'tool', askId: 'q', name: 'request_decision', input: { question: 'One row or two?', options: ['One', 'Two'] } });
    await answered();
    workerOf('ada').say(exit('stopped', 'asked', 'sess-1'));
    await w.sup.settle();
    expect(store.liveRuns(w.db)).toEqual([]);

    expect(w.sup.tellTask('neo', 'Build the footer', RULE)).toEqual({ ok: true, text: 'Added to the brief of "Build the footer". Ada finds it at the start of the next run on it.' });
    expect(store.getTask(w.db, part.id)!.brief).toBe(`Build it.\n\nAdded by Neo, the chief of staff, on 2026-11-09:\n${RULE}`);
    expect(store.waitingMessages(w.db, 'ada')).toMatchObject([{ fromId: 'neo', toId: 'ada', taskId: part.id, text: SAID }]);

    // Her lead answers, and she carries on: what was added opens that run.
    await w.sup.tick();
    workerOf('lead').say({ t: 'tool', askId: 'a', name: 'submit_review', input: { verdict: 'send_back', notes: 'One row.' } });
    await answered();
    workerOf('lead').say(exit('done'));
    await w.sup.settle();
    await w.sup.tick();
    expect(fake.workers).toHaveLength(3);
    expect(fake.workers[2]!.job).toMatchObject({ mode: 'work', resumeSessionId: 'sess-1' });
    expect(fake.workers[2]!.job.firstTurn).toContain(`Messages that were waiting for you:\n- From Neo: ${SAID}`);
  });

  it('is the user\'s to do as well, and says so in the brief', async () => {
    const { w, part, workerOf, brief } = company();
    await w.sup.tick();
    expect(w.sup.tellTask('user', part.id, RULE).ok).toBe(true);
    expect(brief()).toBe(`Build it.\n\nAdded by the user on 2026-11-09:\n${RULE}`);
    expect(workerOf('ada').received).toContainEqual({ t: 'message', id: expect.any(String), text: `Message from the user: ${SAID}` });
  });

  it('refuses in words, and changes nothing, for anyone but the team\'s lead and the chief of staff, and for a task that is not there to add to', async () => {
    const { w, part, workerOf, brief } = company();
    await w.sup.tick();
    const others = 'Only its lead (Priya) and the chief of staff (Neo) can add to "Build the footer", which is on Core iOS.';
    expect(w.sup.tellTask('ben', part.id, RULE)).toEqual({ ok: false, text: others });
    expect(w.sup.tellTask('rl', part.id, RULE)).toEqual({ ok: false, text: others });
    expect(w.sup.tellTask('lead', 'Build the header', RULE)).toEqual({ ok: false, text: 'There is no open task "Build the header". Name one that is still open by its exact title, or any task by its id.' });
    expect(w.sup.tellTask('lead', part.id, '   ')).toEqual({ ok: false, text: 'Say what to add.' });
    expect(brief()).toBe('Build it.');
    expect(workerOf('ada').received.filter((message) => message.t === 'message')).toEqual([]);

    // Two open tasks of one title are told apart by their ids.
    const twin = w.sup.createTask({ teamId: 'rust', title: 'Build the footer', brief: 'The other one.' });
    expect(w.sup.tellTask('neo', 'Build the footer', RULE)).toEqual({ ok: false, text: `More than one open task is called "Build the footer". Name the one you mean by its id: ${part.id}, ${twin.id}.` });

    // What is over is not added to.
    w.sup.cancelTask(part.id);
    expect(w.sup.tellTask('lead', part.id, RULE)).toEqual({ ok: false, text: '"Build the footer" was stopped: nothing can be added to it. Put what is still to do on a new task.' });
    expect(brief()).toBe('Build it.');
  });

  it('is a tool of a lead\'s own run, which reaches a teammate\'s session from it; a member who calls it is refused', async () => {
    const { w, workerOf, brief } = company();
    w.sup.createTask({ teamId: 'ios', title: 'Plan the tab bar', brief: 'Plan it.' });
    w.sup.createTask({ teamId: 'ios', assigneeId: 'ben', title: 'Build the header', brief: 'Build it.' });
    await w.sup.tick();
    await w.sup.tick();
    await w.sup.tick();
    expect(store.liveRuns(w.db).map((run) => run.employeeId).sort()).toEqual(['ada', 'ben', 'lead']);

    workerOf('lead').say(tool('t1', { task: 'Build the footer', text: RULE }));
    await answered();
    expect(workerOf('lead').received).toContainEqual({ t: 'tool_result', askId: 't1', ok: true, text: 'Added to the brief of "Build the footer". Ada is working on it and gets it as the next turn.' });
    expect(workerOf('ada').received).toContainEqual({ t: 'message', id: expect.any(String), text: `Message from Priya: ${SAID}` });
    expect(brief()).toBe(ADDED);

    workerOf('ben').say(tool('t2', { task: 'Build the footer', text: 'Use two rows.' }));
    await answered();
    expect(workerOf('ben').received).toContainEqual({ t: 'tool_result', askId: 't2', ok: false, text: 'Only its lead (Priya) and the chief of staff (Neo) can add to "Build the footer", which is on Core iOS.' });
    expect(brief()).toBe(ADDED);

    // Whoever adds to the task it is working on itself is not sent its own words.
    expect(w.sup.tellTask('lead', 'Plan the tab bar', 'Three tabs.')).toEqual({ ok: true, text: 'Added to the brief of "Plan the tab bar".' });
    expect(workerOf('lead').received.filter((message) => message.t === 'message')).toEqual([]);
  });

  it('is offered to those who decide for others, in their work and when they decide a card, and to nobody else', () => {
    const base = { deciding: false, admin: false, chief: false, lead: false };
    expect(engineToolsFor({ ...base, mode: 'brief', lead: true })).toContain('tell_task');
    expect(engineToolsFor({ ...base, mode: 'review', lead: true })).toContain('tell_task');
    expect(engineToolsFor({ ...base, mode: 'route', chief: true })).toContain('tell_task');
    expect(engineToolsFor({ ...base, mode: 'route', chief: true, deciding: true })).toContain('tell_task');
    expect(engineToolsFor({ ...base, mode: 'work' })).not.toContain('tell_task');
    expect(engineToolsFor({ ...base, mode: 'route', admin: true })).not.toContain('tell_task');
  });
});
