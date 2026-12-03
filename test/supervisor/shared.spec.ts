import { describe, expect, it } from 'vitest';
import { elsewhere, ownerOf, ownersAmong, type Owner } from '../../src/supervisor/shared.ts';
import { employee, team } from '../helpers.ts';

const on = { repoId: 'repo1', baseBranch: 'track', mergeTarget: 'track' };
const lead = (id: string, teamId: string) => employee({ id, teamId, name: id });
const core = team({ id: 'core', name: 'Core', leadId: 'corepm', repos: [{ ...on, owns: ['backend', 'infra/'] }] });
const gov = team({ id: 'gov', name: 'Government', leadId: 'govpm', repos: [{ ...on, owns: ['backend/government', 'ios/Government'] }] });
const news = team({ id: 'news', name: 'News', leadId: 'newspm', repos: [{ ...on, owns: ['backend/news'] }] });
const all = [
  { team: core, lead: lead('corepm', 'core') },
  { team: gov, lead: lead('govpm', 'gov') },
  { team: news, lead: lead('newspm', 'news') },
];
const task = { teamId: 'gov', repoId: 'repo1' };
const whose = (owners: Owner[], own: string[], file: string) => ownerOf(owners, own, file)?.team.id ?? null;

describe('whose a folder is', () => {
  it('finds the other teams that name folders in the task\'s repository and have a lead to ask', () => {
    expect(ownersAmong(all, task).map((owner) => owner.team.id)).toEqual(['core', 'news']);
    // No lead, a lead who was let go, a team that was removed, a team with no folders named, a team in another repository: none can be asked.
    const none = [
      { team: { ...core, leadId: null }, lead: null },
      { team: news, lead: { ...lead('newspm', 'news'), fired: true } },
      { team: { ...core, id: 'gone', removed: true }, lead: lead('x', 'gone') },
      { team: team({ id: 'plain', leadId: 'p', repos: [on] }), lead: lead('p', 'plain') },
      { team: team({ id: 'far', leadId: 'f', repos: [{ ...on, repoId: 'other', owns: ['backend'] }] }), lead: lead('f', 'far') },
    ];
    expect(ownersAmong(none, task)).toEqual([]);
  });

  it('gives a file to the team that names it most closely, and to nobody when the task\'s own team does', () => {
    const owners = ownersAmong(all, task);
    const own = gov.repos[0]!.owns!;
    expect(whose(owners, own, 'backend/router.rs')).toBe('core');
    expect(whose(owners, own, 'infra/deploy.yml')).toBe('core');
    // A folder inside another team's folder is the inner team's.
    expect(whose(owners, own, 'backend/news/feed.rs')).toBe('news');
    // The task's own team's folder lies inside Core's: its files are its own, also for a part that owns less of it.
    expect(whose(owners, own, 'backend/government/api.rs')).toBeNull();
    expect(whose(owners, own, 'README.md')).toBeNull();
    // A name that only begins like a folder is not in it.
    expect(whose(owners, own, 'backend-old/router.rs')).toBeNull();
  });

  it('names for a worker only the folders it does not own already', () => {
    const owners = ownersAmong(all, task);
    expect(elsewhere(owners, { ownership: ['backend/government', 'ios/Government'] })).toEqual([
      { team: 'Core', lead: 'corepm', folders: ['backend', 'infra/'] },
      { team: 'News', lead: 'newspm', folders: ['backend/news'] },
    ]);
    // A task of Core's owns the backend, and with it what lies inside: none of that is looked at as another team's.
    expect(elsewhere(ownersAmong(all, { teamId: 'core', repoId: 'repo1' }), { ownership: ['backend', 'infra'] })).toEqual([{ team: 'Government', lead: 'govpm', folders: ['ios/Government'] }]);
    // A task that owns everything is held to nothing.
    expect(elsewhere(owners, { ownership: [] })).toEqual([]);
  });
});
