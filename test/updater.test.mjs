import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonStateStore, PluginAutoUpdater, classifyUpdateResult, normalizeConfig, pickCandidate } from '../lib/updater.js';

const v = (version, extra = {}) => ({ version, bundle: true, ...extra });
const incompatible = { name: 'x', version: '9.9.9', runtimeVersion: '0.4.0-rc.1', requirements: ['dsh >=0.5.0'] };
const ok = (application = 'applied') => ({ result: { changed: true, application } });
const failed = (code, diagnostic, extra = {}) => ({ result: { changed: false, application: 'failed', stage: 'install', error: { code, diagnostic, ...extra } } });
const bundle = (name, version, extra = {}) => ({ name, version, installed: true, availability: 'profile', official: false, source: `npm:${name}`, update: 'registry', enabled: true, ...extra });

test('version choice: newest compatible stable wins, prereleases are not auto-installed on stable', () => {
  assert.equal(pickCandidate([v('1.3.0-rc.1'), v('1.2.0'), v('1.1.0')], '1.0.0').candidate, '1.2.0');
  assert.equal(pickCandidate([v('1.2.0', { incompatible }), v('1.1.0')], '1.0.0').candidate, '1.1.0');
  assert.equal(pickCandidate([v('1.2.0', { deprecated: 'old' }), v('1.1.0')], '1.0.0').candidate, '1.1.0');
  assert.equal(pickCandidate([v('1.2.0', { bundle: false }), v('1.1.0')], '1.0.0').candidate, '1.1.0');
  assert.equal(pickCandidate([v('1.1.0')], '1.0.0', true).candidate, '1.1.0');
  const blocked = pickCandidate([v('1.1.0-rc.1')], '1.0.0');
  assert.equal(blocked.candidate, null);
  assert.equal(blocked.blocked.reasonCode, 'prerelease-only');
  const inc = pickCandidate([v('1.1.0-rc.2'), v('1.1.0-rc.1'), v('1.0.5', { incompatible })], '1.0.0');
  assert.equal(inc.candidate, null);
  assert.equal(inc.blocked.version, '1.0.5');
  assert.equal(inc.blocked.reasonCode, 'incompatible');
  assert.match(inc.blocked.reason, /要求 dsh >=0\.5\.0/);
  assert.equal(pickCandidate([], '1.0.0').candidate, null);
  assert.equal(pickCandidate([], '1.0.0').blocked, null);
});

test('version choice: a prerelease install can move to stable, or onward to a prerelease if no stable exists', () => {
  assert.equal(pickCandidate([v('1.1.0-beta.2'), v('1.0.0')], '1.0.0-beta.1').candidate, '1.0.0');
  assert.equal(pickCandidate([v('1.1.0-beta.2'), v('1.0.0-beta.2')], '1.0.0-beta.1').candidate, '1.1.0-beta.2');
  assert.equal(pickCandidate([v('1.1.0-beta.2'), v('1.0.0')], '1.0.0-beta.1', true).candidate, '1.1.0-beta.2');
});

test('classify update results including rollback failure', () => {
  assert.equal(classifyUpdateResult(ok(), null, '1.1.0').ok, true);
  assert.equal(classifyUpdateResult(ok('restart-required'), null, '1.1.0').needsRestart, true);
  const cancelled = classifyUpdateResult({ result: { application: 'cancelled' } }, null, '1.1.0');
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, 'cancelled');
  const bad = classifyUpdateResult(failed('incompatible-version', 'fails on this DSH'), null, '1.1.0');
  assert.deepEqual([bad.ok, bad.code, bad.message, bad.restoreFailed], [false, 'incompatible-version', 'fails on this DSH', false]);
  const rollback = classifyUpdateResult({ result: { application: 'failed', error: { code: 'network' } }, restore: { application: 'failed' } }, null, '1.1.0');
  assert.equal(rollback.restoreFailed, true);
  assert.match(rollback.message, /回滚也失败/);
  assert.equal(classifyUpdateResult(null, new Error('boom'), '1.1.0').code, 'exception');
  assert.equal(classifyUpdateResult({ result: {} }, null, '1.1.0').code, 'unexpected-application');
});

