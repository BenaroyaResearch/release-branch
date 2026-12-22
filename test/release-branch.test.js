// Runs bin/release-branch.js against a throwaway origin (a bare repo on disk)
// and a fake gh on PATH, so nothing here touches GitHub. The fake's `release
// create` makes the tag on the throwaway origin at --target, as GitHub does.
// The interactive confirmation is not exercised: with no terminal and no
// --yes, `release` must never publish, and that is what these tests check.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const SCRIPT = new URL('../bin/release-branch.js', import.meta.url).pathname;

const FAKE_GH = `#!/bin/sh
echo "gh $*" >> "$GH_STATE/calls"
case "$1 $2" in
  "--version "*) exit 0 ;;
  "run list")
    case "$*" in
      *"--event push"*) cat "$GH_STATE/runs.json" ;;
      *) echo "https://example.test/runs/prod" ;;
    esac ;;
  "run view") cat "$GH_STATE/jobs-$3.json" ;;
  "release create")
    tag="$3"
    target=""
    while [ $# -gt 0 ]; do
      [ "$1" = "--target" ] && target="$2"
      shift
    done
    git -C "$GH_ORIGIN" tag "$tag" "$target" ;;
  *) echo "unexpected: gh $*" >&2; exit 2 ;;
esac
`;

const short = sha => sha.slice(0, 7);

