/**
 * Shared ground: folders of the repository that are another team's. A task may change a file there where it has to,
 * and that team's lead reviews the change before the work lands. Nobody is asked on a card.
 */
import type { Db } from '../db/open.ts';
import * as store from '../db/store.ts';
import { nearness, owns } from '../git/ownership.ts';
import type { Employee, Task, Team } from '../shared/types.ts';

/** A team other than the task's own that names folders of its own in the task's repository, and has a lead to ask. */
export type Owner = { team: Team; lead: Employee; folders: string[] };

/** A file that is not there, among what a lead approved: taking it away was the change. */
export const GONE = 'gone';

export function ownersAmong(teams: { team: Team; lead: Employee | null }[], task: Pick<Task, 'teamId' | 'repoId'>): Owner[] {
  return teams.flatMap(({ team, lead }) => {
    if (team.id === task.teamId || team.removed || !lead || lead.fired) return [];
    const folders = team.repos.find((entry) => entry.repoId === task.repoId)?.owns ?? [];
    return folders.length > 0 ? [{ team, lead, folders }] : [];
  });
}

export function otherOwners(db: Db, task: Pick<Task, 'teamId' | 'repoId'>): Owner[] {
  const staff = store.allEmployees(db);
  return ownersAmong(
    store.allTeams(db).map((team) => ({ team, lead: staff.find((employee) => employee.id === team.leadId) ?? null })),
    task,
  );
}

/** The folders the task's own team names in the task's repository. */
export function ownFolders(db: Db, task: Pick<Task, 'teamId' | 'repoId'>): string[] {
  return store.getTeam(db, task.teamId)?.repos.find((entry) => entry.repoId === task.repoId)?.owns ?? [];
}

/**
 * Whose a file is. Where one team's folder lies inside another's, the one that names the file most closely; a file the
 * task's own team names at least as closely is nobody else's. Null: no other team's.
 */
export function ownerOf(owners: Owner[], own: string[], file: string): Owner | null {
  let best: Owner | null = null;
  let closest = nearness(own, file);
  for (const owner of owners) {
    const near = nearness(owner.folders, file);
    if (near > closest) [best, closest] = [owner, near];
  }
  return best;
}

/** For whoever works on the task: the other teams' folders it may have to reach into, that are not inside what it owns anyway. */
export function elsewhere(owners: Owner[], task: Pick<Task, 'ownership'>): { team: string; lead: string; folders: string[] }[] {
  if (task.ownership.length === 0) return []; // it owns everything: nothing it changes is looked at as another team's
  return owners.flatMap((owner) => {
    const folders = owner.folders.filter((folder) => !owns(task.ownership, folder));
    return folders.length > 0 ? [{ team: owner.team.name, lead: owner.lead.name, folders }] : [];
  });
}
