import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { apply } from '../../src/db/apply.ts';
import { paths } from '../../src/db/dataDir.ts';
import { openDb } from '../../src/db/open.ts';
import * as store from '../../src/db/store.ts';
import type { SkillRef } from '../../src/runtime/skills.ts';
import { ADMIN_TOOLS } from '../../src/shared/adminTools.ts';
import { adminTool, companySetup } from '../../src/supervisor/admin.ts';
import { company, employee, gitIn, gitRepo, repo, T0, team, tempDir } from '../helpers.ts';

const skill = (id: string): SkillRef => ({ id, label: id, description: id, source: 'user', path: `/skills/${id}` });
const SKILLS = [skill('dataviz'), skill('user:rust-skills'), ...['swift', 'swiftui', 'testing'].map((name) => skill(`apple-skills:${name}`))];

/** A company with a Rust team (lead and one engineer) on a repository, and Neo on the Office team. */
function setup() {
  const dir = tempDir();
  const db = openDb(paths(dir).db);
  const repoPath = gitRepo(['track/rust', 'track/ios']);
  apply(db, (tx) => {
    tx.emit({ kind: 'company_changed', company: company({ chiefOfStaffId: 'neo', dailyCapUsd: 10, concurrency: 2 }) });
    tx.emit({ kind: 'repo_changed', repo: repo({ id: 'receipts', path: repoPath, gates: [] }) });
    tx.emit({ kind: 'team_changed', team: team({ id: 'office', name: 'Office', leadId: 'neo' }) });
    tx.emit({ kind: 'team_changed', team: team({ id: 'rust', name: 'Rust', leadId: 'rust-pm', dailyCapUsd: 8, repos: [{ repoId: 'receipts', baseBranch: 'track/rust', mergeTarget: null }] }) });
    for (const person of [employee({ id: 'neo', name: 'Neo', teamId: 'office' }), employee({ id: 'rust-pm', name: 'rust-pm', teamId: 'rust', model: 'claude-opus-5-5' }), employee({ id: 'api', name: 'api-engineer', teamId: 'rust', model: 'claude-sonnet-5-5', capabilities: ['read_files', 'run_commands', 'write_code'] })]) {
      tx.emit({ kind: 'employee_changed', employee: person });
    }
  });
  const ctx = { db, now: T0, paths: paths(dir), skills: SKILLS };
  const use = (name: string, input: object) => adminTool(ctx, name, input);
  return { db, ctx, use, repoPath };
}