test('JsonStateStore: missing, roundtrip, corrupt fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pau-'));

  try {
    const file = join(dir, 'nested', 'state.json');
    const store = new JsonStateStore(file);
    const initial = await store.load();
    assert.deepEqual(initial.tracked, {});
    initial.tracked.x = { name: 'x', reasonCode: 'incompatible' };
    initial.history.push({ event: 'tracked', name: 'x' });
    await store.save(initial);
    assert.deepEqual((await store.load()).tracked.x.reasonCode, 'incompatible');
    assert.match(await readFile(file, 'utf8'), /"schema": 1/);
    await writeFile(file, '{broken', 'utf8');
    const warnings = [];
    store.warn = (text) => warnings.push(text);
    assert.deepEqual((await store.load()).tracked, {});
    assert.equal(warnings.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('full self-check updates installable plugins, tracks blockers and failures, and retries tracked ones next run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pau-'));
  try {
    const store = new JsonStateStore(join(dir, 'state.json'));
    let ticks = 0;
    const now = () => new Date(Date.UTC(2026, 11, 27, 14, 0, ticks++));
    const listings = {
      a: { status: 'listed', installed: '1.0.0', versions: [v('1.2.0'), v('1.1.0')] },
      b: { status: 'listed', installed: '2.0.0', versions: [v('2.1.0', { incompatible })] },
      c: { status: 'listed', installed: '0.5.0-rc.1', versions: [v('0.6.0-rc.1')] },
      d: { status: 'listed', installed: '3.0.0', versions: [] },
      h: { status: 'listed', installed: '5.0.0', versions: [v('5.1.0-beta.1')] },
      i: { status: 'refused', problem: 'network', reason: 'registry unreachable' },
      j: { status: 'listed', installed: '7.0.0', versions: [v('7.1.0')] },
      k: { status: 'listed', installed: '8.0.0', versions: [v('8.1.0')] },
      z: { status: 'refused', problem: 'not-updatable', reason: 'changed meanwhile' },
    };
    const calls = [];
    const manager = {
      async listBundles() {
        return [
          bundle('a', '1.0.0'), bundle('b', '2.0.0'), bundle('c', '0.5.0-rc.1'), bundle('d', '3.0.0'),
          bundle('official', '1.0.0', { official: true }), bundle('linked', '1.0.0', { source: 'link:G:/x', update: undefined }),
          bundle('gitpkg', '1.0.0', { source: 'git+https://x', update: 'git' }), bundle('h', '5.0.0'), bundle('i', '6.0.0'), bundle('j', '7.0.0'), bundle('k', '8.0.0'), bundle('z', '9.0.0'),
        ];
      },
      async listVersions(name) { return listings[name]; },
      async updateBundle(name, target) {
        calls.push([name, target]);
        if (name === 'a') { listings.a = { status: 'listed', installed: target, versions: [] }; return ok(); }
        if (name === 'c') { listings.c = { status: 'listed', installed: target, versions: [] }; return ok('applied'); }
        if (name === 'j') return { ...failed('incompatible-version', '新版本要求更高的 DSH'), restore: { application: 'applied' } };
        if (name === 'k') throw new Error('socket hang up');
        throw new Error('unexpected update ' + name);
      },
    };
    const updater = new PluginAutoUpdater({ manager, store, config: {}, now });
    const report = await updater.run('test');
    assert.deepEqual(calls, [['a', '1.2.0'], ['c', '0.6.0-rc.1'], ['j', '7.1.0'], ['k', '8.1.0']]);
    assert.deepEqual(report.updated.map((x) => [x.name, x.to]), [['a', '1.2.0'], ['c', '0.6.0-rc.1']]);
    assert.deepEqual(report.upToDate, [{ name: 'd', version: '3.0.0' }]);
    assert.deepEqual(report.skipped.map((x) => x.name).sort(), ['gitpkg', 'linked', 'official', 'z']);
    const reasons = Object.fromEntries(Object.values((await store.load()).tracked).map((x) => [x.name, x.reasonCode]));
    assert.deepEqual(reasons, {
      b: 'incompatible', h: 'prerelease-only', i: 'check-failed:network',
      j: 'update-failed:incompatible-version', k: 'update-failed:exception',
    });
    const firstStamp = (await store.load()).tracked.b.firstTrackedAt;
    assert.equal(firstStamp, report.startedAt);
    assert.equal(report.tracked.find((x) => x.name === 'j').reason, '新版本要求更高的 DSH');

    // Next check: compatibility fixed, network back, transient failure recovers.
    listings.b.versions = [v('2.1.0')];
    listings.i = { status: 'listed', installed: '6.0.0', versions: [v('6.1.0')] };
    listings.k.versions = [v('8.2.0')];
    const later = [];
    manager.updateBundle = async (name, target) => {
      later.push([name, target]);
      listings[name] = { status: 'listed', installed: target, versions: [] };
      return ok();
    };
    const second = await updater.run('test-2');
    assert.deepEqual(later.map((x) => x[0]).sort(), ['b', 'i', 'j', 'k']);
    assert.deepEqual(second.tracked.map((x) => x.name), ['h']);
    const state = await store.load();
    assert.deepEqual(Object.keys(state.tracked), ['h']);
    assert.equal(state.tracked.h.firstTrackedAt, firstStamp);
    assert.equal(state.tracked.h.attempts, 2);
    assert.equal(state.history.filter((x) => x.event === 'updated').length, 6);
    assert.ok(state.history.length <= 100);
    assert.equal(state.lastRun.trigger, 'test-2');

    // If registry now reports no newer version for h, its marker is cleared.
    listings.h.versions = [];
    const third = await updater.run('test-3');
    assert.equal(third.tracked.length, 0);
    assert.deepEqual((await store.load()).tracked, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fatal listBundles failure still persists the error and keeps prior markers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pau-'));
  try {
    const store = new JsonStateStore(join(dir, 'state.json'));
    await store.save({ schema: 1, updatedAt: null, tracked: { x: { name: 'x', reasonCode: 'incompatible', firstTrackedAt: 'then', attempts: 1 } }, history: [], lastRun: null });
    const updater = new PluginAutoUpdater({ manager: { async listBundles() { throw new Error('access denied'); } }, store, config: {} });
    const report = await updater.run('test');
    assert.equal(report.fatal, true);
    assert.equal(report.errors[0].code, 'list-bundles-failed');
    const state = await store.load();
    assert.equal(state.lastRun.fatal, true);
    assert.equal(state.tracked.x.reasonCode, 'incompatible');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('config normalization clamps values and preserves defaults', () => {
  assert.deepEqual(normalizeConfig(null), { includePrerelease: false, startupDelayMs: 15000, debounceMs: 6000, intervalMinutes: 360, maxHistory: 100 });
  assert.deepEqual(normalizeConfig({ includePrerelease: true, debounceMs: -5, intervalMinutes: 0, maxHistory: 2, startupDelayMs: 'x' }), { includePrerelease: true, startupDelayMs: 15000, debounceMs: 0, intervalMinutes: 0, maxHistory: 10 });
});