// origin's main: v1.12.0 (annotated, as 1.x's `npm version` made it), feature
// A, feature B tagged v1.13.0 (lightweight, as `gh release create --target`
// makes it), and feature C, not yet released. Every push run passed.
function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'release-branch-'));
	const origin = join(root, 'origin.git');
	const work = join(root, 'work');
	const state = join(root, 'state');
	const bin = join(root, 'bin');
	execFileSync('mkdir', ['-p', state, bin]);
	writeFileSync(join(bin, 'gh'), FAKE_GH);
	chmodSync(join(bin, 'gh'), 0o755);

	const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch', 'main', origin]);
	execFileSync('git', ['clone', '--quiet', origin, work], { stdio: 'ignore' });
	git('config', 'user.email', 'test@example.test');
	git('config', 'user.name', 'test');
	const commit = (file, message) => {
		writeFileSync(join(work, file), `${message}\n`);
		git('add', file);
		git('commit', '--quiet', '-m', message);
		return git('rev-parse', 'HEAD');
	};
	const pushMain = () => git('push', '--quiet', 'origin', 'main');

	const manifest = join(work, 'package.json');
	writeFileSync(manifest, '{\n\t"name": "app",\n\t"version": "0.0.0"\n}\n');
	git('add', 'package.json');
	commit('README.md', 'init');
	git('tag', '-a', 'v1.12.0', '-m', 'v1.12.0');
	const featureA = commit('a.js', 'feature A');
	const featureB = commit('b.js', 'feature B');
	git('tag', 'v1.13.0');
	const head = commit('c.js', 'feature C');
	pushMain();
	git('push', '--quiet', 'origin', 'refs/tags/v1.12.0', 'refs/tags/v1.13.0');

	const setRuns = runs => writeFileSync(join(state, 'runs.json'), JSON.stringify(runs));
	const passed = (workflowName, n) => ({ workflowName, status: 'completed', conclusion: 'success', url: `https://example.test/runs/${n}` });
	setRuns([passed('stg', 1), passed('CodeQL', 2)]);
	// stg still running, with these jobs listed as name: conclusion, '' for one
	// that has not finished.
	const setRunningStg = jobs => {
		setRuns([passed('CodeQL', 2), { databaseId: 1, workflowName: 'stg', status: 'in_progress', conclusion: '', url: 'https://example.test/runs/1' }]);
		writeFileSync(join(state, 'jobs-1.json'), JSON.stringify({
			jobs: Object.entries(jobs).map(([name, conclusion]) => ({ name, status: conclusion ? 'completed' : 'in_progress', conclusion })),
		}));
	};

	const env = { GH_STATE: state, GH_ORIGIN: origin, PATH: `${bin}:${process.env.PATH}` };
	const options = { cwd: work, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } };
	const run = (...args) => spawnSync('node', [SCRIPT, ...args], { ...options, encoding: 'utf8' });
	// Stops the script once it says it is waiting; its status is then null.
	const runUntilWaiting = (...args) => new Promise(resolve => {
		const child = spawn('node', [SCRIPT, ...args], options);
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', chunk => {
			stdout += chunk;
			if (stdout.includes('Waiting for')) child.kill();
		});
		child.stderr.on('data', chunk => { stderr += chunk; });
		child.on('close', status => resolve({ status, stdout, stderr }));
	});
	const calls = () => (existsSync(join(state, 'calls')) ? readFileSync(join(state, 'calls'), 'utf8') : '');
	const originTag = name => spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${name}^{commit}`], { cwd: origin, encoding: 'utf8' }).stdout.trim();
	const manifestVersion = () => JSON.parse(readFileSync(manifest, 'utf8')).version;

	// Commit package.json with these scripts and version, as an app wires them.
	const wire = (scripts, version = '0.0.0') => {
		writeFileSync(manifest, `${JSON.stringify({ name: 'app', version, scripts }, null, '\t')}\n`);
		git('commit', '--quiet', '-am', 'wire');
	};
	// What `pnpm version` does before its version hook: write the new version.
	const pnpmWrites = version => writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(/"version": "[^"]*"/, `"version": "${version}"`));

	return { git, commit, pushMain, setRuns, passed, setRunningStg, run, runUntilWaiting, calls, originTag, manifestVersion, wire, pnpmWrites, featureA, featureB, head, work };
}

test('a dry run names the next patch release of origin/main and publishes nothing', () => {
	const f = fixture();
	const r = f.run('release', 'patch', '--dry-run');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /Release v1\.13\.1 → production/);
	assert.ok(r.stdout.includes(`commit    ${short(f.head)}  feature C`));
	assert.match(r.stdout, /passed {4}stg, CodeQL, on its push to main/);
	assert.match(r.stdout, /Dry run: nothing published/);
	assert.doesNotMatch(f.calls(), /release create/);
});

test('minor, major and an explicit version count on from the highest tag', () => {
	const f = fixture();
	assert.match(f.run('release', 'minor', '--dry-run').stdout, /Release v1\.14\.0 /);
	assert.match(f.run('release', 'major', '--dry-run').stdout, /Release v2\.0\.0 /);
	assert.match(f.run('release', '1.20.0', '--dry-run').stdout, /Release v1\.20\.0 /);
	assert.match(f.run('release', 'v1.20.1', '--dry-run').stdout, /Release v1\.20\.1 /);
});

test('refuses a version that is not after the latest release', () => {
	const f = fixture();
	const r = f.run('release', '1.13.0', '--dry-run');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /v1\.13\.0 is not after the latest release, v1\.13\.0/);
});

test('refuses a bump it does not know, and an option it does not know', () => {
	const f = fixture();
	const word = f.run('release', 'hotfix');
	assert.equal(word.status, 1);
	assert.match(word.stderr, /"hotfix" is not patch, minor, major or a version/);
	const option = f.run('release', 'patch', '--no-merge');
	assert.equal(option.status, 1);
	assert.match(option.stderr, /Unknown option '--no-merge'/);
});

test('lists the commits on main since the latest release', () => {
	const f = fixture();
	f.commit('d.js', 'feature D');
	f.pushMain();
	const r = f.run('release', 'patch', '--dry-run');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /since {5}v1\.13\.0:\n {12}\w+ feature D\n {12}\w+ feature C\n/);
	assert.doesNotMatch(r.stdout, /feature B/);
});

test('refuses a commit that is already released', () => {
	const f = fixture();
	const r = f.run('release', 'patch', '--target', f.featureB, '--dry-run');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /already released, as v1\.13\.0/);
});

test('refuses a commit with exactly the files of the latest release', () => {
	const f = fixture();
	f.git('revert', '--no-edit', 'HEAD');
	f.pushMain();
	const r = f.run('release', 'patch', '--dry-run');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /Nothing to release: \w+ holds exactly the files v1\.13\.0 does/);
});

test('refuses a commit that is not on main', () => {
	const f = fixture();
	f.git('switch', '--quiet', '-c', 'side');
	const side = f.commit('side.js', 'side work');
	const r = f.run('release', 'patch', '--target', side, '--dry-run');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /is not on main, and the prod workflow only releases commits on main/);
});

test('warns when the commit is older than the latest release', () => {
	const f = fixture();
	const r = f.run('release', 'patch', '--target', f.featureA, '--dry-run');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /does not contain v1\.13\.0 \(\w+\): releasing it takes production back to older code/);
});

test('refuses when a workflow on that push did not pass', () => {
	const f = fixture();
	f.setRuns([f.passed('CodeQL', 2), { workflowName: 'stg', status: 'completed', conclusion: 'failure', url: 'https://example.test/runs/1' }]);
	const r = f.run('release', 'patch', '--yes');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /Not releasing \w+: stg ended failure \(https:\/\/example\.test\/runs\/1\)/);
	assert.doesNotMatch(f.calls(), /release create/);
});

// build-once's jobs on a push to main, in the order GitHub lists them: each
// appears once the jobs it needs have finished.
const RETAGGED = { 'ci / resolve': 'success', 'ci / promote / retag': 'success', 'ci / build': 'skipped' };
const DETECTED = { 'ci / deploy / fluxcd / wait for fluxcdbot': 'success', 'ci / deploy / cluster / detect workloads': 'success' };
const VERIFIED = { ...DETECTED, 'ci / deploy / cluster / verify rollout': 'success' };
const WARMING = { 'ci / warm-cache': '' };

const assertWaits = async (jobs, why) => {
	const f = fixture();
	f.setRunningStg(jobs);
	const r = await f.runUntilWaiting('release', 'patch', '--yes');
	assert.equal(r.status, null, `${why}: ${r.stderr}`);
	assert.match(r.stdout, /Waiting for stg on \w{7}/, why);
	assert.doesNotMatch(f.calls(), /release create/, why);
};

test('waits while a workflow on that push is still running', async () => {
	await assertWaits({ ...RETAGGED, ...DETECTED, 'ci / deploy / cluster / verify rollout': '' }, 'rollout check running');
	await assertWaits({ ...RETAGGED, ...VERIFIED }, 'every job listed has passed, and there is no warm-cache');
});

test('does not wait for warm-cache once the retag and the rollout check have passed', () => {
	const f = fixture();
	f.setRunningStg({ ...RETAGGED, ...WARMING, ...VERIFIED });
	const r = f.run('release', 'patch', '--yes');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /passed {4}CodeQL, stg \(warm-cache still running\), on its push to main/);
	assert.doesNotMatch(r.stdout, /Waiting for/);
	assert.equal(f.originTag('v1.13.1'), f.head);
});

test('does not wait for warm-cache when the pipeline skipped its rollout check', () => {
	[{ 'ci / deploy': 'skipped' }, { ...DETECTED, 'ci / deploy / cluster / verify rollout': 'skipped' }].forEach(deploy => {
		const f = fixture();
		f.setRunningStg({ ...RETAGGED, ...WARMING, ...deploy });
		const r = f.run('release', 'patch', '--dry-run');
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /stg \(warm-cache still running\)/);
	});
});

test('waits while warm-cache is the only unfinished job but later jobs are still to come', async () => {
	await Promise.all([
		assertWaits({ ...RETAGGED, ...WARMING }, 'no deploy job yet'),
		assertWaits({ ...RETAGGED, ...WARMING, 'ci / deploy / fluxcd / wait for fluxcdbot': 'success' }, 'Flux committed, workloads not looked up'),
		assertWaits({ ...RETAGGED, ...WARMING, ...DETECTED }, 'workloads found, rollout not checked'),
		assertWaits({ ...RETAGGED, ...WARMING, ...DETECTED, 'ci / deploy / cluster / verify rollout': '' }, 'rollout check running'),
		assertWaits({ 'ci / resolve': 'success', ...WARMING, ...VERIFIED }, 'no retag'),
	]);
});

test('refuses when another job failed while warm-cache is still running', () => {
	const f = fixture();
	f.setRunningStg({ ...RETAGGED, ...WARMING, ...DETECTED, 'ci / deploy / cluster / verify rollout': 'failure' });
	const r = f.run('release', 'patch', '--yes');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /Not releasing \w+: stg ended failure in ci \/ deploy \/ cluster \/ verify rollout \(https:\/\/example\.test\/runs\/1\)/);
	assert.doesNotMatch(f.calls(), /release create/);
});

test('never publishes without a terminal to confirm on', () => {
	const f = fixture();
	const r = f.run('release', 'patch');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /No terminal to confirm on/);
	assert.match(r.stdout, /Rerun `pnpm release patch`/);
	assert.doesNotMatch(f.calls(), /release create/);
	assert.equal(f.originTag('v1.13.1'), '');
});

test('--yes publishes the release on that commit and prints the prod run', () => {
	const f = fixture();
	const r = f.run('release', 'patch', '--yes');
	assert.equal(r.status, 0, r.stderr);
	assert.ok(f.calls().includes(`gh release create v1.13.1 --target ${f.head} --title v1.13.1 --generate-notes`));
	assert.equal(f.originTag('v1.13.1'), f.head);
	assert.match(r.stdout, /Production deploy: https:\/\/example\.test\/runs\/prod/);

	const again = f.run('release', 'patch', '--yes');
	assert.equal(again.status, 1);
	assert.match(again.stderr, /already released, as v1\.13\.1/);
});

const V3 = { preversion: 'release-branch check', release: 'release-branch release' };
const V21 = { version: 'release-branch version', postversion: 'release-branch publish', release: 'release-branch release' };
const V1 = { preversion: 'release-branch check', version: 'pnpm run build && release-branch branch && git add -A', postversion: 'release-branch publish', release: 'release-branch release' };

test('pnpm version stops at the preversion hook, before anything is bumped', () => {
	const f = fixture();
	f.wire(V3);
	const r = f.run('check');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /`pnpm version` does not release: run `pnpm release patch` instead\n {3}\(or minor, major, or a version such as 1\.14\.0\)\.\n {3}Nothing was bumped\.\n/);
	assert.doesNotMatch(r.stderr, /replace|wired/);
	assert.doesNotMatch(f.calls(), /gh /);
});

test("2.1's version hook undoes pnpm's bump and says which scripts to replace", () => {
	const f = fixture();
	f.wire(V21);
	const wired = f.git('rev-parse', 'HEAD');
	f.pnpmWrites('0.0.1');
	const r = f.run('version');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /pnpm's bump of package\.json to 0\.0\.1 is undone; nothing was committed/);
	assert.match(r.stderr, /replace the "version" and "postversion" scripts\n {3}with "preversion": "release-branch check"/);
	assert.equal(f.manifestVersion(), '0.0.0');
	assert.equal(f.git('status', '--porcelain'), '');
	assert.equal(f.git('rev-parse', 'HEAD'), wired);
});

test('the version hook leaves package.json alone when pnpm was not all that changed it', () => {
	const f = fixture();
	f.wire(V21);
	f.pnpmWrites('0.0.1');
	writeFileSync(join(f.work, 'package.json'), readFileSync(join(f.work, 'package.json'), 'utf8').replace('"name": "app"', '"name": "app",\n\t"private": true'));
	const r = f.run('version');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /pnpm bumped package\.json to 0\.0\.1 and committed nothing: undo it by hand/);
	assert.equal(f.manifestVersion(), '0.0.1');
});

test('a postversion hook says how to undo the commit and tag pnpm already made', () => {
	const f = fixture();
	f.wire({ postversion: 'release-branch publish' });
	f.pnpmWrites('0.0.1');
	f.git('commit', '--quiet', '-am', '0.0.1');
	f.git('tag', '-a', 'v0.0.1', '-m', '0.0.1');
	const r = f.run('publish');
	assert.equal(r.status, 1);
	assert.match(r.stderr, /pnpm committed and tagged a bump to 0\.0\.1\. Undo both with:\n {3}git tag -d v0\.0\.1 && git reset --keep HEAD\^/);
});

test("1.x's hooks stop pnpm version and point at the steps to move over", () => {
	const f = fixture();
	f.wire(V1, '1.12.1');
	['check', 'branch'].forEach(mode => {
		const r = f.run(mode);
		assert.equal(r.status, 1);
		assert.match(r.stderr, /run `pnpm release patch` instead/);
		assert.match(r.stderr, /still wired for release-branch 1\. To move it over, see\n {3}https:\/\/github\.com\/BenaroyaResearch\/release-branch#moving-from-1x/);
	});
});