describe("Morpheus's tools", () => {
  it('describes the whole setup: teams, people with their models, caps, rules, repositories and what can be given', () => {
    const { ctx } = setup();
    const text = companySetup(ctx);
    expect(text).toMatch(/Daily cap \$10, 2 runs at once/);
    expect(text).toMatch(/Rust \(led by rust-pm; \$8 a day; works in .* on track\/rust, merges by card\)/);
    expect(text).toMatch(/api-engineer: Sonnet 5\.5, the model's own effort; tools read files, run commands, write code/);
    expect(text).toMatch(/Skill sets: apple-skills \(3\)/);
    expect(text).toContain('Rules every employee gets:');
  });

  it('sets up a team and its people in plain words: a set of skills by its name, a model by its label', async () => {
    const { db, use } = setup();
    expect(await use('create_team', { name: 'iOS', purpose: 'Builds the app.', repo: 'receipts', baseBranch: 'track/ios', dailyCapUsd: 15, buildsWithXcode: true })).toMatch(/Created the team iOS/);
    const ios = store.allTeams(db).find((entry) => entry.name === 'iOS')!;
    expect(ios).toMatchObject({ dailyCapUsd: 15, selfManaged: false, repos: [{ repoId: 'receipts', baseBranch: 'track/ios', mergeTarget: null }] });
    expect(ios.sandboxWrite).toContain('~/Library/Developer/Xcode');
    expect(await use('hire', { team: 'ios', name: 'ios-pm', role: 'Leads iOS.', model: 'Opus 5.5', effort: 'high', lead: true, tools: ['read_files', 'run_commands', 'write_code'], skills: ['apple-skills'] })).toMatch(/Hired ios-pm on iOS/);
    const pm = store.allEmployees(db).find((person) => person.name === 'ios-pm')!;
    expect(pm).toMatchObject({ teamId: ios.id, model: 'claude-opus-5-5', effort: 'high', skills: ['apple-skills:swift', 'apple-skills:swiftui', 'apple-skills:testing'] });
    expect(store.getTeam(db, ios.id)!.leadId).toBe(pm.id);
    expect(await use('update_employee', { employee: 'IOS-PM', model: 'Fable 5.2', effort: null })).toMatch(/ios-pm: model Fable 5\.2, the model's own effort/);
    expect(store.getEmployee(db, pm.id)).toMatchObject({ model: 'claude-fable-5-2', effort: null });
    expect(await use('update_team', { team: 'iOS', dailyCapUsd: 20 })).toMatch(/iOS \(led by ios-pm; \$20 a day/);
  });

  it('changes the company: its cap, how many run at once, the rules, and a repository\'s gates', async () => {
    const { db, use, repoPath } = setup();
    expect(await use('update_company', { dailyCapUsd: 30, concurrency: 3 })).toMatch(/daily cap \$30 \(was \$10\).*3 runs at once \(was 2\)/);
    expect(await use('update_company', { addRule: '- Every report names the boards it built.' })).toMatch(/rules/);
    expect(store.getCompany(db)!.rules).toMatch(/Every report names the boards it built\.$/);
    expect(await use('set_gates', { repo: repoPath, gates: [{ name: 'ios-branch', command: 'bash ios/scripts/ci-test.sh', timeoutMinutes: 45, lock: 'xcode' }] })).toMatch(/ios-branch/);
    expect(store.getRepo(db, 'receipts')!.gates).toMatchObject([{ name: 'ios-branch', lock: 'xcode' }]);
  });

  it('gives a gate the folders it checks, says them in the setup, and refuses an entry that names none', async () => {
    const { db, use, repoPath } = setup();
    const full = { name: 'ios-full', command: 'bash ios/scripts/ci-test.sh', timeoutMinutes: 75, lock: 'xcode' };
    expect(await use('set_gates', { repo: repoPath, gates: [{ ...full, paths: ['ios', 'docs/contract'], byFiles: true }, { name: 'lint', command: 'npm run lint', timeoutMinutes: 5, lock: null }] })).toMatch(
      /ios-full \(75 min, lock xcode, checks ios, docs\/contract, by its files alone\); lint \(5 min\)/,
    );
    expect(store.getRepo(db, 'receipts')!.gates).toMatchObject([{ name: 'ios-full', paths: ['ios', 'docs/contract'], byFiles: true }, { name: 'lint' }]);
    expect(await use('company_setup', {})).toMatch(/ios-full \(`bash ios\/scripts\/ci-test\.sh`, 75 min, lock xcode, checks ios, docs\/contract, by its files alone\); lint \(`npm run lint`, 5 min\)/);
    // A pattern, a path from the root of the disk or one that climbs out names nothing the engine can hold work against.
    for (const bad of ['ios/**/*.swift', '/ios', '../ios', ' ']) {
      await expect(use('set_gates', { repo: repoPath, gates: [{ ...full, paths: [bad] }] })).rejects.toThrow(/The gate "ios-full" checks .* which names no folder or file of the repository/);
    }
    expect(store.getRepo(db, 'receipts')!.gates).toHaveLength(2);
  });

  it('says so when a gate is given a folder the repository does not have, where a misspelt name would have it never run', async () => {
    const { use, repoPath } = setup();
    const gate = { name: 'docs', command: 'true', timeoutMinutes: 5, lock: null };
    expect(await use('set_gates', { repo: repoPath, gates: [{ ...gate, paths: ['README.md'] }] })).not.toMatch(/has no/);
    expect(await use('set_gates', { repo: repoPath, gates: [{ ...gate, paths: ['README.md', 'dcos/'] }, { name: 'all', command: 'true', timeoutMinutes: 5, lock: null }] })).toMatch(
      /Gates of .*: docs \(5 min, checks README\.md, dcos\/?\); all \(5 min\)\. The repository has no "dcos" \(gate docs\), on the branch it is at or on any a team works from\. A gate is run only for work that changes something in the folders it names, so check the spelling; a folder that is still to be made is fine\./,
    );
  });

  it('refuses such a gate when a repository is registered with it too, where it would be taken and then never run', async () => {
    const { db, use } = setup();
    const second = gitRepo();
    const gate = { name: 'rust', command: 'cargo test', timeoutMinutes: 40, lock: null };
    await expect(use('add_repository', { path: second, gates: [{ ...gate, paths: ['backend/**/*.rs'] }] })).rejects.toThrow(/The gate "rust" checks "backend\/\*\*\/\*\.rs", which names no folder or file of the repository/);
    expect(store.allRepos(db).some((one) => one.path === second)).toBe(false);
    expect(await use('add_repository', { path: second, gates: [{ ...gate, paths: ['backend'] }] })).toMatch(/Registered/);
  });

  it('sets who decides cards first: the chief of staff on the user\'s behalf, or the user', async () => {
    const { db, use } = setup();
    expect(await use('company_setup', {})).toMatch(/Decisions come to the user\./);
    expect(await use('update_company', { decider: 'chief' })).toMatch(/decisions go to .* first \(were the user's\)/);
    expect(store.getCompany(db)!.decider).toBe('chief');
    expect(await use('company_setup', {})).toMatch(/Decisions go to .* first, who answers them for the user; money, tools, hiring and the machine stay with the user\./);
    expect(await use('update_company', { decider: 'chief' })).toMatch(/Nothing changed/);
    expect(await use('update_company', { decider: 'user' })).toMatch(/decisions come to the user \(went to .* first\)/);
  });

  it('can stop counting cost: nothing is stopped for it, and the setup no longer speaks of caps', async () => {
    const { db, ctx, use } = setup();
    expect(await use('update_company', { costs: 'off' })).toMatch(/cost is no longer counted: no cap stops work, and no spend is shown/);
    expect(store.getCompany(db)!.costs).toBe('off');
    const text = companySetup(ctx);
    expect(text).not.toMatch(/\$\d/);
    expect(text).toMatch(/Cost is not counted: nothing is stopped for it and it is not shown\./);
    expect(await use('update_company', { costs: 'on' })).toMatch(/cost is counted again/);
    expect(companySetup(ctx)).toMatch(/Daily cap \$10/);
  });

  it('removes a team and fires someone, and says who went', async () => {
    const { db, use } = setup();
    expect(await use('fire', { employee: 'api-engineer' })).toMatch(/Fired api-engineer/);
    expect(store.getEmployee(db, 'api')!.fired).toBe(true);
    expect(await use('remove_team', { team: 'Rust' })).toMatch(/Removed the team Rust.*rust-pm/);
    expect(store.allTeams(db).map((entry) => entry.name)).toEqual(['Office']);
  });

  it('refuses a field a tool does not take, by name and by where it is, and changes nothing: it was dropped without a word', async () => {
    const { db, use, repoPath } = setup();
    const gate = { name: 'rust', command: 'cargo test', timeoutMinutes: 40, lock: null };
    // A gate's folders are `paths`. "path" was taken for nothing, and the gate was stored as one that checks everything.
    await expect(use('set_gates', { repo: repoPath, gates: [gate, { ...gate, name: 'ios', path: ['ios'] }] })).rejects.toThrow(
      /^set_gates does not take "path" \(in gates\[1\]\)\. Nothing was changed\. In gates it takes: name, command, timeoutMinutes, lock, paths, byFiles\./,
    );
    expect(store.getRepo(db, 'receipts')!.gates).toEqual([]);
    await expect(use('update_team', { team: 'Rust', dailyCapUsd: 3, folders: ['backend'], owner: 'api' })).rejects.toThrow(/^update_team does not take "folders", "owner"\. Nothing was changed\. It takes: team, name, purpose, .*, owns, buildsWithXcode\./);
    expect(store.getTeam(db, 'rust')!.dailyCapUsd).toBe(8);
    // The engine may be older than the tools that called it: then the field is one it has yet to learn.
    await expect(use('fire', { employee: 'api-engineer', archive: false })).rejects.toThrow(/If it is a field of a newer release, the company has to be restarted onto that release before it is taken\./);
    expect(store.getEmployee(db, 'api')!.fired).toBeFalsy();
    // Everything a tool does take still goes through, null and all.
    expect(await use('update_team', { team: 'Rust', mergeTarget: null, owns: null })).toMatch(/Changed the team/);
    expect(await use('set_gates', { repo: repoPath, gates: [{ ...gate, paths: ['README.md'], byFiles: true }] })).toMatch(/Gates of .*: rust/);
  });

  it("says so when a team is given a folder the repository does not have on the team's branch, where a misspelt one would leave the real folder nobody's", async () => {
    const { use, repoPath } = setup();
    // The backend is on the Rust team's branch only: main, the branch checked out, does not have it.
    gitIn(repoPath, 'checkout', '-q', 'track/rust');
    fs.mkdirSync(path.join(repoPath, 'backend/api'), { recursive: true });
    fs.writeFileSync(path.join(repoPath, 'backend/api/main.rs'), 'fn main() {}\n');
    gitIn(repoPath, 'add', '-A');
    gitIn(repoPath, 'commit', '-q', '-m', 'backend');
    gitIn(repoPath, 'checkout', '-q', 'main');
    expect(await use('update_team', { team: 'Rust', owns: ['backend', 'backend/api/', 'backend/api/main.rs', 'README.md'] })).not.toMatch(/The repository has no/);
    expect(await use('update_team', { team: 'Rust', owns: ['backend', 'bakend/jobs', 'infra'] })).toMatch(
      /^Changed the team\. Rust \(.*its folders: backend, bakend\/jobs, infra\)\. The repository has no "bakend\/jobs", "infra" on track\/rust, the branch the team works from\. A team's tasks are held to its folders, and a change to them by another team goes to its lead, so check the spelling; a folder that is still to be made is fine\.$/,
    );
    // The same folder on another branch: what counts is the branch the team works from.
    expect(await use('create_team', { name: 'Web', purpose: 'The site.', repo: 'receipts', baseBranch: 'track/ios', owns: ['backend', 'README.md'] })).toMatch(/^Created the team Web \(.*\)\. Hire its lead with lead: true\. The repository has no "backend" on track\/ios, the branch the team works from\./);
    expect(await use('update_team', { team: 'Web', baseBranch: 'track/rust' })).not.toMatch(/The repository has no/);
    // A change that leaves the folders and the branch alone says nothing about them.
    await use('update_team', { team: 'Web', baseBranch: 'track/ios' });
    expect(await use('update_team', { team: 'Web', purpose: 'The marketing site.' })).not.toMatch(/The repository has no/);
  });

  it('refuses in words it can act on: an unknown team, person, model or skill, a branch that does not exist', async () => {
    const { use } = setup();
    await expect(use('hire', { team: 'Sales', name: 'x', role: 'x', model: 'Opus 5.5', tools: ['read_files'] })).rejects.toThrow(/no team "Sales".*Office, Rust/);
    await expect(use('update_employee', { employee: 'nobody', role: 'x' })).rejects.toThrow(/nobody here called "nobody"/i);
    await expect(use('hire', { team: 'Rust', name: 'x', role: 'x', model: 'GPT-9', tools: ['read_files'] })).rejects.toThrow(/no model "GPT-9".*Fable 5\.2/);
    await expect(use('hire', { team: 'Rust', name: 'x', role: 'x', model: 'Opus 5.5', tools: ['read_files'], skills: ['figma'] })).rejects.toThrow(/no skill or set "figma"/);
    await expect(use('create_team', { name: 'Web', purpose: 'x', repo: 'receipts', baseBranch: 'track/web' })).rejects.toThrow(/no branch "track\/web"/);
    await expect(use('make_coffee', {})).rejects.toThrow(/no admin tool make_coffee/);
  });

  it('lists every tool it offers', () => {
    expect(ADMIN_TOOLS).toEqual(['company_setup', 'create_team', 'update_team', 'remove_team', 'hire', 'update_employee', 'fire', 'update_company', 'add_repository', 'set_gates', 'set_record', 'import_decisions']);
  });

  it('registers a repository after the company was set up, so a team can be given it', async () => {
    const { db, use } = setup();
    const second = gitRepo();
    await expect(use('add_repository', { path: `${second}/nope` })).rejects.toThrow(/missing/);
    await expect(use('add_repository', { path: path.dirname(second) })).rejects.toThrow(/not a git repository/);
    expect(await use('add_repository', { path: `${second}/`, gates: [{ name: 'tests', command: 'npm test', timeoutMinutes: 10, lock: null }] })).toMatch(/Registered .* with the gate tests/);
    expect(store.allRepos(db).map((entry) => entry.path)).toContain(second);
    await expect(use('add_repository', { path: second })).rejects.toThrow(/already registered/);
    expect(await use('update_team', { team: 'Rust', repo: second, baseBranch: 'team' })).toMatch(/Rust/);
  });

  it("names a repository's decisions folder and contract, starts the contract's count, and shows them in the setup", async () => {
    const { db, ctx, use, repoPath } = setup();
    expect(await use('set_record', { repo: repoPath, decisionsFolder: 'docs/decisions/', contract: ['docs/contract'], contractStartsAt: '0.10.1' })).toMatch(/decisions in docs\/decisions.*contract docs\/contract.*0\.10\.1/s);
    expect(store.getRepo(db, 'receipts')).toMatchObject({ decisionsDir: 'docs/decisions', contract: { paths: ['docs/contract'] } });
    expect(companySetup(ctx)).toMatch(/decisions in docs\/decisions; contract docs\/contract at 0\.10\.1/);
    // Counting starts once, and never backwards.
    await expect(use('set_record', { repo: repoPath, contractStartsAt: '0.9.0' })).rejects.toThrow(/not higher than 0\.10\.1/);
    await expect(use('set_record', { repo: repoPath, decisionsFolder: '../elsewhere' })).rejects.toThrow(/names no folder/);
    await expect(use('set_record', { repo: repoPath, contract: ['docs/*.yaml'] })).rejects.toThrow(/names no file or folder/);
    // Null takes either away; what is not named is left as it was.
    expect(await use('set_record', { repo: repoPath, contract: null })).toMatch(/no contract/);
    expect(store.getRepo(db, 'receipts')).toMatchObject({ decisionsDir: 'docs/decisions', contract: null });
    expect(await use('set_record', { repo: repoPath, decisionsFolder: null })).toMatch(/no decision files/);
  });

  it('imports a log of decisions kept by hand, and says what it had to renumber', async () => {
    const { db, use, repoPath } = setup();
    const table = (rows: string) => `| ID | Date | Decision | Why |\n|---|---|---|---|\n${rows}`;
    for (const [branch, rows] of [['main', '| D-001 | 2026-11-07 | The API speaks JSON. | Parsers. |\n'], ['track/rust', '| D-001 | 2026-11-07 | Errors carry a code. | Clients. |\n']] as const) {
      gitIn(repoPath, 'checkout', '-q', branch);
      fs.mkdirSync(path.join(repoPath, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(repoPath, 'docs/decisions.md'), table(rows));
      gitIn(repoPath, 'add', '-A');
      gitIn(repoPath, 'commit', '-q', '-m', 'log');
    }
    gitIn(repoPath, 'checkout', '-q', 'main');
    const said = await use('import_decisions', { repo: repoPath, file: 'docs/decisions.md', branches: ['main', 'track/rust'] });
    expect(said).toMatch(/Imported 2 decisions/);
    expect(said).toMatch(/D-1 on track\/rust is now D-2/);
    expect(store.allRecord(db).map((entry) => entry.statement)).toEqual(['The API speaks JSON.', 'Errors carry a code.']);
    expect(await use('import_decisions', { repo: repoPath, file: 'docs/decisions.md' })).toMatch(/Nothing new/);
  });
});
