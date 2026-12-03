/**
 * How work moves through a team: a lead briefs, members work, the engine commits and runs the
 * gates, a reviewer who is not the author approves or sends back, the lead integrates, and the
 * result lands where the team may merge, or becomes a decision. Each step that needs a run is a
 * request for the scheduler; each step the engine does itself (git, gates) happens here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { apply, type Tx } from '../db/apply.ts';
import type { Paths } from '../db/dataDir.ts';
import type { Db } from '../db/open.ts';
import * as store from '../db/store.ts';
import { addedLines, blobsAt, changedFiles, commitAll, diffStat, discardChanges, midMerge, NestedRepoError, patch } from '../git/commit.ts';
import { branchName, createFolder, publish, removeFolder } from '../git/folder.ts';
import type { GateLimits, GateOptions, GateQueue } from '../git/gates.ts';
import { git, must, type Identity } from '../git/git.ts';
import { carryPaths, isMerged, landOn, mergeInto, sameOn, type Carried, type Sides } from '../git/merge.ts';
import { treeOf } from '../git/tree.ts';
import { outside, owns, touches } from '../git/ownership.ts';
import type { ToolReply } from '../runtime/tools.ts';
import type { Decision, Employee, Finding, Gate, GateResult, Repo, Run, RunOutcome, RunRequest, Task, Team, TeamRepo } from '../shared/types.ts';
import { OwnerAsked } from '../shared/types.ts';
import { checkedLine, countsCost } from '../shared/view.ts';
import { TOOL_INPUT, type Check } from '../worker/protocol.ts';
import { validateProposal } from './briefing.ts';
import { waitingOn } from './planning.ts';
import { heldBy, holdersOf, landingBranch } from './claims.ts';
import { familyOf, movedFor } from './stale.ts';
import { openWork, tellTicket } from './tell.ts';
import { compareVersions } from './record.ts';
import { hasFiles, type Claims } from './proof.ts';
import { builtOnFor, contractProblem, issueContractVersion, landedContract } from './record.ts';
import { dirOf, entriesFor, padded, underRecord, writeRecordFiles } from './recordFiles.ts';
import * as decisions from './decisions.ts';
import { writtenFiles } from '../api/files.ts';
import { buildDecidingTurn, buildFirstTurn, findingLines, type Part } from './definition.ts';
import { draftTurn, nextReviewer, positionTurn, reviewMaterial, settleMeeting, withApproval } from './meeting.ts';
import { folderOf } from './jobs.ts';
import { requestFor, reviewerFor } from './scheduler.ts';
import { elsewhere, GONE, otherOwners, ownerOf, ownFolders, type Owner } from './shared.ts';
import { canTransition } from './taskState.ts';

const ENGINE: Identity = { name: 'Virtual Startup', email: 'engine@virtual-startup.invalid' };
const PATCH_CAP = 20_000;
/** The chief of staff decides from the card and the reports; the patch is there to check them against, not to review again. */
const DECIDING_PATCH_CAP = 12_000;
const authored = (run: Run): boolean => run.mode === 'work' || run.mode === 'brief' || run.mode === 'integrate';

export type FlowHost = {
  db: Db;
  paths: Paths;
  now(): Date;
  gates: GateQueue;
  /** What a gate may touch when it runs in this folder for this team: the same as the team's own commands. */
  gateLimits(folder: string, team: Team): GateLimits;
  /** How often a run that is waiting for a gate says so. */
  gateHeartbeatMs?: number;
  /** Runs a piece of engine work for a task; while it runs the task is not idle. */
  engineWork(taskId: string, work: () => Promise<void>): void;
  /** How a live run will be recorded when its worker exits. */
  /** `record` is kept with the run when it ends: a review's findings. */
  planRunEnd(runId: string, outcome: RunOutcome, reason: string, record?: Partial<Run>): void;
  /** A report's or a review's checks, held to what the engine recorded of the run and the work's folder. */
  verify(run: Run, checks: Check[], prose: string): Claims | { refused: string };
  /** A live run got somewhere: a gate it asked for passes that did not. */
  progressed?(runId: string): void;
};

