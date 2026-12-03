/**
 * The engine telling someone that something they depend on has changed: a message from whoever made the change, to
 * whoever has the ticket. A session that is running gets it as its next turn; one that is not finds it at the start
 * of its next run. Nobody has to ask.
 */
import type { Tx } from '../db/apply.ts';
import type { Db } from '../db/open.ts';
import * as store from '../db/store.ts';
import type { Task } from '../shared/types.ts';

const over = (task: Task): boolean => task.state === 'done' || task.state === 'failed';

/** Whoever has a ticket right now: the one running it, else its assignee, else its team's lead. */
export function holderOf(db: Db, task: Task): string | null {
  const live = store.liveRuns(db).find((run) => run.taskId === task.id);
  const to = live?.employeeId ?? task.assigneeId ?? store.getTeam(db, task.teamId)?.leadId ?? null;
  const employee = to ? store.getEmployee(db, to) : undefined;
  return employee && !employee.fired ? employee.id : null;
}

/** A message to one employee, about a ticket or about none. */
export function tell(tx: Tx, now: Date, input: { toId: string; fromId: string; taskId: string | null; text: string }): void {
  tx.emit({ kind: 'message_sent', message: { id: store.newId(), fromId: input.fromId, toId: input.toId, taskId: input.taskId, text: input.text, state: 'waiting', at: now.toISOString(), deliveredAt: null } });
}

/** Tells whoever has the ticket. Nothing is said when nobody has it: the board's stale mark still says it. */
export function tellTicket(tx: Tx, db: Db, now: Date, task: Task, fromId: string, text: string): void {
  const toId = holderOf(db, task);
  if (toId) tell(tx, now, { toId, fromId, taskId: task.id, text: `About "${task.title}": ${text}` });
}

/** A sentence that ends once. */
export const sentence = (text: string): string => `${text.trim().replace(/[.\s]+$/, '')}.`;

/** Work tasks that are neither done nor stopped. */
export const openWork = (db: Db): Task[] => store.listTasks(db).filter((task) => task.kind === 'work' && !over(task));

// ---------- adding to a task that is queued or under way ----------

/** What adding to a task comes to: what goes into its brief and under whose name, who is told, and what the one who added it hears back. */
export type Telling = { task: Task; fromId: string; by: string; text: string; toIds: string[]; reply: string };

/**
 * Someone who decides for a task adds a rule, a correction or a decision to it after it was written: its team's lead,
 * the chief of staff, or the user. It goes into the brief, so a task that has not started starts with it and a reviewer
 * checks the work against it. Whoever is working on the task is told at once, in the session that is running; whoever
 * worked on it and is not running finds it at the start of the next run on it. Refused, in words that say who can or
 * what to name, when the task is not theirs to add to, is over, or is not there.
 */
export function planTelling(db: Db, fromId: string, name: string, words: string): Telling | { refused: string } {
  const text = words.trim();
  if (!text) return { refused: 'Say what to add.' };
  const wanted = name.trim();
  const work = store.listTasks(db).filter((task) => task.kind === 'work');
  const named = work.filter((task) => task.id === wanted);
  // A title names a task that is still open: one that is over is named by its id.
  const found = named.length > 0 ? named : work.filter((task) => !over(task) && task.title.trim().toLowerCase() === wanted.toLowerCase());
  if (found.length === 0) return { refused: `There is no open task "${wanted}". Name one that is still open by its exact title, or any task by its id.` };
  if (found.length > 1) return { refused: `More than one open task is called "${wanted}". Name the one you mean by its id: ${found.map((task) => task.id).join(', ')}.` };
  const task = found[0]!;
  const team = store.getTeam(db, task.teamId);
  const chiefId = store.getCompany(db)?.chiefOfStaffId ?? null;
  const person = (id: string | null | undefined) => (id ? store.getEmployee(db, id) : undefined);
  const nameOf = (id: string) => person(id)?.name ?? id;
  const lead = person(team?.leadId);
  const chief = person(chiefId);
  if (fromId !== 'user' && fromId !== chief?.id && fromId !== lead?.id) {
    const who = [lead ? `its lead (${lead.name})` : '', chief ? `the chief of staff (${chief.name})` : ''].filter(Boolean).join(' and ') || 'the user';
    return { refused: `Only ${who} can add to "${task.title}", which is on ${team?.name ?? task.teamId}.` };
  }
  if (over(task)) return { refused: `"${task.title}" ${task.state === 'done' ? 'is done' : 'was stopped'}: nothing can be added to it. Put what is still to do on a new task.` };

  const runs = store.runsOf(db, task.id);
  const live = runs.find((run) => run.outcome === 'running');
  // The session at work on it, unless that is whoever adds this: nobody is sent their own words.
  const working = live && live.employeeId !== fromId ? live : undefined;
  // Whose task it is, when they have worked on it and are not at work on it now: they read it when they next are.
  const holder = person(task.assigneeId ?? team?.leadId);
  const later = holder && !holder.fired && holder.id !== fromId && holder.id !== live?.employeeId && runs.some((run) => run.employeeId === holder.id) ? holder : undefined;
  const reply = [
    `Added to the brief of "${task.title}".`,
    working ? `${nameOf(working.employeeId)} is working on it and gets it as the next turn${working.waiting ? `, once what the run waits for is over (${working.waiting.what})` : ''}.` : '',
    later ? `${later.name} finds it at the start of the next run on it.` : '',
    runs.length === 0 ? 'It has not started, so it starts with it.' : '',
  ];
  const by = fromId === 'user' ? 'the user' : fromId === chief?.id ? `${chief.name}, the chief of staff,` : `${nameOf(fromId)}, who leads ${team?.name ?? task.teamId},`;
  return { task, fromId, by, text, toIds: [...(working ? [working.employeeId] : []), ...(later ? [later.id] : [])], reply: reply.filter(Boolean).join(' ') };
}

/** Writes what `planTelling` planned: the brief grows by what was added, under the name and the day, and each reader gets a message about the task. */
export function addToTask(tx: Tx, now: Date, telling: Telling): void {
  const { task, fromId, by, text } = telling;
  const brief = `${task.brief.trimEnd()}\n\nAdded by ${by} on ${now.toISOString().slice(0, 10)}:\n${text}`;
  tx.emit({ kind: 'task_changed', task: { ...task, brief, updatedAt: now.toISOString() }, cause: 'edited' });
  for (const toId of telling.toIds) tell(tx, now, { toId, fromId, taskId: task.id, text: `About "${task.title}", now part of its brief: ${text}` });
}