/** How often one gate may fail in one run before the engine stops running it for that run. */
export const GATE_FAILS_PER_RUN = 5;
const minutesAgo = (at: string | undefined, now: Date): string => {
  const minutes = at ? Math.max(0, Math.round((now.getTime() - new Date(at).getTime()) / 60_000)) : null;
  return minutes === null ? 'earlier' : minutes === 0 ? 'just now' : `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
};

/** A review's verdict as it is written on its run. */
const VERDICT = { approve: 'approved', send_back: 'sent_back', escalate: 'escalated' } as const;

export class Flow {
  private readonly refusedProposals = new Map<string, number>();
  /** Verdicts given by review runs that have not ended yet. An ended run carries its verdict as its reason. */
  private readonly verdicts = new Map<string, string>();
  /** Questions that are with a lead, by task: the words and the offered answers, for the card if the lead passes it on. */
  private readonly questions = new Map<string, { question: string; choices: string[] }>();

  constructor(private readonly host: FlowHost) {}

  private get db(): Db {
    return this.host.db;
  }

  private change(write: (tx: Tx, now: Date) => void): void {
    const now = this.host.now();
    apply(this.db, (tx) => write(tx, now), now);
  }

  private site(task: Task): { repo: Repo; teamRepo: TeamRepo; team: Team; folder: string } | null {
    const team = store.getTeam(this.db, task.teamId);
    const repo = task.repoId ? store.getRepo(this.db, task.repoId) : undefined;
    const teamRepo = team?.repos.find((r) => r.repoId === task.repoId);
    if (!team || !repo || !teamRepo) return null;
    return { repo, teamRepo, team, folder: task.folder ?? path.join(this.host.paths.folders, task.id) };
  }

  /**
   * The parts of a task, oldest first. A team's position in a design meeting is not one: it is words for the author,
   * never committed or merged. Nor is a ticket its lead dropped: nothing was done on it.
   */
  private partsOfTask(taskId: string): Task[] {
    return store
      .listTasks(this.db, { parentId: taskId })
      .filter((child) => child.meetingRole !== 'position' && !child.dropped)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  /** What a task's branch is measured against: its parent's branch, or the team's base. */
  private baseOf(task: Task, teamRepo: TeamRepo): string {
    // A sub-task that waited for others began with their work merged in: what it changed is measured from there, or their files would count as its own.
    if (task.parentId && task.after?.length && task.startedFrom) return task.startedFrom;
    const parent = task.parentId ? store.getTask(this.db, task.parentId) : undefined;
    return `origin/${parent?.branch ?? teamRepo.baseBranch}`;
  }

  // ---------- before a run ----------

  /** Makes sure the task has its folder, and for an integration merges the children first. A position is told what a position is. */
  async prepare(task: Task, request: RunRequest): Promise<{ task: Partial<Task>; firstTurn?: string }> {
    const ready = await this.readied(task, request);
    if (task.meetingRole === 'position' && !request.firstTurn && !ready.firstTurn) return { ...ready, firstTurn: positionTurn(this.db, task) };
    return ready;
  }

  private async readied(task: Task, request: RunRequest): Promise<{ task: Partial<Task>; firstTurn?: string }> {
    if (task.decisionId && !request.firstTurn) return { task: {}, firstTurn: await this.decidingTurn(task) };
    const site = this.site(task);
    if (!site) {
      // No repository, so nothing to merge: an integration is told where each finished part is instead.
      const team = store.getTeam(this.db, task.teamId);
      if (request.mode !== 'integrate' || request.firstTurn || !team) return { task: {} };
      return { task: {}, firstTurn: buildFirstTurn({ task, mode: 'integrate', team, repo: null, teammates: [], remainingUsd: 0, material: { parts: this.partsOf(task) } }) };
    }
    const changes: Partial<Task> = {};
    if (!task.folder || !fs.existsSync(task.folder)) {
      const parent = task.parentId ? store.getTask(this.db, task.parentId) : undefined;
      // A child starts from its parent's branch, so that branch must be in the user's repository first.
      if (parent?.branch && parent.folder && fs.existsSync(parent.folder)) await publish(site.repo.path, parent.folder, parent.branch);
      const dir = path.join(this.host.paths.folders, task.id);
      // A folder nobody recorded is what a start that never finished left there (the engine was stopped in the middle of it). It is made again.
      if (!task.folder && fs.existsSync(dir)) await removeFolder(dir);
      const branch = task.branch ?? branchName(task);
      // Made here and now, from the start: a task with no branch yet, or one whose branch was never published and is lost with its folder.
      let fresh = !task.branch;
      // A task that was worked before has its branch published: pick up from there.
      await createFolder({ repoPath: site.repo.path, dir, branch, startPoint: task.branch ? branch : (parent?.branch ?? site.teamRepo.baseBranch) }).catch(async (error) => {
        if (!task.branch) throw error;
        await createFolder({ repoPath: site.repo.path, dir, branch, startPoint: parent?.branch ?? site.teamRepo.baseBranch });
        fresh = true;
      });
      Object.assign(changes, { folder: dir, branch });
      if (fresh) {
        const { taken, left } = await this.takeIn(task, dir);
        if (left.length > 0 || task.unmerged) changes.unmerged = left;
        if (taken.length > 0 || task.takenIn) changes.takenIn = taken;
        // Where the branch began: what the task changed is measured from it once the branch has been taken in elsewhere.
        changes.startedFrom = await must(dir, ['rev-parse', 'HEAD']);
      }
    }
    // Started again after waiting for another task (wait_for): what it waited for is brought within reach, and it is told where that is.
    if (request.resumeSessionId && store.runsOf(this.db, task.id).at(-1)?.reason === 'waiting') {
      const notes = await this.reach({ ...task, ...changes }, { ...site, folder: changes.folder ?? site.folder });
      return { task: changes, firstTurn: `What you waited for is done.\n\n${this.waitedLines({ ...task, ...changes }, notes)}\n\nCarry on with the task.` };
    }
    if (request.mode !== 'integrate' || request.firstTurn) return { task: changes };
    const ready = { ...task, ...changes };
    // A meeting has nothing to merge: its author drafts the design from the positions.
    if (task.meeting) return { task: changes, firstTurn: draftTurn(this.db, ready, site.repo) };
    const mergeState = await this.mergeChildren(ready);
    return { task: changes, firstTurn: buildFirstTurn({ task: ready, mode: 'integrate', team: site.team, repo: site.repo, teammates: [], remainingUsd: 0, material: { mergeState }, elsewhere: elsewhere(otherOwners(this.db, ready), ready) }) };
  }

  /** Sub-tasks of the same split that this one waited for, done, with a branch: their work is what it builds on. */
  private builtOn(task: Task): Task[] {
    return task.parentId ? waitingOn(this.db, task).done.filter((dep) => dep.parentId === task.parentId && dep.branch && !dep.dropped) : [];
  }

  /** Merges into a new folder the finished sub-tasks its task waited for. One that conflicts is left out; returns those. */
  private async takeIn(task: Task, dir: string): Promise<{ taken: string[]; left: string[] }> {
    const taken: string[] = [];
    const left: string[] = [];
    for (const dep of this.builtOn(task)) {
      const merged = await mergeInto(dir, dep.branch!, ENGINE).catch(() => ({ ok: false as const, conflicts: [] }));
      if (merged.ok) {
        taken.push(dep.id);
        continue;
      }
      await must(dir, ['merge', '--abort']).catch(() => undefined);
      left.push(dep.id);
    }
    return { taken, left };
  }

  /** What a task waited for and where each of those is now, for its first turn. */
  waitedLines(task: Task, notes: Map<string, string> = new Map()): string {
    // In the folder is what was merged into it when it was made: a fellow part waited for later is on its branch.
    const here = new Set(task.takenIn ?? []);
    const left = new Set(task.unmerged ?? []);
    const lines = (task.after ?? []).map((id) => {
      const dep = store.getTask(this.db, id);
      if (!dep) return '- a task that is gone';
      const where =
        dep.state !== 'done'
          ? dep.state === 'failed'
            ? 'stopped; nothing of it is to be relied on'
            : `not done (${dep.state})`
          : dep.dropped
            ? `dropped as not needed: ${dep.dropped.why}`
            : left.has(id)
              ? `done, on the branch ${dep.branch}; it could not be merged into your folder cleanly, so read it there`
              : here.has(id)
                ? 'done; its work is in your folder'
                : dep.parentId && dep.parentId === task.parentId
                  ? 'done'
                : dep.mergedInto
                  ? `done, merged into ${dep.mergedInto}`
                  : dep.branch
                    ? `done, kept on the branch ${dep.branch} (not merged)`
                    : 'done';
      return `- "${dep.title}": ${where}${notes.has(id) ? `; ${notes.get(id)}` : ''}`;
    });
    return `This task waited for:\n${lines.join('\n')}`;
  }

  /**
   * For a task a run put to wait, as it is started again: what it waited for is brought within reach. Where that landed on
   * the branch this task works from, that branch is merged into its folder (a conflict is left there to resolve); a
   * fellow part's branch is fetched, to be read. Returns what to say of each.
   */
  private async reach(task: Task, site: { repo: Repo; teamRepo: TeamRepo; folder: string }): Promise<Map<string, string>> {
    const notes = new Map<string, string>();
    // What the task itself lands on, or works from: a dependency that landed there can be merged into its folder.
    const mine = new Set([site.teamRepo.baseBranch, ...(site.teamRepo.mergeTarget ? [site.teamRepo.mergeTarget] : [])]);
    const merged = new Map<string, string>();
    for (const dep of waitingOn(this.db, task).done) {
      if (dep.dropped || dep.repoId !== task.repoId) continue;
      if (dep.parentId && dep.parentId === task.parentId && dep.branch) {
        const fetched = await git(site.folder, ['fetch', '-q', 'origin', `refs/heads/${dep.branch}:refs/remotes/origin/${dep.branch}`]);
        if (fetched.code === 0) notes.set(dep.id, `its work is on the branch ${dep.branch}, not in your folder (read a file of it with git show origin/${dep.branch}:<path>)`);
        continue;
      }
      const branch = dep.mergedInto;
      if (!branch || !mine.has(branch)) continue;
      // A part's folder comes from the task it is a part of, and is measured against it: a whole branch merged into it would
      // count as the part's own change. It is told where the work is instead.
      if (task.parentId) {
        const fetched = await git(site.folder, ['fetch', '-q', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
        notes.set(dep.id, `it is not in your folder: your folder comes from the task you are a part of, which does not have it yet${fetched.code === 0 ? ` (read a file of it with git show origin/${branch}:<path>)` : ''}`);
        continue;
      }
      if (!merged.has(branch)) merged.set(branch, await this.mergeBranch(task, site.folder, branch));
      notes.set(dep.id, merged.get(branch)!);
    }
    return notes;
  }

  /**
   * Merges a branch of the repository into a task's folder, for a task that waited for what landed there. What the task
   * has done so far is committed first, so that nothing of it stands in the merge's way unseen; a conflict is left in
   * the folder for its author. Returns what to tell it, also when the merge could not be made.
   */
  private async mergeBranch(task: Task, folder: string, branch: string): Promise<string> {
    try {
      await this.keepSoFar(task, folder, branch);
      const result = await mergeInto(folder, branch, ENGINE);
      return result.ok ? `the engine merged ${branch} into your folder` : `the engine merged ${branch} into your folder: CONFLICT in ${result.conflicts.join(', ')}. The conflict markers are in those files; resolve them`;
    } catch (failure) {
      return `the engine could not merge ${branch} into your folder (${(failure instanceof Error ? failure.message : String(failure)).split('\n')[0]}): its work is on ${branch}, and reaches you when your own work lands there`;
    }
  }

  /**
   * Commits what is in a task's folder and nobody committed, as the work so far of whoever worked on it last. Git
   * refuses a merge that would write over such a file, and no employee can commit. Null: there was nothing.
   */
  private async keepSoFar(task: Task, folder: string, before: string): Promise<string | null> {
    const last = store.runsOf(this.db, task.id).filter(authored).at(-1);
    const author: Identity = { name: store.getEmployee(this.db, last?.employeeId ?? '')?.name ?? 'Employee', email: `${last?.employeeId ?? 'employee'}@virtual-startup.invalid` };
    return commitAll(folder, author, `${task.title}: work so far, before taking in ${before}`, task.branch ?? undefined);
  }

  /**
   * Starts every task that waited and need wait no longer: all it waited for is done. One whose dependency was stopped
   * is not started: a card asks whether to start it anyway. Called on every tick, so nothing is missed across a restart.
   */
  startWaiting(): void {
    const live = new Set(store.liveRuns(this.db).map((run) => run.taskId));
    for (const task of store.listTasks(this.db, { state: 'queued' })) {
      if (task.kind !== 'work' || !task.after?.length || live.has(task.id) || store.requestsOf(this.db, task.id).length > 0) continue;
      // A task that ran before waits only if its last run put it to wait (wait_for): anything else queued is not this sweep's.
      const last = store.runsOf(this.db, task.id).at(-1);
      if (last && last.reason !== 'waiting') continue;
      const waits = waitingOn(this.db, task);
      const team = store.getTeam(this.db, task.teamId);
      if (!team) continue;
      // While something it waits for is still open there is nothing to decide yet: "start it anyway" would start it beside that.
      if (waits.open.length > 0) continue;
      // A stopped dependency is asked about once. "Start it anyway" settles it for good, whatever the task waits for later.
      const asked = store.allDecisions(this.db).filter((card) => card.taskId === task.id && card.subject?.waited === true);
      const waived = new Set(asked.filter((card) => card.answer?.optionId === 'start').flatMap((card) => (Array.isArray(card.subject?.stopped) ? (card.subject.stopped as string[]) : [])));
      const stopped = waits.stopped.filter((dep) => !waived.has(dep.id));
      if (stopped.length > 0) {
        const names = stopped.map((dep) => `"${dep.title}"`).join(' and ');
        this.change((tx, now) =>
          decisions.raise(tx, this.db, now, {
            taskId: task.id,
            kind: 'question',
            text: `"${task.title}" was waiting for ${names}, which ${stopped.length === 1 ? 'was' : 'were'} stopped. Start "${task.title}" anyway, or stop it too?`,
            options: [{ id: 'start', label: 'Start it anyway', effect: 'recheck' }, { id: 'stop', label: 'Stop it', effect: 'stop_task' }],
            subject: { waited: true, stopped: stopped.map((dep) => dep.id) },
          }),
        );
        continue;
      }
      // A run that put its task to wait carries on where it stopped, in the same session, if whoever ran it is still here.
      // Only if the task is still theirs: one that was given to someone else meanwhile starts afresh for them.
      const waiter = last && store.getEmployee(this.db, last.employeeId)?.fired === false && (task.assigneeId === null || task.assigneeId === last.employeeId) ? last : undefined;
      if (waiter) {
        this.change((tx, now) => tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, mode: waiter.mode, employeeId: waiter.employeeId, reason: 'resume', resumeSessionId: waiter.sessionId, firstTurn: 'What you waited for is done. Carry on with the task.' }, now) }));
        continue;
      }
      const who = requestFor(task, team);
      this.change((tx, now) => {
        if ('problem' in who) decisions.raise(tx, this.db, now, { taskId: task.id, kind: 'staffing', text: decisions.staffingText(task, who.problem), options: decisions.optionsFor('staffing') });
        else tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, ...who, reason: 'new' }, now) });
      });
    }
  }

  /** What the chief of staff is shown to decide a card for the user: the card, the task it is about, and what stands behind the work. */
  private async decidingTurn(deciding: Task): Promise<string> {
    const card = store.getDecision(this.db, deciding.decisionId!)!;
    const about = card.taskId ? store.getTask(this.db, card.taskId) : undefined;
    const team = about ? store.getTeam(this.db, about.teamId) : undefined;
    const site = about ? this.site(about) : null;
    const last = about ? store.runsOf(this.db, about.id).filter(authored).at(-1) : undefined;
    const has = site && about?.folder && fs.existsSync(about.folder);
    const base = site && about ? this.baseOf(about, site.teamRepo) : null;
    // A folder that cannot be read (never made, or cleared away) is no reason not to decide: the card still says what it says.
    const diff = has && base ? await Promise.all([diffStat(site.folder, base), patch(site.folder, base, DECIDING_PATCH_CAP)]).catch(() => null) : null;
    return buildDecidingTurn({
      card,
      about: about ?? null,
      team: team ?? null,
      repo: site?.repo ?? null,
      folder: about ? (about.folder ?? path.join(this.host.paths.folders, about.id)) : null,
      spentUsd: about && countsCost(store.getCompany(this.db)) ? store.spentOn(this.db, about.id) : null,
      author: last ? { name: store.getEmployee(this.db, last.employeeId)?.name ?? 'An employee', summary: last.summary, gateResults: last.gateResults } : null,
      diffStat: diff?.[0].text ?? null,
      patch: diff?.[1] ?? null,
      open: about ? this.openFindings(about.id) : null,
    });
  }

  /** The finished sub-tasks of a task that has no repository: whose they are, where their files are, what was reported. */
  private partsOf(parent: Task): Part[] {
    const children = this.partsOfTask(parent.id).filter((child) => child.state === 'done');
    return children.map((child) => {
      const folder = child.folder ?? path.join(this.host.paths.folders, child.id);
      const last = store.runsOf(this.db, child.id).filter(authored).at(-1);
      const written = writtenFiles(folder);
      return { title: child.title, by: store.getEmployee(this.db, last?.employeeId ?? child.assigneeId ?? '')?.name ?? 'someone', folder, summary: last?.summary ?? null, files: written.files.map((file) => file.path), more: written.more };
    });
  }

  /**
   * Merges each finished child's branch into the parent's, in creation order, stopping at the first conflict. What its
   * lead left in the parent's folder (files prepared before the split, parts put together by hand) is committed first:
   * a merge over files nobody committed is one git refuses, and then the run could not start, whoever pressed Retry.
   */
  private async mergeChildren(parent: Task): Promise<string> {
    const children = this.partsOfTask(parent.id).filter((c) => c.state === 'done' && c.branch);
    const lines: string[] = [];
    // A merge someone has still to resolve is not work so far: committing it would call its conflict settled.
    if (children.length > 0 && !(await midMerge(parent.folder!))) {
      try {
        if (await this.keepSoFar(parent, parent.folder!, 'its parts')) lines.push('- What was in your folder and not committed was committed first, as your work so far: where a part changed the same file, that is a conflict below.');
      } catch (error) {
        if (!(error instanceof NestedRepoError)) throw error;
        // Its lead can undo that in one command, and is started to do it: nobody else could.
        const where = error.dirs.map((dir) => `${dir}/.git`).join(', ');
        return `- Nothing is merged yet. The engine commits what is in your folder before it merges a part in, and could not: ${error.message}. A tool such as cargo new or git init leaves one behind. Remove ${where} (keep the files beside it), then call mcp__engine__report_done: the engine merges the parts then and starts you again.`;
      }
    }
    for (const [index, child] of children.entries()) {
      if (await isMerged(parent.folder!, child.branch!)) {
        lines.push(`- "${child.title}": merged.`);
        continue;
      }
      const merged = await mergeInto(parent.folder!, child.branch!, ENGINE);
      if (merged.ok) {
        lines.push(`- "${child.title}": merged.`);
        continue;
      }
      lines.push(`- "${child.title}": CONFLICT in ${merged.conflicts.join(', ')}. The conflict markers are in those files; resolve them.`);
      for (const later of children.slice(index + 1)) lines.push(`- "${later.title}": not merged yet; the engine merges it after this conflict is resolved.`);
      break;
    }
    return lines.join('\n') || '- (no finished sub-tasks)';
  }

  // ---------- the engine's tools ----------

  onProposal(run: Run, input: unknown): ToolReply {
    const { subtasks } = TOOL_INPUT.propose_subtasks.parse(input);
    const parent = store.getTask(this.db, run.taskId)!;
    const team = store.getTeam(this.db, parent.teamId)!;
    const repo = (parent.repoId && store.getRepo(this.db, parent.repoId)) || null;
    const checked = validateProposal({ parent, team, employees: store.allEmployees(this.db), repo, remainingUsd: countsCost(store.getCompany(this.db)) ? parent.capUsd - store.spentOn(this.db, parent.id) : Infinity, subtasks, openTasks: new Set(openWork(this.db).filter((task) => task.id !== parent.id && task.parentId !== parent.id).map((task) => task.id)) });
    if (!checked.ok) {
      const refusals = (this.refusedProposals.get(run.id) ?? 0) + 1;
      this.refusedProposals.set(run.id, refusals);
      const why = checked.reasons.map((r) => `- ${r.text}`).join('\n');
      if (refusals < 2) return { ok: false, text: `The proposal was refused:\n${why}\nFix these and propose again.` };
      // An invalid briefing is sent back once, then it is the user's to decide.
      const lead = store.getEmployee(this.db, run.employeeId)?.name ?? 'The lead';
      this.change((tx, now) =>
        decisions.raise(tx, this.db, now, { taskId: parent.id, runId: run.id, employeeId: run.employeeId, kind: 'briefing', text: `${lead}'s split of "${parent.title}" was refused twice:\n${why}`, freeText: true, options: decisions.optionsFor('briefing') }),
      );
      this.host.planRunEnd(run.id, 'stopped', 'briefing');
      return { ok: true, text: 'The proposal was refused a second time, so the user has been asked. End your turn now.' };
    }
    // What each part is built on: the decisions the lead named for it, with the whole's own. A number nobody recorded is said now.
    let built: Task['builtOn'][];
    try {
      built = subtasks.map((sub) => builtOnFor(this.db, { decisions: sub.decisions, parent, repoId: parent.repoId }));
    } catch (failure) {
      return { ok: false, text: `${failure instanceof Error ? failure.message : String(failure)} mcp__engine__read_decisions finds them. Propose again.` };
    }
    // A part that names files another open task holds waits for that task, or takes other files: two tasks do not change the same file side by side.
    for (const sub of subtasks) {
      const waits = new Set((sub.after ?? []).map((name) => name.trim()));
      const inTheWay = holdersOf(this.db, { id: '', teamId: parent.teamId, repoId: parent.repoId, parentId: parent.id }, sub.ownership).filter(({ whole }) => !waits.has(whole.id));
      if (inTheWay.length > 0) {
        const { whole, by, file } = inTheWay[0]!;
        const who = store.getEmployee(this.db, by.assigneeId ?? '')?.name ?? 'someone';
        return { ok: false, text: `"${sub.title}" names ${sub.ownership.join(', ')}, where "${whole.title}" (${who}) is changing ${file} and has not landed. Make the sub-task wait for it (after: ["${whole.id}"]), or give it other files. Propose again.` };
      }
    }
    if (subtasks.some((sub) => sub.contract) && !repo?.contract) return { ok: false, text: 'A sub-task is marked as changing the contract, but this task\'s repository has no contract named. Leave "contract" out and propose again.' };
    this.change((tx, now) => {
      // Each part has its id before any is written, so that one can name another it waits for.
      const ids = subtasks.map(() => store.newId());
      // What a part waits for: another part, by its title, or a task outside the split, by its id.
      const idOf = (name: string) => ids[subtasks.findIndex((other) => other.title.trim().toLowerCase() === name.trim().toLowerCase())] ?? name.trim();
      for (const [index, { decisions: _cited, contract: changes, after: waitsFor, ...sub }] of subtasks.entries()) {
        const after = (waitsFor ?? []).map(idOf);
        // Created a millisecond apart, so that creation order is the order they were proposed in.
        const child = { ...store.newTask({ ...sub, teamId: parent.teamId, parentId: parent.id, repoId: parent.repoId, createdBy: run.employeeId, ...(built[index] ? { builtOn: built[index] } : {}), ...(after.length > 0 ? { after } : {}) }, new Date(now.getTime() + index)), id: ids[index]! };
        tx.emit({ kind: 'task_changed', task: child, cause: 'created' });
        // A part that changes the contract gets its version now, so its author is told it at the start.
        if (changes && parent.repoId) issueContractVersion(tx, this.db, now, { repoId: parent.repoId, ...changes, taskId: child.id, by: run.employeeId });
        // A part that waits for another is started by the engine when that one is done.
        if (after.length === 0) tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: child.id, mode: 'work', employeeId: sub.assigneeId, reason: 'new' }, new Date(now.getTime() + index)) });
      }
      decisions.move(tx, store.getTask(this.db, parent.id)!, 'subtasks_created', now);
    });
    return { ok: true, text: `Accepted: ${subtasks.length} sub-task${subtasks.length === 1 ? '' : 's'} created and queued. End your turn now.` };
  }

  /**
   * A member of a led team stopped with a question. Its lead is asked first: most questions are about what a brief
   * means, and the lead wrote it. The user is asked only what the lead says it cannot settle.
   */
  askLead(run: Run, task: Task, lead: Employee, question: string, choices: string[]): void {
    const team = store.getTeam(this.db, task.teamId)!;
    const from = store.getEmployee(this.db, run.employeeId)?.name ?? 'An employee';
    this.questions.set(task.id, { question, choices });
    const teammates = store.allEmployees(this.db).filter((employee) => employee.teamId === team.id);
    const firstTurn = buildFirstTurn({ task, mode: 'review', team, repo: this.site(task)?.repo ?? null, teammates, remainingUsd: 0, material: { question: { from, text: question, choices } } });
    this.change((tx, now) => tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, mode: 'review', employeeId: lead.id, reason: 'review', firstTurn }, now) }));
  }

  /** The run that stopped with a question, when that is the last piece of work on the task: a review run after it is the lead's answer. */
  private asked(taskId: string): Run | undefined {
    const last = store.runsOf(this.db, taskId).filter(authored).at(-1);
    return last?.outcome === 'stopped' && last.reason === 'question' ? last : undefined;
  }

  /** The lead's word on a member's question: an answer, which goes to the member, or that the user must decide. */
  private onAnswer(run: Run, task: Task, asker: Run, verdict: 'approve' | 'send_back' | 'escalate', notes: string, ticket?: { reassignTo?: string | undefined; drop?: boolean | undefined }): ToolReply {
    // One question, one word on it: a second call in the same run would answer it twice (carry on, and hand it on).
    if (this.verdicts.has(run.id)) return { ok: false, text: 'You have already answered this question, and your answer stands. End your turn now.' };
    if (verdict === 'approve') return { ok: false, text: 'Nothing is finished yet: this run is about a question. Answer it with "send_back" and your answer in the notes, or use "escalate" if only the user can decide.' };
    if (!notes.trim()) return { ok: false, text: verdict === 'send_back' ? 'The notes are your answer, and they are empty. Write the answer there.' : 'The notes are empty. Say there what the user must decide.' };
    const lead = store.getEmployee(this.db, run.employeeId)?.name ?? 'The lead';
    const from = store.getEmployee(this.db, asker.employeeId)?.name ?? 'An employee';
    if (ticket?.drop || ticket?.reassignTo) {
      const handled = this.onTicket(run, task, asker, verdict, notes.trim(), ticket, lead, from);
      if (handled?.ok) this.verdicts.set(run.id, 'answered');
      if (handled) return handled;
    }
    this.verdicts.set(run.id, verdict === 'send_back' ? 'answered' : VERDICT.escalate);
    const kept = this.questions.get(task.id);
    this.questions.delete(task.id);
    this.host.planRunEnd(run.id, 'done', verdict === 'send_back' ? 'answered' : VERDICT.escalate);
    this.change((tx, now) => {
      if (verdict === 'send_back') {
        // The member picks up where it stopped, in the same session, with the lead's words. Not a round of review: no work was judged.
        const firstTurn = `Your lead, ${lead}, answers your question:\n\n${notes.trim()}\n\nCarry on with the task from there.`;
        return void tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, mode: asker.mode, employeeId: asker.employeeId, reason: 'resume', resumeSessionId: asker.sessionId, firstTurn }, now) });
      }
      // The card is the member's question, with what the lead said about it. Its answer goes back to the member.
      decisions.raise(tx, this.db, now, {
        taskId: task.id,
        runId: asker.id,
        employeeId: asker.employeeId,
        kind: 'question',
        text: `${from} asks about "${task.title}"${kept ? `: ${kept.question}` : '.'}\n${lead}, who leads the team, could not settle it: ${notes.trim()}`,
        freeText: true,
        options: decisions.optionsFor('question', { choices: kept?.choices ?? [] }),
      });
    });
    return { ok: true, text: verdict === 'send_back' ? `Recorded: ${from} carries on with your answer. End your turn now.` : 'Recorded: the user has been asked. End your turn now.' };
  }

  /**
   * The lead does more than answer a member's first word on its ticket: it hands the ticket to a teammate, who starts
   * afresh with what was said, or closes it as not needed, and the split goes on without it.
   */
  private onTicket(run: Run, task: Task, asker: Run, verdict: 'send_back' | 'escalate', why: string, ticket: { reassignTo?: string | undefined; drop?: boolean | undefined }, lead: string, from: string): ToolReply | null {
    if (verdict !== 'send_back') return { ok: false, text: 'To hand a ticket on or drop it, answer with "send_back": the notes say why. With "escalate" the user decides, and ticket does not apply.' };
    if (ticket.drop && ticket.reassignTo) return { ok: false, text: 'Either hand the ticket on or drop it, not both.' };
    const team = store.getTeam(this.db, task.teamId)!;
    const asked = this.questions.get(task.id)?.question;
    if (ticket.drop) {
      // What the user asked for is the user's to give up; a lead closes only the tickets it cut itself.
      if (!task.parentId) return { ok: false, text: 'This task is not a ticket of your own split, so it is not yours to drop. Answer the question, or use "escalate" and say why it is not needed.' };
      this.questions.delete(task.id);
      this.host.planRunEnd(run.id, 'done', 'answered');
      this.host.engineWork(task.id, () => this.complete(task.id, { dropped: { by: run.employeeId, why } }));
      return { ok: true, text: `Recorded: "${task.title}" is closed as not needed, and the rest goes on without it. End your turn now.` };
    }
    const to = store.getEmployee(this.db, ticket.reassignTo!);
    if (!to || to.fired || to.teamId !== team.id) return { ok: false, text: `There is nobody on your team with the id ${ticket.reassignTo}. Name a teammate by its assigneeId.` };
    if (to.id === asker.employeeId) return { ok: false, text: `${to.name} has this ticket already. To have it carry on, answer without ticket.` };
    this.questions.delete(task.id);
    this.host.planRunEnd(run.id, 'done', 'answered');
    const notes = `This ticket was ${from}'s. ${from} stopped${asked ? ` and asked: ${asked}` : ' with a question'}\nYour lead, ${lead}, answered: ${why}\nIt is yours now. Anything ${from} left is in your folder.`;
    this.change((tx, now) => {
      const handed: Task = { ...store.getTask(this.db, task.id)!, assigneeId: to.id, updatedAt: now.toISOString() };
      tx.emit({ kind: 'task_changed', task: handed, cause: 'edited' });
      const firstTurn = buildFirstTurn({ task: handed, mode: 'work', team, repo: this.site(task)?.repo ?? null, teammates: [], remainingUsd: 0, material: { notes }, elsewhere: elsewhere(otherOwners(this.db, handed), handed) });
      tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, mode: 'work', employeeId: to.id, reason: 'new', firstTurn }, now) });
    });
    return { ok: true, text: `Recorded: "${task.title}" is ${to.name}'s now, with your words. End your turn now.` };
  }

  onReview(run: Run, input: unknown): ToolReply {
    const { verdict, notes, findings = [], checks = [], ticket } = TOOL_INPUT.submit_review.parse(input);
    const task = store.getTask(this.db, run.taskId)!;
    const asker = this.asked(task.id);
    if (asker) return this.onAnswer(run, task, asker, verdict, notes, ticket);
    if (ticket?.drop || ticket?.reassignTo) return { ok: false, text: 'ticket is for answering a teammate\'s question about its ticket, and this run is a review of finished work. Give your verdict without it.' };
    const reviewer = store.getEmployee(this.db, run.employeeId)?.name ?? 'The reviewer';
    // One review, one verdict: a second call in the same run would send the work back twice, or land it twice.
    if (this.verdicts.has(run.id)) return { ok: false, text: 'You have already given your verdict on this work, and it stands. End your turn now.' };
    // A verdict has to agree with what was found: nothing lands with something blocking in it, and nothing goes back with nothing to fix.
    const blocking = findings.filter((finding) => finding.severity === 'blocking');
    if (verdict === 'approve' && blocking.length > 0) return { ok: false, text: `You approved, and listed ${blocking.length === 1 ? 'a finding' : `${blocking.length} findings`} as blocking. If it must be fixed before this lands, send the work back. If it need not be, mark it minor.` };
    if (verdict === 'send_back' && blocking.length === 0 && findings.length > 0) return { ok: false, text: 'You sent this back with nothing blocking in it. If one of your findings must be fixed before this lands, mark it blocking. If none must, approve.' };
    if (verdict === 'send_back' && findings.length === 0 && !notes.trim()) return { ok: false, text: 'You sent this back without saying what to fix. Give each thing as a finding: its file, what is wrong, why it matters and what would fix it.' };
    // What the reviewer says it checked counts only if it holds; an approval has to say something it checked.
    const verified = this.host.verify(run, checks, notes);
    if ('refused' in verified) return { ok: false, text: verified.refused };
    // A gate the engine found not needed for this work did not run, so naming it says nothing was checked. It is left
    // out of what the review claims, and is not run for the claim; a reviewer that wants it run asks for it (run_gate).
    const lastWork = store.runsOf(this.db, task.id).findLast(authored);
    const ranItself = store.getRun(this.db, run.id)?.askedGates ?? [];
    const unneeded = verified.gates.filter((name) => lastWork?.gateResults.findLast((result) => result.name === name)?.skipped && !ranItself.some((result) => result.name === name));
    const claims: Claims = unneeded.length === 0 ? verified : { ...verified, gates: verified.gates.filter((name) => !unneeded.includes(name)), fromProse: verified.fromProse.filter((name) => !unneeded.includes(name)) };
    // Something must be named, where there is anything to name: work with no repository that left no file is judged on its report.
    const citable = Boolean(this.site(task)) || hasFiles(folderOf(this.host.paths, task));
    if (verdict === 'approve' && citable && claims.checks.length === 0 && claims.gates.length === 0)
      return {
        ok: false,
        text:
          unneeded.length > 0
            ? `The gate "${unneeded[0]}" was not run on this work: nothing it checks was changed. It is not something you checked. List a file you read, a command you ran, or a gate that did run.`
            : 'An approval says what you checked: list at least one gate or file.',
      };
    // The verdict stays with the run: what a merge card says about the work is read from it, never from the fact that a review happened.
    this.verdicts.set(run.id, VERDICT[verdict]);
    // A review asked of another team's lead, about that team's folders only, is written down as that: what its verdict settles follows from it.
    const owner = task.ownerAsked;
    const record = { findings, checks: claims.checks, claimedGates: claims.gates, claimedFromProse: claims.fromProse, ...(owner ? { ownerReview: owner } : {}) };
    this.host.planRunEnd(run.id, 'done', VERDICT[verdict], record);
    if (verdict === 'approve') this.host.engineWork(task.id, () => this.approved(run, task, claims, record));
    else if (verdict === 'send_back')
      this.sendBack(
        task,
        `Your work was reviewed by ${reviewer} and sent back:\n\n${notes.trim() || '(no notes)'}${
          findings.length > 0 ? `\n\nWhat ${reviewer} found:\n${findingLines(findings)}\n\nWork through them in order. Fix each one; if you are sure one is wrong, leave it and say why. In your report, answer each by its number: what you changed, or why you left it. The next review checks every one.` : ''
        }\n\nFix it, then call mcp__engine__report_done again.`,
        `${reviewer} has sent "${task.title}" back`,
        true,
        owner,
      );
    else
      this.change((tx, now) =>
        decisions.raise(tx, this.db, now, {
          taskId: task.id,
          runId: run.id,
          employeeId: run.employeeId,
          kind: 'review',
          text: `${reviewer} could not decide on "${task.title}": ${notes.trim() || '(no notes)'}${findings.length > 0 ? `\n\nWhat ${reviewer} found:\n${findingLines(findings)}` : ''}`,
          freeText: true,
          options: decisions.optionsFor('review'),
          // "Accept as it is" on the card of another team's lead accepts what that lead was asked about, and no more.
          ...(owner ? { subject: { owner } } : {}),
          // Leads who cannot agree a design are the chief of staff's to settle, not the user's.
          ...(task.meeting ? { toChief: true } : {}),
        }),
      );
    return { ok: true, text: 'Recorded. End your turn now.' };
  }

  async runGateTool(run: Run, input: unknown): Promise<ToolReply> {
    const { name } = TOOL_INPUT.run_gate.parse(input);
    const task = store.getTask(this.db, run.taskId)!;
    const site = this.site(task);
    const gate = site?.repo.gates.find((g) => g.name === name);
    if (!site || !gate) return { ok: false, text: `There is no gate named "${name}" for this task. The gates are: ${site?.repo.gates.map((g) => g.name).join(', ') || 'none'}.` };
    // A gate is not run twice on the same files: the engine knows exactly what is in the folder, and what each result ran on.
    const asked = (store.getRun(this.db, run.id)?.askedGates ?? []).filter((result) => result.name === name);
    const refusal = this.sameFiles(run, task, gate, await treeOf(site.folder), asked);
    if (refusal) return refusal;
    // What it runs on is looked at when its turn has come: waiting behind a lock, the folder may still change.
    let tree: string | null = null;
    // A gate may take longer than the lease, or wait its turn behind a lock. The run is not silent: it is waiting for the engine, and says what for.
    let doing = `running the gate "${name}"`;
    const waiting = () => {
      if (store.getRun(this.db, run.id)?.outcome === 'running') this.change((tx) => tx.emit({ kind: 'run_activity', runId: run.id, taskId: task.id, employeeId: run.employeeId, text: doing }));
    };
    const beat = setInterval(waiting, this.host.gateHeartbeatMs ?? 60_000);
    try {
      const [ran] = await this.host.gates.run([gate], site.folder, {
        limits: this.host.gateLimits(site.folder, site.team),
        before: async () => void (tree = await treeOf(site.folder)),
        ...this.waits(run.id, task, (text) => {
          doing = text;
          waiting();
        }),
      });
      const result = { ...ran!, ...(tree ? { tree } : {}) };
      // A reviewer has no work of its own in the folder: what the gate wrote there is cleared, or the author's next commit would take it.
      if (run.mode === 'review') await discardChanges(site.folder);
      const after = await treeOf(site.folder);
      // Recorded on the run, apart from the engine's own results: a reviewer's own gate run can stand as proof.
      this.change((tx) => tx.emit({ kind: 'gate_finished', runId: run.id, taskId: task.id, result: { ...result, ...(after ? { treeAfter: after } : {}) }, asked: true }));
      // A check that holds now and did not before is progress.
      if (result.exitCode === 0 && asked.at(-1)?.exitCode !== 0) this.host.progressed?.(run.id);
      return { ok: true, text: `${name}: ${result.exitCode === 0 ? 'passed' : 'FAILED'} (exit ${result.exitCode})\n${result.output.slice(-3000)}` };
    } finally {
      clearInterval(beat);
      this.waitOver(run.id, task.id);
    }
  }

  /**
   * What a gate asked for again is answered with, when the engine already knows: it ran on exactly these files (a pass
   * stands; a failure is run once more, a third time only if a command went through since, and never a fourth), or it
   * has failed too often in this run. Null: run it.
   */
  private sameFiles(run: Run, task: Task, gate: Gate, tree: string | null, asked: GateResult[]): ToolReply | null {
    const now = this.host.now();
    const name = gate.name;
    // A reviewer has no report to make: it gives its verdict from what it has.
    const instead = run.mode === 'review' ? 'give your verdict from what you have and say what fails' : 'call mcp__engine__report_done and say what fails';
    const failed = asked.filter((result) => result.exitCode !== 0);
    if (failed.length >= GATE_FAILS_PER_RUN) {
      return { ok: false, text: `"${name}" has failed ${failed.length} times in this run, and the engine does not run it again for this run. Stop here: ${instead}. Its last output:\n${failed.at(-1)!.output.slice(-1500)}` };
    }
    if (!tree) return null;
    // Every result of this gate as it is now defined, on this task, the engine's own included, that ran on these files or left them like this.
    const here = store
      .runsOf(this.db, task.id)
      .flatMap((earlier) => [...earlier.gateResults, ...(earlier.askedGates ?? [])])
      .filter((result) => result.name === name && result.command === gate.command && !result.reused && !result.skipped && (result.tree === tree || result.treeAfter === tree))
      .sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
    const last = here.at(-1);
    if (!last) return null;
    if (last.exitCode === 0) return { ok: true, text: `${name}: passed (exit 0) ${minutesAgo(last.at, now)}, on exactly these files. Not run again: its result stands.` };
    const fails = here.filter((result) => result.exitCode !== 0).length;
    if (fails < 2) return null;
    const output = `Its output:\n${last.output.slice(-1500)}`;
    if (fails >= 3) {
      return { ok: false, text: `"${name}" has failed ${fails} times on exactly these files (exit ${last.exitCode}), the last time ${minutesAgo(last.at, now)}, and the engine does not run it on them again. Change something in them, or ${instead}. If it needs something outside your files (an install, a service, a file the repository ignores), say so there. ${output}` };
    }
    // Twice on the same files. Something the files do not show may have changed since (an install, a file the repository ignores): a command that went through is the sign of it.
    if (this.commandSince(run.id, name)) return null;
    return { ok: false, text: `"${name}" has failed twice on exactly these files (exit ${last.exitCode}), the last time ${minutesAgo(last.at, now)}, and nothing has run since that could change it, so the engine does not run it a third time now. Change something, or ${instead}. ${output}` };
  }

  /** Whether a command of this run went through since the gate last finished in it: something outside the files may be different now. */
  private commandSince(runId: string, gate: string): boolean {
    const all = store.eventsOfRun(this.db, runId);
    // By the order things were recorded in, not by the clock: two things in one moment still have an order.
    const rows = all.slice(all.findLastIndex((row) => row.event.kind === 'gate_finished' && row.event.result.name === gate) + 1);
    const commands = new Set<string>();
    for (const row of rows) {
      const event = row.event.kind === 'run_event' ? row.event.event : null;
      if (event?.kind === 'tool_call' && event.tool === 'Bash') commands.add(event.id);
      if (event?.kind === 'tool_result' && event.ok && commands.has(event.id)) return true;
    }
    return false;
  }

  /** How many gate runs each run is waiting for right now: one that asked for two at once waits until both are over. */
  private readonly waitingOn = new Map<string, number>();

  /** Writes down what a run waits for from the engine. On a run that has ended, it is its task that waits. */
  private waitsFor(runId: string, taskId: string, waiting: { on: 'lock' | 'gate'; what: string }): void {
    if (!store.getRun(this.db, runId)) return;
    this.change((tx, now) => tx.emit({ kind: 'run_waiting', runId, taskId, waiting: { ...waiting, since: now.toISOString() } }));
  }

  /** One wait of a run is over. When it was the last, the run waits for nothing. */
  private waitOver(runId: string, taskId: string): void {
    const left = (this.waitingOn.get(runId) ?? 1) - 1;
    if (left > 0) return void this.waitingOn.set(runId, left);
    this.waitingOn.delete(runId);
    if (store.getRun(this.db, runId)?.waiting) this.change((tx) => tx.emit({ kind: 'run_waiting', runId, taskId, waiting: null }));
  }

  /** The parts of a gate run that say what is waited for: its turn behind a lock, then the gate itself. */
  private waits(runId: string, task: Task, say?: (text: string) => void): Pick<GateOptions, 'label' | 'onQueued' | 'onStart'> {
    this.waitingOn.set(runId, (this.waitingOn.get(runId) ?? 0) + 1);
    return {
      label: task.title,
      onQueued: (gate, heldBy) => {
        const what = `the ${gate.lock} lock${heldBy ? `, held by "${heldBy}"` : ''}`;
        this.waitsFor(runId, task.id, { on: 'lock', what });
        say?.(`waiting for ${what}`);
      },
      onStart: (gate) => {
        this.waitsFor(runId, task.id, { on: 'gate', what: gate.name });
        say?.(`running the gate "${gate.name}"`);
      },
    };
  }

  // ---------- after a run ----------

  async onRunDone(run: Run, given: Task): Promise<void> {
    this.refusedProposals.delete(run.id);
    // Whatever brought a meeting's author back (a send-back by a lead or from a card, a conflict to resolve), what it leaves is a new design: every lead reviews it again.
    const task = given.meeting && authored(run) ? this.withoutApprovals(given) : given;
    switch (run.mode) {
      case 'route':
        return this.complete(task.id);
      case 'review':
        return; // The verdict was acted on when it was given.
      case 'brief':
        // Split: the children carry it from here. If they are all through already (this brief was a second try), it is time to integrate.
        if (store.listTasks(this.db, { parentId: task.id }).length > 0) return this.checkParent(task.id);
      // Otherwise the lead did the task itself: it is work like any other.
      // falls through
      case 'work': {
        // A position is words: nothing is committed, gated or reviewed, and the meeting waits for the rest.
        if (task.meetingRole === 'position') return this.complete(task.id);
        if (this.site(task)) {
          if (!(await this.committed(run, task))) return;
          const changed = await this.changed(task);
          if (!this.claimsHold(task, this.withoutRecord(task, changed))) return;
          if (!this.ownershipHolds(run, this.withoutRecord(task, changed), task)) return;
          if (!(await this.recordFilesHold(task, changed))) return;
          if (!(await this.contractHolds(task))) return;
          if (!(await this.gatesPass(run.id, task))) return;
        }
        return this.workAccepted(store.getRun(this.db, run.id)!, store.getTask(this.db, task.id)!);
      }
      case 'integrate': {
        // A team with no repository has nothing to merge: the lead has put the parts together, and that is the task done.
        if (!this.site(task)) return this.finish(task.id);
        if (!(await this.committed(run, task))) return;
        return this.integrated(run, task, true);
      }
    }
  }

  /** A meeting's design with no lead's approval on it. */
  private withoutApprovals(task: Task): Task {
    const current = store.getTask(this.db, task.id) ?? task;
    if (!current.meeting || current.meeting.approvedBy.length === 0) return current;
    this.change((tx, now) => tx.emit({ kind: 'task_changed', task: { ...current, meeting: { ...current.meeting!, approvedBy: [] }, updatedAt: now.toISOString() }, cause: 'edited' }));
    return store.getTask(this.db, task.id)!;
  }

  /** The parts are together: every sub-task's branch is in, nothing was changed that the task does not own, and the gates pass. */
  private async integrated(run: Run, task: Task, checkOwnership: boolean): Promise<void> {
    const site = this.site(task)!;
    // A conflict stopped the merging part-way: merge the rest in another integration run.
    for (const child of this.partsOfTask(task.id).filter((c) => c.state === 'done' && c.branch)) {
      if (!(await isMerged(site.folder, child.branch!))) return this.change((tx, now) => tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, mode: 'integrate', employeeId: run.employeeId, reason: 'integrate' }, now) }));
    }
    // A split is not a way around what the task owns: what the parts changed between them, and what the lead changed putting them together, is held to it.
    const changed = await this.changed(task);
    if (!this.claimsHold(task, this.withoutRecord(task, changed))) return;
    if (checkOwnership && !this.ownershipHolds(run, this.withoutRecord(task, changed), task, true)) return;
    if (!(await this.recordFilesHold(task, changed))) return;
    if (!(await this.contractHolds(task))) return;
    if (!(await this.gatesPass(run.id, task))) return;
    // Each part was reviewed on its own; how they were put together was not. That is reviewed too before anything lands.
    return this.workAccepted(store.getRun(this.db, run.id)!, store.getTask(this.db, task.id)!);
  }

  /**
   * What the task holds, exactly: the files its commit changed, held until its work lands or it is stopped. A file a
   * command changed that another task already holds (a write would have been refused) sends the work back: false.
   */
  private claimsHold(task: Task, files: string[]): boolean {
    const current = store.getTask(this.db, task.id);
    if (!current) return true;
    // Looked at and claimed in one step, so that of two tasks that reach here together one is first.
    const mine = new Set(current.claims ?? []);
    const taken = files.filter((file) => !mine.has(file)).flatMap((file) => heldBy(this.db, current, file) ?? []);
    if (taken.length > 0) {
      const { whole, by, file } = taken[0]!;
      const who = store.getEmployee(this.db, by.assigneeId ?? '')?.name ?? 'its team';
      this.sendBack(
        current,
        `${file} is being changed by "${whole.title}" (${who}), which has not landed. Your work changed it too${taken.length > 1 ? `, and ${taken.length - 1} more of its files` : ''}: two tasks do not change one file side by side. Put it back as it was and call mcp__engine__report_done again; or, if your work cannot be done without it, call mcp__engine__wait_for with task "${whole.id}" and take it up again when that has landed.`,
        `"${current.title}" changed ${file}, which "${whole.title}" holds`,
      );
      return false;
    }
    const held = [...files].sort();
    if (JSON.stringify(current.claims ?? []) !== JSON.stringify(held)) this.change((tx, now) => tx.emit({ kind: 'task_changed', task: { ...current, claims: held, updatedAt: now.toISOString() }, cause: 'edited' }));
    return true;
  }

  /** The folders of a repository that are the engine's own, which no diff of anyone's work shows. */
  private engines(repo: Repo): string[] {
    return [dirOf(repo)].flatMap((dir) => dir ?? []);
  }

  /** The files a ticket changed, without the decision files: those are the engine's, and no ticket has to own them. */
  private withoutRecord(task: Task, changed: string[]): string[] {
    const dir = dirOf(this.site(task)?.repo);
    return dir ? changed.filter((file) => !file.startsWith(`${dir}/`)) : changed;
  }

  /**
   * Only the engine writes in the decisions folder. A decision's file that was changed or removed is put back as the
   * engine wrote it, and nothing more is said. A file of the ticket's own there sends the work back: false.
   */
  private async recordFilesHold(task: Task, changed: string[]): Promise<boolean> {
    const site = this.site(task)!;
    const { ours, strays } = underRecord(this.db, site.repo, changed);
    if (ours.length > 0 && writeRecordFiles(this.db, site.repo, site.folder, ours).length > 0) {
      await commitAll(site.folder, ENGINE, 'Record: decision files put back as the engine wrote them', task.branch ?? undefined);
      await publish(site.repo.path, site.folder, task.branch!);
    }
    if (strays.length === 0) return true;
    this.sendBack(
      task,
      `Only the engine writes in ${dirOf(site.repo)}: it keeps one file there for each decision on record. Take your change to ${strays.slice(0, 8).join(', ')} out of it: remove a file you added there, put back one you changed or deleted. What you wrote belongs somewhere else, or in a decision your lead records. Then call mcp__engine__report_done again.`,
      `"${task.title}" put a file of its own in the engine's decisions folder`,
    );
    return false;
  }

  /** At a landing the repository is given the decisions it does not have yet, as one commit of the engine's. Nothing new, no commit. */
  private async writeRecord(task: Task): Promise<void> {
    const site = this.site(task)!;
    if (writeRecordFiles(this.db, site.repo, site.folder).length === 0) return;
    await commitAll(site.folder, ENGINE, `Record: decisions up to ${padded(entriesFor(this.db, site.repo).at(-1)!.id)}`, task.branch ?? undefined);
  }

  /**
   * The contract changes only under a version the engine handed out. False when this work changed it without one, or
   * holds one its files do not state: it has gone back to its author with the reason. Work that holds no version and
   * has the contract exactly as another team's branch does changed nothing: it brought its branch up to the contract.
   */
  private async contractHolds(task: Task): Promise<boolean> {
    const site = this.site(task)!;
    const paths = site.repo.contract?.paths ?? [];
    if (paths.length === 0) return true;
    const changed = (await this.changed(task)).filter((file) => owns(paths, file));
    if (changed.length === 0) return true;
    const parent = task.parentId ? store.getTask(this.db, task.parentId) : undefined;
    const own = task.contractVersion ?? null;
    const above = parent?.contractVersion ?? null;
    // A part's version covers the whole it was put into, once that part is done: not one that failed or is still open.
    const parts = this.partsOfTask(task.id).flatMap((child) => (child.state === 'done' && child.contractVersion ? [child.contractVersion] : []));
    const at = landedContract(this.db, site.repo.id);
    const from = !own && !above && parts.length === 0 && at ? await sameOn(site.folder, 'HEAD', this.otherLandings(site.repo, site.teamRepo), this.contractPaths(site.repo)).catch(() => null) : null;
    const problem = contractProblem({
      own,
      parent: above,
      parts,
      changed,
      added: await addedLines(site.folder, this.baseOf(task, site.teamRepo), paths.map((entry) => entry.replace(/\/\*{1,2}$/, ''))),
      same: from && at ? { branch: from, version: at } : null,
    });
    if (!problem) return true;
    this.sendBack(task, `${problem}\n\nThen call mcp__engine__report_done again.`, `"${task.title}" changed the contract without its version`);
    return false;
  }

  /** Commits the run's work. False when it could not be committed as it is and has gone back to its author. */
  private async committed(run: Run, task: Task): Promise<boolean> {
    try {
      await this.commitWork(run, task);
      return true;
    } catch (error) {
      if (!(error instanceof NestedRepoError)) throw error;
      // A tool made a repository inside the folder (cargo new and git init do). Its author can undo that in one command; nobody else needs to be asked.
      const where = error.dirs.map((dir) => `${dir}/.git`).join(', ');
      this.sendBack(
        task,
        `The engine could not commit your work: ${error.message}. A tool such as cargo new or git init leaves one behind. Remove ${where} (keep the files beside it), then call mcp__engine__report_done again.`,
        `"${task.title}" cannot be committed, because ${error.message}`,
        false,
      );
      return false;
    }
  }

  /** Commits what the run left in the folder, publishes the branch, and records the commit and the size of the diff. */
  private async commitWork(run: Run, task: Task): Promise<void> {
    const site = this.site(task)!;
    const employee = store.getEmployee(this.db, run.employeeId);
    const author: Identity = { name: employee?.name ?? 'Employee', email: `${run.employeeId}@virtual-startup.invalid` };
    const commit = await commitAll(site.folder, author, `${task.title}${run.summary ? `\n\n${run.summary}` : ''}`, task.branch ?? undefined);
    await publish(site.repo.path, site.folder, task.branch!);
    const stat = await diffStat(site.folder, this.baseOf(task, site.teamRepo), this.engines(site.repo));
    this.change((tx) => tx.emit({ kind: 'run_ended', run: { ...store.getRun(this.db, run.id)!, commit, diffLines: stat.lines }, teamId: site.team.id }));
  }

  /**
   * The files this task changed. Measured against where it started; and where the team lands on another branch than
   * it starts from, against that one too, because landing merges it in and everything it carries would otherwise
   * count as this task's doing. A file is the task's own change only if it differs both ways.
   */
  private async changed(task: Task): Promise<string[]> {
    const site = this.site(task)!;
    const base = this.baseOf(task, site.teamRepo);
    const files = await changedFiles(site.folder, base);
    const target = task.parentId ? null : site.teamRepo.mergeTarget;
    if (!target || `origin/${target}` === base) return files;
    const overTarget = await changedFiles(site.folder, `origin/${target}`).catch(() => null); // the folder may never have seen that branch
    return overTarget ? files.filter((file) => overTarget.includes(file)) : files;
  }

  /** Ownership is checked after the work as well as before it: a command can change a file no tool call named. */
  /** Of these files, those the task may not change by its own right: outside what it owns, and not accepted on a card. */
  private strays(task: Task, files: string[]): string[] {
    // What the user has accepted on this task or on one of its parts stays accepted: it is not asked about a second time.
    const mine = new Set([task.id, ...store.listTasks(this.db, { parentId: task.id }).map((child) => child.id)]);
    const accepted = new Set(
      store
        .allDecisions(this.db)
        .filter((card) => card.kind === 'ownership' && card.taskId !== null && mine.has(card.taskId) && card.answer?.optionId === 'accept')
        .flatMap((card) => (Array.isArray(card.subject?.files) ? card.subject.files : [])),
    );
    return outside(files, task.ownership).filter((file) => !accepted.has(file));
  }

  private ownershipHolds(run: Run, files: string[], task: Task, whole = false): boolean {
    // A file in another team's folders is not asked about on a card: that team's lead reviews the change before the
    // work lands. What is left is a file that is in nobody's folders, and that is asked as before.
    const owners = otherOwners(this.db, task);
    const own = ownFolders(this.db, task);
    const strays = this.strays(task, files).filter((file) => !ownerOf(owners, own, file));
    if (strays.length === 0) return true;
    const name = store.getEmployee(this.db, run.employeeId)?.name ?? 'An employee';
    this.change((tx, now) =>
      decisions.raise(tx, this.db, now, {
        taskId: task.id,
        runId: run.id,
        employeeId: run.employeeId,
        kind: 'ownership',
        text: `${whole ? `Put together by ${name}, "${task.title}" changes files outside what it owns` : `${name} changed files outside what "${task.title}" owns`} (${task.ownership.join(', ')}): ${strays.slice(0, 8).join(', ')}${strays.length > 8 ? ` and ${strays.length - 8} more` : ''}.`,
        freeText: true,
        options: decisions.optionsFor('ownership'),
        subject: { files: strays },
      }),
    );
    return false;
  }

  /**
   * The next team whose lead has to look at the work: one whose folders it changed a file in, as the file now is.
   * What that lead approved before, on this task or on one of its parts, stands for as long as the file holds what it
   * held then. Null when there is none: no such file, or every one approved as it is.
   */
  private async ownerToAsk(task: Task, authorId: string): Promise<{ owner: Owner; files: string[] } | null> {
    const site = this.site(task);
    if (!site || task.meeting || task.ownership.length === 0) return null;
    const owners = otherOwners(this.db, task);
    if (owners.length === 0) return null;
    const own = ownFolders(this.db, task);
    const strays = this.strays(task, this.withoutRecord(task, await this.changed(task))).filter((file) => ownerOf(owners, own, file));
    if (strays.length === 0) return null;
    const now = await blobsAt(site.folder, strays);
    const approvals = [task, ...store.listTasks(this.db, { parentId: task.id })].flatMap((one) => one.ownerApprovals ?? []);
    for (const owner of owners) {
      // Nobody reviews its own work: a file its lead wrote into its own team's folders, on another team's task, is that lead's already.
      if (owner.lead.id === authorId) continue;
      const files = strays.filter((file) => ownerOf(owners, own, file)!.team.id === owner.team.id && !approvals.some((approval) => approval.teamId === owner.team.id && approval.files[file] === (now[file] ?? GONE)));
      if (files.length > 0) return { owner, files };
    }
    return null;
  }

  /**
   * What the work changes in another team's folders is settled: that team's lead approved it (`by`), or the user
   * accepted it on a card over that lead's review. That is kept with the task, each file with what it holds; then
   * whoever reviews the work next is asked, and when nobody is left it lands. False when the review the work was in
   * was not such a review. Read from what the task says it was asked, never from who answered or how the teams are
   * set up now: a team that got another lead meanwhile would otherwise have this pass for a review of the whole work.
   */
  private async ownerApproved(task: Task, asked: OwnerAsked | undefined, by: string | null): Promise<boolean> {
    if (!asked || task.state === 'done' || task.state === 'failed') return false;
    const site = this.site(task);
    const author = store.runsOf(this.db, task.id).findLast(authored);
    if (!site || !author) return false;
    const held = await blobsAt(site.folder, asked.files);
    const files = Object.fromEntries(asked.files.map((file) => [file, held[file] ?? GONE]));
    this.change((tx, now) => {
      const { ownerAsked: _settled, ...current } = store.getTask(this.db, task.id)!;
      tx.emit({ kind: 'task_changed', task: { ...current, ownerApprovals: [...(current.ownerApprovals ?? []), { teamId: asked.teamId, ...(by ? { by } : {}), at: now.toISOString(), files }], updatedAt: now.toISOString() }, cause: 'edited' });
    });
    await this.workAccepted(author, store.getTask(this.db, task.id)!);
    return true;
  }

  /**
   * The gates a task names, in its own order. A gate it names that its repository no longer has is not passed over:
   * work that was to be checked would land unchecked. It stops here, and the card says which gate is missing.
   */
  private gatesOf(task: Task, repo: Repo, claimed: string[] = []): Gate[] {
    // The task's own gates, then those a report claimed: the engine runs a claimed gate itself, and its result stands for the claim.
    const names = [...task.gates, ...claimed.filter((name) => !task.gates.includes(name))];
    const missing = names.filter((name) => !repo.gates.some((gate) => gate.name === name));
    if (missing.length > 0) throw new Error(`the gate ${missing.map((name) => `"${name}"`).join(', ')} that this task names is no longer among the gates of ${repo.path} (${repo.gates.map((gate) => gate.name).join(', ') || 'it has none'}). Put it back under that name, then retry`);
    return repo.gates.filter((gate) => names.includes(gate.name)).sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
  }

  /** Runs the task's gates in its folder and stores the real results with the run. A failure sends the work back. */
  private async gatesPass(runId: string, task: Task): Promise<boolean> {
    const site = this.site(task);
    const gates = site ? this.gatesOf(task, site.repo, store.getRun(this.db, runId)?.claimedGates ?? []) : [];
    if (!site || gates.length === 0) return true;
    // A gate already passed on exactly these files is not run again: it was really run then, and nothing is different.
    // By any run of the task: the one reporting, one before it that was sent back and changed nothing, a reviewer, the
    // lead while it planned. The engine's own results count as the ones a run asked for do.
    const tree = await treeOf(site.folder);
    // Only for a gate marked as depending on the files alone, and only its result as the gate is defined now: another gate
    // may read what is committed, or lean on something the session had running, and would go differently here.
    const earlier = tree ? store.runsOf(this.db, task.id).flatMap((run) => [...run.gateResults, ...(run.askedGates ?? [])]).filter((result) => !result.reused && !result.skipped && result.tree === tree && result.exitCode === 0) : [];
    const passed = (gate: Gate) => (gate.byFiles ? earlier.filter((result) => result.name === gate.name && result.command === gate.command).sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).at(-1) : undefined);
    // A gate that names the folders it checks is for work that changed something there. Work that did not has nothing
    // of its own for the gate to find: what is in those folders is what the task started from.
    const files = gates.some((gate) => gate.paths?.length) ? await changedFiles(site.folder, this.baseOf(task, site.teamRepo)) : [];
    const needed = (gate: Gate) => touches(files, gate.paths);
    const at = this.host.now().toISOString();
    const skipped: GateResult[] = gates
      .filter((gate) => !needed(gate))
      .map((gate) => ({ name: gate.name, command: gate.command, exitCode: 0, output: `Not run: it checks ${gate.paths!.join(', ')}, and this work changes nothing there.`, durationMs: 0, at, ...(tree ? { tree } : {}), skipped: true }));
    const stands = gates.filter(needed).flatMap((gate) => passed(gate) ?? []).map((result) => ({ ...result, reused: true }));
    if (skipped.length + stands.length > 0) this.change((tx) => void [...skipped, ...stands].map((result) => tx.emit({ kind: 'gate_finished', runId, taskId: task.id, result })));
    const waits = this.waits(runId, task);
    const fresh = await this.host.gates
      .run(gates.filter((gate) => needed(gate) && !passed(gate)), site.folder, {
        ...waits,
        onStart: (gate) => {
          waits.onStart?.(gate);
          this.change((tx) => tx.emit({ kind: 'gate_started', runId, taskId: task.id, name: gate.name }));
        },
        onFinish: (result) => this.change((tx) => tx.emit({ kind: 'gate_finished', runId, taskId: task.id, result: { ...result, ...(tree ? { tree } : {}) } })),
        limits: this.host.gateLimits(site.folder, site.team),
      })
      .finally(() => this.waitOver(runId, task.id));
    const results = [...skipped, ...stands, ...fresh];
    await discardChanges(site.folder);
    const failed = results.find((r) => r.exitCode !== 0);
    if (!failed) return true;
    const current = store.getTask(this.db, task.id)!;
    // A sub-task's gates are its lead's choice, and a gate may need more than this one part (each half given the test
    // suite of the whole). The author is sent back once, to fix what is its own. If the same gate still fails, another
    // send-back would only repeat it: the lead who chose the gate judges it in review, with the failure in front of it.
    // The gates of the whole task are the user's, and those hold: they are run when the parts are put together.
    if (current.parentId && this.failedLastTime(current.id, runId, failed.name) && this.hasReviewer(current, runId)) return true;
    // A gate the task never named ran because the report said it passes: the author is told that was why.
    const said = store.getRun(this.db, runId)?.claimedFromProse?.includes(failed.name) ? `Your report said the gate "${failed.name}" passes, so the engine ran it. ` : '';
    this.sendBackForGate(current, failed, said);
    return false;
  }

  /** True when the piece of work before this one, on the same task, failed the same gate. */
  private failedLastTime(taskId: string, runId: string, gate: string): boolean {
    const work = store.runsOf(this.db, taskId).filter(authored);
    // The last time the gates ran: a run in between that ended before they did (a question, a crash, a restart) says nothing about them.
    const before = work.slice(0, Math.max(0, work.findIndex((run) => run.id === runId))).findLast((run) => run.gateResults.length > 0);
    return before?.gateResults.some((result) => result.name === gate && result.exitCode !== 0) ?? false;
  }

  private hasReviewer(task: Task, runId: string): boolean {
    const run = store.getRun(this.db, runId);
    const team = store.getTeam(this.db, task.teamId);
    const reviewerId = run && team ? reviewerFor(task, team, run.employeeId, store.allEmployees(this.db)) : null;
    const reviewer = reviewerId ? store.getEmployee(this.db, reviewerId) : undefined;
    return reviewer !== undefined && !reviewer.fired;
  }

  private sendBackForGate(task: Task, failed: GateResult, why = '', owner?: OwnerAsked): void {
    this.sendBack(
      task,
      `${why}The engine ran the gates on your work and "${failed.name}" failed (exit ${failed.exitCode}):\n\`\`\`\n${failed.output.trim().slice(-3000) || '(no output)'}\n\`\`\`\nFix it, then call mcp__engine__report_done again.${
        task.parentId
          ? `\nIf it fails only because of files this sub-task does not own (it owns ${task.ownership.join(', ') || 'everything in its folder'}), do not touch those files and do not ask about it: call mcp__engine__report_done again and say in your summary what the gate needs that is not yours. Your lead decides from there.`
          : ''
      }`,
      `"${task.title}" failed its gate "${failed.name}"`,
      true,
      owner,
    );
  }

  /** Sends work back to its author: the same session resumes with the notes. Bounded: past the team's rounds it is a card. */
  private sendBack(task: Task, firstTurn: string, what: string, acceptable = true, owner?: OwnerAsked): void {
    const team = store.getTeam(this.db, task.teamId)!;
    const author = store.runsOf(this.db, task.id).filter(authored).at(-1);
    const rounds = task.reviewRounds + 1;
    // A design sent back is a new design: every lead reviews it again.
    const reset = (current: Task): Task => (current.meeting ? { ...current, meeting: { ...current.meeting, approvedBy: [] } } : current);
    this.change((tx, now) => {
      if (task.meeting && task.meeting.approvedBy.length > 0) tx.emit({ kind: 'task_changed', task: { ...reset(store.getTask(this.db, task.id)!), updatedAt: now.toISOString() }, cause: 'edited' });
      if (!author || rounds > team.maxReviewRounds) {
        return void decisions.raise(tx, this.db, now, {
          taskId: task.id,
          runId: author?.id ?? null,
          employeeId: author?.employeeId ?? null,
          kind: 'review',
          // Work the engine could not commit is not on the branch: accepting it would land the branch without it and clear the folder away.
          text: `${what}, and it has already been sent back ${task.reviewRounds} time${task.reviewRounds === 1 ? '' : 's'}. ${acceptable ? 'Send it back once more, accept it as it is, or stop?' : 'Send it back once more, or stop? It cannot be accepted as it is: the work is not committed, so accepting would lose it.'}`,
          freeText: true,
          options: decisions.optionsFor(acceptable ? 'review' : 'briefing'),
          // What the author was to be told. "Send back" on this card sends it, whatever words go with the button.
          // Sent back by another team's lead: "Accept as it is" accepts what that lead was asked about, and no more.
          subject: { firstTurn, ...(owner ? { owner } : {}) },
          // Leads who cannot agree a design are the chief of staff's to settle, not the user's.
          ...(task.meeting ? { toChief: true } : {}),
        });
      }
      const counted: Task = reset({ ...store.getTask(this.db, task.id)!, reviewRounds: rounds });
      if (canTransition(counted, 'sent_back')) decisions.move(tx, counted, 'sent_back', now);
      else tx.emit({ kind: 'task_changed', task: { ...counted, updatedAt: now.toISOString() }, cause: 'edited' });
      tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, mode: author.mode === 'integrate' ? 'integrate' : 'work', employeeId: author.employeeId, reason: 'send_back', resumeSessionId: author.sessionId, firstTurn }, now) });
    });
  }

  /** The work is committed, owned and green. Someone other than its author reviews it; if there is nobody, the gates have decided. */
  private async workAccepted(run: Run, task: Task): Promise<void> {
    const team = store.getTeam(this.db, task.teamId)!;
    // A meeting's design is reviewed by every other lead in the meeting, one after another; anyone else's work by its reviewer.
    const next = task.meeting ? nextReviewer(this.db, task) : null;
    // What it changed in another team's folders goes to that team's lead first, one team after another; then to its own reviewer.
    const shared = await this.ownerToAsk(task, run.employeeId);
    const reviewerId = task.meeting ? (next?.lead.id ?? null) : shared ? shared.owner.lead.id : reviewerFor(task, team, run.employeeId, store.allEmployees(this.db));
    const reviewer = reviewerId ? store.getEmployee(this.db, reviewerId) : undefined;
    if (!reviewer || reviewer.fired) return this.finish(task.id);
    const site = this.site(task);
    const base = site ? this.baseOf(task, site.teamRepo) : null;
    // What the last review of this work found: this one checks each of those, not only the work as it now is.
    // Only the review just before this piece of work: findings an older review made were settled by the one after it.
    // Reviews of the work as it now is do not count: on a meeting another lead may have approved it already, and that settles nothing of what was found before.
    const runs = store.runsOf(this.db, task.id);
    const verdicts = runs.slice(0, Math.max(0, runs.findLastIndex(authored))).filter((earlier) => earlier.mode === 'review' && (earlier.reason === VERDICT.send_back || earlier.reason === VERDICT.approve));
    // What another team's lead found in its own folders is that team's to check again, and nobody else's; and what the
    // work's own reviewer found is not settled by such a lead's verdict in between. Each is shown the last verdict of
    // its own kind, and which kind a review was is written on it: who gave it says nothing (a lead in a meeting, or a
    // reviewer named on the task, may well lead a team that owns folders).
    const lastVerdict = verdicts.findLast((earlier) => (shared ? earlier.ownerReview?.teamId === shared.owner.team.id : !earlier.ownerReview));
    const before = lastVerdict?.reason === VERDICT.send_back && (lastVerdict.findings?.length ?? 0) > 0 ? lastVerdict : undefined;
    const parts = shared ? [] : this.partsOfTask(task.id).filter((child) => child.state === 'done');
    const nameOf = (id: string | null | undefined): string => (id && store.getEmployee(this.db, id)?.name) || 'someone';
    const material = {
      ...(next ? { meeting: reviewMaterial(this.db, task, next.team) } : {}),
      ...(shared ? { shared: { of: team.name, team: shared.owner.team.name, folders: shared.owner.folders, files: shared.files } } : {}),
      summary: run.summary,
      gateResults: run.gateResults,
      checks: run.checks,
      // Another team's lead is shown what changed in its folders, and no more.
      ...(site && base ? { diffStat: (await diffStat(site.folder, base, this.engines(site.repo), shared?.files)).text, patch: await patch(site.folder, base, PATCH_CAP, this.engines(site.repo), shared?.files) } : {}),
      ...(before ? { previous: { by: nameOf(before.employeeId), findings: before.findings! } } : {}),
      ...(parts.length > 0 ? { whole: { by: nameOf(run.employeeId), parts: parts.map((child) => ({ title: child.title, by: nameOf(store.runsOf(this.db, child.id).findLast(authored)?.employeeId ?? child.assigneeId) })) } } : {}),
    };
    const firstTurn = buildFirstTurn({ task, mode: 'review', team, repo: site?.repo ?? null, teammates: [], remainingUsd: 0, material });
    this.change((tx, now) => {
      // Whose review the work is in stays with the task while that review is open: what its verdict settles is read from there.
      const { ownerAsked: was, ...rest } = store.getTask(this.db, task.id)!;
      const current: Task = shared ? { ...rest, ownerAsked: { teamId: shared.owner.team.id, files: shared.files } } : rest;
      if (canTransition(current, 'reported_done')) decisions.move(tx, current, 'reported_done', now);
      else if (shared || was) tx.emit({ kind: 'task_changed', task: { ...current, updatedAt: now.toISOString() }, cause: 'edited' });
      tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, mode: 'review', employeeId: reviewer.id, reason: 'review', firstTurn }, now) });
    });
  }

  // ---------- finishing ----------

  /** A top-level task with a repository lands before it is done. Everything else is simply done. */
  /**
   * An approval takes effect once every gate it claims holds on the work as it is: the reviewer ran it itself, or the
   * engine did at the commit step. A gate nobody ran the engine runs now; one that fails sends the work back instead.
   */
  private async approved(review: Run, task: Task, claims: Claims, record: Partial<Run>): Promise<void> {
    const site = this.site(task);
    const author = store.runsOf(this.db, task.id).findLast(authored);
    // A gate that was not needed did not run: its result proves nothing about the work.
    const passing = (results: GateResult[] | undefined, name: string) => {
      const last = results?.findLast((result) => result.name === name);
      return last?.exitCode === 0 && !last.skipped;
    };
    // A gate only named in the notes, that the engine already ran on this work, is not run again: the engine's result stands
    // (a lead may approve knowing a gate fails for a reason outside this part).
    const ranAlready = (name: string) => author?.gateResults.some((result) => result.name === name) ?? false;
    const claimed = claims.gates.filter((name) => !(claims.fromProse.includes(name) && ranAlready(name)));
    const unproven = site ? claimed.filter((name) => !passing(store.getRun(this.db, review.id)?.askedGates, name) && !passing(author?.gateResults, name)) : [];
    if (site && unproven.length > 0) {
      const gates = this.gatesOf({ ...task, gates: [] }, site.repo, unproven);
      const tree = await treeOf(site.folder);
      const results = await this.host.gates
        .run(gates, site.folder, {
          ...this.waits(review.id, task),
          onFinish: (result) => this.change((tx) => tx.emit({ kind: 'gate_finished', runId: review.id, taskId: task.id, result: { ...result, ...(tree ? { tree } : {}) } })),
          limits: this.host.gateLimits(site.folder, site.team),
        })
        .finally(() => this.waitOver(review.id, task.id));
      await discardChanges(site.folder);
      const current = store.getTask(this.db, task.id);
      // Stopped while the gate ran: nothing more happens to it.
      if (!current || current.state === 'done' || current.state === 'failed') return;
      const failed = results.find((result) => result.exitCode !== 0);
      if (failed) {
        // Not an approval after all: what it claimed failed, and the work goes back. The review is recorded as that.
        this.verdicts.set(review.id, VERDICT.send_back);
        const run = store.getRun(this.db, review.id);
        if (run?.outcome === 'running') this.host.planRunEnd(review.id, 'done', VERDICT.send_back, record);
        else if (run) this.change((tx) => tx.emit({ kind: 'run_ended', run: { ...run, reason: VERDICT.send_back }, teamId: task.teamId }));
        // Still the review of another team's lead, if it was one: accepting the work over this gate settles that team's folders, not the whole.
        return this.sendBackForGate(current, failed, claims.fromProse.includes(failed.name) ? `The review said the gate "${failed.name}" passes, so the engine ran it. ` : '', current.ownerAsked);
      }
    }
    const current = store.getTask(this.db, task.id);
    if (current?.meeting) return this.meetingApproved(review, current);
    if (current && (await this.ownerApproved(current, current.ownerAsked, review.employeeId))) return;
    return this.finish(task.id);
  }

  /** One lead approved the design for its team. The next lead reviews it; when none is left, it lands. */
  private async meetingApproved(review: Run, task: Task): Promise<void> {
    if (task.state === 'done' || task.state === 'failed') return;
    const approved = withApproval(this.db, task, review.employeeId);
    this.change((tx, now) => tx.emit({ kind: 'task_changed', task: { ...approved, updatedAt: now.toISOString() }, cause: 'edited' }));
    const author = store.runsOf(this.db, task.id).findLast(authored);
    if (author && nextReviewer(this.db, approved)) return this.workAccepted(author, store.getTask(this.db, task.id)!);
    return this.finish(task.id);
  }

  async finish(taskId: string): Promise<void> {
    const task = store.getTask(this.db, taskId);
    if (!task || task.state === 'done' || task.state === 'failed') return;
    if (this.site(task) && task.parentId === null) return this.land(task);
    return this.complete(taskId);
  }

  /** The verdict of the review that came after a task's last piece of work, and who gave it. Null when there was none. */
  private lastReview(taskId: string): { verdict: string | null; by: string } | null {
    const runs = store.runsOf(this.db, taskId);
    const review = runs.slice(runs.findLastIndex(authored) + 1).findLast((run) => run.mode === 'review');
    if (!review) return null;
    // Its run may still be closing (the approval is what brought us here), so the verdict is not on it yet.
    const verdict = this.verdicts.get(review.id) ?? (review.outcome === 'done' ? review.reason : null);
    return { verdict, by: store.getEmployee(this.db, review.employeeId)?.name ?? 'the reviewer' };
  }

  /** What the last review of this work found and marked blocking, when that review did not approve: these are still open. */
  openFindings(taskId: string): { by: string; findings: Finding[] } | null {
    // The last review that approved or found something. Work done since does not clear what it found: only a review does.
    const runs = store.runsOf(this.db, taskId);
    // On a meeting several leads review the same design: what one of them found stays open though another approved after it.
    const sinceWork = store.getTask(this.db, taskId)?.meeting ? runs.slice(runs.findLastIndex(authored) + 1).findLast((run) => run.mode === 'review' && run.reason !== VERDICT.approve && (run.findings ?? []).some((finding) => finding.severity === 'blocking')) : undefined;
    const review = sinceWork ?? runs.findLast((run) => run.mode === 'review' && (run.reason === VERDICT.approve || (run.findings?.length ?? 0) > 0));
    const blocking = review && review.reason !== VERDICT.approve ? (review.findings ?? []).filter((finding) => finding.severity === 'blocking') : [];
    return review && blocking.length > 0 ? { by: store.getEmployee(this.db, review.employeeId)?.name ?? 'the reviewer', findings: blocking } : null;
  }

  /** In words for a merge card: who approved this work, or that nobody did. Only an approval counts as one. */
  private standing(task: Task, green: string, gateCount: number): string {
    if (task.meeting) {
      const by = task.meeting.approvedBy.map((id) => store.getEmployee(this.db, store.getTeam(this.db, id)?.leadId ?? '')?.name).filter(Boolean);
      return nextReviewer(this.db, task) === null && by.length > 0 ? `agreed by ${by.join(' and ')}, ${green}` : `the leads did not all agree and it was accepted as it is, ${green}`;
    }
    const parts = this.partsOfTask(task.id).filter((child) => child.state === 'done');
    if (parts.length > 0) {
      const approved = parts.filter((child) => this.lastReview(child.id)?.verdict === VERDICT.approve).length;
      const each = approved < parts.length ? `${approved} of its ${parts.length} sub-tasks were approved by a reviewer` : parts.length === 1 ? 'its one sub-task was approved by a reviewer' : `its ${parts.length} sub-tasks were each approved by a reviewer`;
      const whole = this.lastReview(task.id);
      if (whole?.verdict === VERDICT.approve) return `${each} and the whole by ${whole.by}, ${green}`;
      if (whole) return `${each}, ${whole.by} ${whole.verdict === VERDICT.send_back ? 'sent the whole back' : 'could not decide on the whole'} and it was accepted as it is, ${green}`;
      return `${each}, nobody reviewed how they were put together, ${green}`;
    }
    const review = this.lastReview(task.id);
    if (review?.verdict === VERDICT.approve) return `approved by ${review.by}, ${green}`;
    if (review?.verdict === VERDICT.send_back) return `${review.by} sent it back and it was accepted as it is, ${green}`;
    if (review?.verdict === VERDICT.escalate) return `${review.by} could not decide and it was accepted as it is, ${green}`;
    return gateCount === 0 ? 'nobody reviewed it and no gate checked it' : `nobody reviewed it, ${green}`;
  }

  /** A merge card over a branch that changes nothing asks about nothing: it is closed and its task is done. */
  async settleEmptyMerge(card: Decision): Promise<void> {
    const task = card.taskId ? store.getTask(this.db, card.taskId) : undefined;
    if (!task || task.state !== 'blocked' || !this.site(task) || !task.folder || !fs.existsSync(task.folder)) return;
    const changed = await this.changed(task).catch(() => null); // a folder that cannot be read is left for the user
    if (changed === null || changed.length > 0) return;
    this.change((tx, now) => {
      decisions.close(tx, card, now);
      const current = store.getTask(this.db, task.id)!;
      if (canTransition(current, 'unblock')) decisions.move(tx, current, 'unblock', now);
    });
    await this.complete(task.id);
  }

  /** Lands the task's branch on a target, or asks. Without a merge target every merge is the user's decision. */
  async land(task: Task, onto?: string): Promise<void> {
    const site = this.site(task)!;
    // Nothing to land: the task changed no file (a question answered, a look that found nothing to change). It is
    // done, and what was reported is its result. Nobody is asked to merge nothing.
    if ((await this.changed(task)).length === 0) return this.complete(task.id);
    const target = onto ?? site.teamRepo.mergeTarget;
    const lastRun = store.runsOf(this.db, task.id).filter(authored).at(-1);
    const ask = (text: string, to: string) =>
      this.change((tx, now) => decisions.raise(tx, this.db, now, { taskId: task.id, runId: lastRun?.id ?? null, employeeId: lastRun?.employeeId ?? null, kind: 'merge', text, options: decisions.optionsFor('merge'), subject: { target: to } }));
    if (!target) {
      const gates = lastRun?.gateResults ?? [];
      // A gate that was not needed did not run: it is named apart, and is no part of what makes the work green.
      const ran = gates.filter((g) => !g.skipped);
      const unneeded = gates.filter((g) => g.skipped).map((g) => g.name);
      const green =
        gates.length === 0
          ? 'no gates'
          : ran.length === 0
            ? `no gate needed (${unneeded.join(', ')})`
            : ran.every((g) => g.exitCode === 0)
              ? `gates green (${ran.map((g) => g.name).join(', ')}${unneeded.length > 0 ? `; not needed: ${unneeded.join(', ')}` : ''})`
              : 'gates NOT green';
      // The card says how much stands behind the work, so Merge is never pressed on something nobody looked at without knowing it.
      const checked = this.standing(task, green, ran.length);
      // And what stands behind it, from what the engine verified only.
      const line = lastRun ? checkedLine(lastRun) : null;
      return ask(`Merge "${task.title}" into ${site.teamRepo.baseBranch}? ${checked[0]!.toUpperCase()}${checked.slice(1)}; the diff is ${lastRun?.diffLines ?? 0} lines. Merging there is outside the team's limits.${line ? ` ${line}.` : ''}`, site.teamRepo.baseBranch);
    }
    let failedGate: GateResult | undefined;
    // The target moved, and the branch now holds both. A gate that names its folders is run again only where the two
    // meet: both this work and what came in changed something there. Where only this work did, the gate passed on
    // exactly that at the report; where only the other did, this work brings nothing new. A gate that names no
    // folders checks everything, and so does every gate when git cannot say what each side changed.
    const recheck = async (sides: Sides) => {
      const again = this.gatesOf(task, site.repo).filter((gate) => !sides || !gate.paths?.length || (touches(sides.ours, gate.paths) && touches(sides.theirs, gate.paths)));
      const results = await this.host.gates.run(again, site.folder, { limits: this.host.gateLimits(site.folder, site.team) });
      await discardChanges(site.folder);
      failedGate = results.find((r) => r.exitCode !== 0);
      return failedGate === undefined;
    };
    await this.writeRecord(task);
    for (let attempt = 0; attempt < 3; attempt++) {
      const landing = await landOn(site.repo.path, site.folder, task.branch!, target, ENGINE, recheck);
      switch (landing.result) {
        case 'landed': {
          this.change((tx, now) => tx.emit({ kind: 'task_changed', task: { ...store.getTask(this.db, task.id)!, mergedInto: target, landed: { over: landing.over, tip: landing.tip }, updatedAt: now.toISOString() }, cause: 'edited' }));
          // A contract version landed with it: the contract is carried to the other teams' branches while the folder is still there,
          // and once the task is done whoever was built on an older version is told.
          const carried = await this.carryContract(task, site, target, landing).catch(() => null);
          // Or it brought the contract here from another team's branch, with no version of its own: what is on that branch is on this one now.
          const brought = carried ? null : await this.broughtContract(site, target, landing).catch(() => null);
          await this.complete(task.id);
          if (carried) this.tellContract(store.getTask(this.db, task.id)!, site.repo, target, carried, lastRun?.employeeId ?? task.createdBy);
          if (brought) this.tellBrought(store.getTask(this.db, task.id)!, site.repo, target, brought, lastRun?.employeeId ?? task.createdBy);
          return;
        }
        case 'checkout_dirty':
          return ask(`"${task.title}" is ready to merge into ${target}, but your checkout at ${landing.where} has uncommitted changes on that branch, so the engine did not touch it. Merge once it is clean, or keep the branch.`, target);
        case 'gates_failed':
          return this.sendBackForGate(store.getTask(this.db, task.id)!, failedGate!);
        case 'conflict': {
          // The target moved and conflicts with this work. The merge is left in the folder for the author to resolve.
          const firstTurn = buildFirstTurn({ task, mode: 'integrate', team: site.team, repo: site.repo, teammates: [], remainingUsd: 0, material: { mergeState: `- ${target} moved while this task was worked on. The engine merged it into your branch: CONFLICT in ${landing.conflicts.join(', ')}. The conflict markers are in those files; resolve them.` } });
          const who = lastRun?.employeeId ?? site.team.leadId;
          if (!who) return ask(`"${task.title}" conflicts with ${target} in ${landing.conflicts.join(', ')}, and there is nobody to resolve it.`, target);
          return this.change((tx, now) => {
            const current = store.getTask(this.db, task.id)!;
            if (canTransition(current, 'sent_back')) decisions.move(tx, current, 'sent_back', now);
            tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: task.id, mode: 'integrate', employeeId: who, reason: 'integrate', firstTurn }, now) });
          });
        }
        case 'target_moved':
          continue; // Someone else landed first: take their work in and try again.
      }
    }
    throw new Error(`${target} kept moving while "${task.title}" tried to land on it`);
  }

  /**
   * The contract versions this landing brought, carried to every other branch a team of the repository lands on. Null
   * when the task and its finished parts hold no version, or the landing changed nothing in the contract's files: a
   * version that was handed out and never used has not landed. Each branch with what became of it there.
   */
  private async carryContract(task: Task, site: { repo: Repo; folder: string }, target: string, landing: { over: string; tip: string }): Promise<{ version: string; ids: string[]; branches: Map<string, Carried> } | null> {
    const paths = this.contractPaths(site.repo);
    if (paths.length === 0) return null;
    // Held by the task itself, or by a part of it that was done: a part that was stopped or dropped changed nothing.
    const holders = new Set([task.id, ...store.listTasks(this.db, { parentId: task.id }).filter((part) => part.state === 'done' && !part.dropped).map((part) => part.id)]);
    const brought = store.contractVersions(this.db, site.repo.id).filter((version) => version.taskId && holders.has(version.taskId) && version.landedAt === undefined);
    if (brought.length === 0) return null;
    const at = async (commit: string, file: string): Promise<string> => (await git(site.folder, ['ls-tree', commit, '--', file])).out.trim().split('\t')[0] ?? '';
    let changed = false;
    for (const file of paths) if ((await at(landing.over, file)) !== (await at(landing.tip, file))) changed = true;
    if (!changed) return null;
    const version = brought.map((one) => one.version).reduce((highest, one) => (compareVersions(one, highest) > 0 ? one : highest));
    const others = new Set(store.allTeams(this.db).flatMap((team) => team.repos.filter((entry) => entry.repoId === site.repo.id && entry.mergeTarget && entry.mergeTarget !== target).map((entry) => entry.mergeTarget!)));
    const branches = new Map<string, Carried>();
    for (const branch of others) {
      let result: Carried = 'moved';
      // Someone else may land on that branch in the same moment: tried again, as a landing is.
      for (let attempt = 0; attempt < 3 && result === 'moved'; attempt++) {
        result = await carryPaths({ repoPath: site.repo.path, dir: site.folder, from: landing.tip, was: landing.over, branch, paths, message: `Contract ${version}, from ${target}`, engine: ENGINE }).catch((): Carried => 'moved');
      }
      if (result !== 'absent') branches.set(branch, result);
    }
    return { version, ids: brought.map((one) => one.id), branches };
  }

  private contractPaths(repo: Repo): string[] {
    return (repo.contract?.paths ?? []).map((entry) => entry.replace(/\/\*{1,2}$/, '').replace(/\/+$/, ''));
  }

  /** The branches the other teams of a repository land on: not the one this team starts from, nor the one it lands on. */
  private otherLandings(repo: Repo, mine: { baseBranch: string; mergeTarget?: string | null | undefined }, target?: string): string[] {
    const own = new Set([mine.baseBranch, mine.mergeTarget, target]);
    const all = store.allTeams(this.db).flatMap((team) => team.repos.filter((entry) => entry.repoId === repo.id).map((entry) => entry.mergeTarget ?? entry.baseBranch));
    return [...new Set(all)].filter((branch) => !own.has(branch)).sort();
  }

  /**
   * A landing that held no version and left the contract's files on its branch exactly as another team's branch has
   * them: that branch, and the landed versions written down as being there and not yet here. Null when the landing
   * changed nothing in the contract, or nothing is written down that this branch did not already have.
   */
  private async broughtContract(site: { repo: Repo; folder: string; teamRepo: TeamRepo }, target: string, landing: { over: string; tip: string }): Promise<{ from: string; ids: string[]; version: string } | null> {
    const paths = this.contractPaths(site.repo);
    if (paths.length === 0) return null;
    const at = async (commit: string, file: string): Promise<string> => (await git(site.folder, ['ls-tree', commit, '--', file])).out.trim().split('\t')[0] ?? '';
    let changed = false;
    for (const file of paths) if ((await at(landing.over, file)) !== (await at(landing.tip, file))) changed = true;
    if (!changed) return null;
    const from = await sameOn(site.folder, landing.tip, this.otherLandings(site.repo, site.teamRepo, target), paths);
    if (!from) return null;
    const there = store.contractVersions(this.db, site.repo.id).filter((version) => version.landedAt !== undefined && (version.on ?? []).includes(from) && !(version.on ?? []).includes(target));
    if (there.length === 0) return null;
    return { from, ids: there.map((one) => one.id), version: there.map((one) => one.version).reduce((highest, one) => (compareVersions(one, highest) > 0 ? one : highest)) };
  }

  /** Written down: those versions are on this branch too. The open tickets that land there and were built on an older one are told. */
  private tellBrought(landed: Task, repo: Repo, target: string, brought: { from: string; ids: string[]; version: string }, fromId: string): void {
    const family = familyOf(this.db, landed);
    this.change((tx, now) => {
      for (const one of store.contractVersions(this.db, repo.id).filter((issued) => brought.ids.includes(issued.id))) tx.emit({ kind: 'contract_version_issued', issued: { ...one, on: [...new Set([...(one.on ?? []), target])] } });
      for (const task of openWork(this.db).filter((open) => open.repoId === repo.id && !family.has(open.id) && landingBranch(this.db, open) === target && movedFor(this.db, open).contract)) {
        tellTicket(tx, this.db, now, task, fromId, `contract ${brought.version} is on ${target} now: "${landed.title}" brought it from ${brought.from}.`);
      }
    });
  }

  /**
   * A contract change has landed. It is written down, with the branches that have it; every open ticket of the
   * repository made before it is told; and for a branch it could not be carried to, a card asks whether the engine may
   * overwrite what is there.
   */
  private tellContract(landed: Task, repo: Repo, target: string, carried: { version: string; ids: string[]; branches: Map<string, Carried> }, fromId: string): void {
    const family = familyOf(this.db, landed);
    const there = (result: Carried | undefined): boolean => result === 'carried' || result === 'same';
    const on = [target, ...[...carried.branches].filter(([, result]) => there(result)).map(([branch]) => branch)];
    this.change((tx, now) => {
      for (const version of store.contractVersions(this.db, repo.id).filter((one) => carried.ids.includes(one.id))) tx.emit({ kind: 'contract_version_issued', issued: { ...version, landedAt: now.toISOString(), on } });
      for (const task of openWork(this.db).filter((open) => open.repoId === repo.id && !family.has(open.id))) {
        const moved = movedFor(this.db, task).contract;
        if (!moved) continue;
        const branch = landingBranch(this.db, task) ?? target;
        const where = branch === target ? '' : on.includes(branch) ? `, and the engine carried it to ${branch}` : `; it is not on ${branch} yet`;
        tellTicket(tx, this.db, now, task, fromId, `the contract is now ${moved.to} (this ticket was made at ${moved.from}). ${moved.changes.join(' ')} It landed on ${target}${where}. Check whether your work depends on what changed.`);
      }
      for (const [branch, result] of carried.branches) {
        if (there(result)) continue;
        const why =
          result === 'not_in_step'
            ? `the contract there is not what it was on ${target} before this change, so carrying it would overwrite something nobody has looked at`
            : result === 'checkout_dirty'
              ? 'that branch is checked out with changes that are not committed'
              : 'the branch kept moving while the engine wrote to it';
        // Nobody copies contract files by hand: whoever decides says whether the engine may put the landed contract there.
        // It hangs on no task: the one that landed is over, and an answer to a card on a finished task changes nothing.
        decisions.raise(tx, this.db, now, {
          taskId: null,
          kind: 'question',
          text: `Contract ${carried.version} landed on ${target}, and the engine did not carry it to ${branch}: ${why}. Overwrite ${this.contractPaths(repo).join(', ')} on ${branch} with what is on ${target}, or leave it?`,
          options: [
            { id: 'overwrite', label: 'Overwrite it', effect: 'carry', params: { repoId: repo.id, from: target, to: branch, version: carried.version, ids: carried.ids } },
            { id: 'leave', label: 'Leave it', effect: 'wait' },
          ],
          subject: { key: `carry:${repo.id}:${carried.version}:${branch}` },
        });
      }
    });
  }

  /** On the word of whoever decides: the contract as it is on one branch is put on another, whatever is there. */
  private async forceCarry(card: Decision): Promise<void> {
    const params = card.options.find((option) => option.effect === 'carry')?.params ?? {};
    const repo = typeof params.repoId === 'string' ? store.getRepo(this.db, params.repoId) : undefined;
    const { from, to, version } = params as { from?: string; to?: string; version?: string };
    if (!repo || !from || !to || !version) return;
    const dir = path.join(this.host.paths.folders, `carry-${card.id}`);
    let result: Carried = 'moved';
    try {
      if (fs.existsSync(dir)) await removeFolder(dir);
      await createFolder({ repoPath: repo.path, dir, branch: `carry/${card.id}`, startPoint: from });
      const tip = await must(dir, ['rev-parse', 'HEAD']);
      for (let attempt = 0; attempt < 3 && result === 'moved'; attempt++) {
        result = await carryPaths({ repoPath: repo.path, dir, from: tip, was: tip, branch: to, paths: this.contractPaths(repo), message: `Contract ${version}, from ${from}`, engine: ENGINE, force: true }).catch((): Carried => 'moved');
      }
    } finally {
      await removeFolder(dir).catch(() => undefined);
    }
    const ids = Array.isArray(params.ids) ? (params.ids as string[]) : [];
    this.change((tx, now) => {
      if (result === 'carried' || result === 'same') {
        // It is there now: written down, and the open tickets that land there are told.
        for (const one of store.contractVersions(this.db, repo.id).filter((issued) => ids.includes(issued.id))) tx.emit({ kind: 'contract_version_issued', issued: { ...one, on: [...new Set([...(one.on ?? []), to])] } });
        for (const task of openWork(this.db).filter((open) => open.repoId === repo.id && landingBranch(this.db, open) === to && movedFor(this.db, open).contract)) {
          tellTicket(tx, this.db, now, task, card.answer?.by ?? 'user', `contract ${version} is on ${to} now: the engine carried it from ${from}.`);
        }
        return;
      }
      decisions.raise(tx, this.db, now, {
        taskId: null,
        kind: 'question',
        text: `The engine could not put contract ${version} on ${to}: ${result === 'checkout_dirty' ? 'that branch is checked out with changes that are not committed' : 'the branch kept moving while the engine wrote to it'}. Try again, or leave it?`,
        options: [
          { id: 'overwrite', label: 'Try again', effect: 'carry', params },
          { id: 'leave', label: 'Leave it', effect: 'wait' },
        ],
        subject: { key: `carry:${repo.id}:${version}:${to}:again` },
      });
    });
  }

  /** Marks the task done, clears its folder, and tells its parent. */
  async complete(taskId: string, patch: Partial<Task> = {}): Promise<void> {
    const task = store.getTask(this.db, taskId);
    if (!task || task.state === 'done' || task.state === 'failed') return;
    const event = canTransition(task, 'approved') ? 'approved' : 'complete';
    if (!canTransition(task, event)) return;
    const site = this.site(task);
    // A repository task's work lives on in its published branch. A task without one keeps its folder: that is its result.
    if (site && task.folder) await removeFolder(task.folder);
    this.change((tx, now) => {
      const done = decisions.move(tx, store.getTask(this.db, taskId)!, event, now, { ...patch, ...(site ? { folder: null } : {}) });
      // A meeting's design is settled: its decisions go on record, its tickets are made, and the user is told.
      if (done.meeting) settleMeeting(tx, this.db, now, done);
    });
    if (task.parentId) this.checkParent(task.parentId);
  }

  /** When the last child of a task is finished, its lead integrates. If one was stopped, the user decides. */
  checkParent(parentId: string): void {
    const parent = store.getTask(this.db, parentId);
    if (!parent || parent.state !== 'running') return;
    const children = store.listTasks(this.db, { parentId });
    if (children.length === 0 || children.some((c) => c.state !== 'done' && c.state !== 'failed')) return;
    if (store.requestsOf(this.db, parentId).length > 0 || store.liveRuns(this.db).some((r) => r.taskId === parentId)) return;
    const team = store.getTeam(this.db, parent.teamId)!;
    const leadId = team.leadId ?? store.runsOf(this.db, parentId).find((r) => r.mode === 'brief')?.employeeId;
    const failed = children.filter((c) => c.state === 'failed');
    this.change((tx, now) => {
      if (!leadId) return void decisions.raise(tx, this.db, now, { taskId: parentId, kind: 'staffing', text: decisions.staffingText(parent, 'no_lead'), options: decisions.optionsFor('staffing') });
      if (failed.length === 0) return void tx.emit({ kind: 'run_requested', request: store.newRequest({ taskId: parentId, mode: 'integrate', employeeId: leadId, reason: 'integrate' }, now) });
      decisions.raise(tx, this.db, now, {
        taskId: parentId,
        kind: 'question',
        text: `${failed.length} of the ${children.length} sub-tasks of "${parent.title}" did not finish: ${failed.map((c) => `"${c.title}"`).join(', ')}. Integrate what was finished, or stop the whole task?`,
        options: [{ id: 'integrate', label: 'Integrate the rest', effect: 'recheck', params: { mode: 'integrate', employeeId: leadId } }, { id: 'stop', label: 'Stop it', effect: 'stop_task' }],
      });
    });
  }

  // ---------- after the user answers a card ----------

  afterAnswer(answered: decisions.Answered): void {
    const { decision, effect } = answered;
    // A card about a branch, not a task: the engine carries the contract there on the word.
    if (effect === 'carry') return this.host.engineWork(`carry:${decision.id}`, () => this.forceCarry(decision));
    const task = decision.taskId ? store.getTask(this.db, decision.taskId) : undefined;
    if (!task) return;
    switch (effect) {
      case 'merge':
        return this.host.engineWork(task.id, () => this.land(task, typeof decision.subject?.target === 'string' ? decision.subject.target : undefined));
      case 'complete': // Keep the branch: done, unmerged.
        return this.host.engineWork(task.id, () => this.complete(task.id));
      case 'accept':
        if (decision.kind !== 'ownership')
          return this.host.engineWork(task.id, async () => {
            // Accepted over the review of another team's lead: that settles what the work changes in that team's
            // folders, and no more. Whoever reviews the work next is asked, and when nobody is left it lands.
            const owner = OwnerAsked.safeParse(decision.subject?.owner);
            const current = store.getTask(this.db, task.id);
            if (owner.success && current && (await this.ownerApproved(current, owner.data, null))) return;
            return this.finish(task.id);
          });
        // The stray files are accepted: carry on from where the check stopped.
        return this.host.engineWork(task.id, async () => {
          const run = decision.runId ? store.getRun(this.db, decision.runId) : undefined;
          if (!run) return;
          if (run.mode === 'integrate') return this.integrated(run, task, false);
          // What was accepted is the files outside the ticket's own. The engine's folder and the contract's version are other questions, asked now.
          if (!(await this.recordFilesHold(task, await this.changed(task)))) return;
          if (!(await this.contractHolds(task))) return;
          if (!(await this.gatesPass(run.id, task))) return;
          return this.workAccepted(store.getRun(this.db, run.id)!, store.getTask(this.db, task.id)!);
        });
      case 'stop_task':
        if (task.parentId) this.checkParent(task.parentId);
        return;
      default:
        return;
    }
  }
}
