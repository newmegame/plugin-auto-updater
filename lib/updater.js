/**
 * Core of the plugin auto-updater. It has no DSH imports so it can be tested
 * against a fake plugin manager; index.js wires it to the live Host.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const STATE_SCHEMA = 1;

export const DEFAULT_CONFIG = Object.freeze({
  includePrerelease: false,
  startupDelayMs: 15_000,
  debounceMs: 6_000,
  intervalMinutes: 360,
  maxHistory: 100,
});

export function normalizeConfig(raw = {}) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const number = (key, fallback, min, max) => {
    const n = Number(value[key]);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    includePrerelease: value.includePrerelease === true,
    startupDelayMs: number('startupDelayMs', DEFAULT_CONFIG.startupDelayMs, 0, 3_600_000),
    debounceMs: number('debounceMs', DEFAULT_CONFIG.debounceMs, 0, 600_000),
    intervalMinutes: number('intervalMinutes', DEFAULT_CONFIG.intervalMinutes, 0, 10_080),
    maxHistory: Math.floor(number('maxHistory', DEFAULT_CONFIG.maxHistory, 10, 500)),
  };
}

export function emptyState() {
  return {
    schema: STATE_SCHEMA,
    updatedAt: null,
    tracked: {},
    history: [],
    lastRun: null,
  };
}

function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  if (raw.tracked && typeof raw.tracked === 'object' && !Array.isArray(raw.tracked)) {
    base.tracked = raw.tracked;
  }
  if (Array.isArray(raw.history)) base.history = raw.history;
  if (raw.lastRun && typeof raw.lastRun === 'object') base.lastRun = raw.lastRun;
  if (typeof raw.updatedAt === 'string') base.updatedAt = raw.updatedAt;
  return base;
}

/** Tiny JSON store. Writes are atomic so a crash cannot leave half a state file. */
export class JsonStateStore {
  constructor(file) {
    this.file = file;
    this.warn = () => {};
  }

  async load() {
    let text;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState();
      throw error;
    }
    try {
      return normalizeState(JSON.parse(text));
    } catch (error) {
      this.warn(`状态文件损坏，将从空状态开始：${error.message}`);
      return emptyState();
    }
  }

  async save(state) {
    await mkdir(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    try {
      await rename(temp, this.file);
    } catch (error) {
      // Windows may refuse replacing an existing file with rename.
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(error?.code)) throw error;
      await rm(this.file, { force: true });
      await rename(temp, this.file);
    }
  }
}

export function isPrerelease(version) {
  return typeof version === 'string' && version.split('+')[0].includes('-');
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clip(value, max = 1200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function messageOf(error) {
  if (error instanceof Error) return clip(error.message || error.name);
  return clip(error);
}

function describeIncompatible(entry) {
  const inc = entry?.incompatible ?? entry;
  if (!isObject(inc)) return '';
  const parts = [];
  if (inc.runtimeVersion) parts.push(`当前 DSH ${inc.runtimeVersion}`);
  if (inc.version) parts.push(`插件 ${inc.version}`);
  if (Array.isArray(inc.requirements) && inc.requirements.length > 0) {
    parts.push(`要求 ${inc.requirements.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('、')}`);
  }
  return parts.length > 0 ? parts.join('，') : clip(JSON.stringify(inc));
}

function blockedReason(entry, installed, allowPre) {
  if (entry.bundle !== true) return { reasonCode: 'not-bundle', reason: `${entry.version} 不是 DSH 插件包` };
  if (entry.deprecated) return { reasonCode: 'deprecated', reason: `${entry.version} 已被标记为弃用：${clip(entry.deprecated, 400)}` };
  if (entry.incompatible) {
    const detail = describeIncompatible(entry);
    return { reasonCode: 'incompatible', reason: `${entry.version} 与当前环境不兼容${detail ? `（${detail}）` : ''}` };
  }
  if (!allowPre && isPrerelease(entry.version)) {
    return { reasonCode: 'prerelease-only', reason: `目前只有预发布版 ${entry.version}，当前安装的是稳定版 ${installed}，不自动跳预发布` };
  }
  return null;
}

/**
 * Choose an installable version. Prefer stable releases; an installation that
 * already runs a prerelease may advance through prereleases when no stable
 * candidate exists. Incompatible, deprecated and non-bundle versions never run.
 */
export function pickCandidate(versions, installed, includePrerelease = false) {
  const list = Array.isArray(versions) ? versions.filter((v) => isObject(v) && typeof v.version === 'string' && SEMVER.test(v.version)) : [];
  const allowPre = includePrerelease === true || isPrerelease(installed);
  const eligible = [];
  const blocked = [];
  for (const entry of list) {
    const reason = blockedReason(entry, installed, allowPre);
    if (reason) blocked.push({ version: entry.version, prerelease: isPrerelease(entry.version), ...reason });
    else eligible.push(entry);
  }
  let candidate = null;
  if (eligible.length > 0) {
    if (includePrerelease === true) candidate = eligible[0];
    else candidate = eligible.find((entry) => !isPrerelease(entry.version)) ?? (allowPre ? eligible[0] : null);
  }
  if (candidate) return { candidate: candidate.version, blocked: null };
  const chosen = blocked.find((entry) => !entry.prerelease) ?? blocked[0] ?? null;
  return { candidate: null, blocked: chosen };
}

function errorDetails(error) {
  if (!isObject(error)) return '';
  const parts = [];
  if (error.diagnostic) parts.push(String(error.diagnostic));
  if (Array.isArray(error.incompatible) && error.incompatible.length > 0) {
    const incompatibles = error.incompatible.map((item) => describeIncompatible(item)).filter(Boolean);
    if (incompatibles.length > 0) parts.push(`不兼容：${incompatibles.join('；')}`);
  }
  return parts.join('；');
}

export function classifyUpdateResult(response, thrown, target) {
  if (thrown) return { ok: false, code: 'exception', message: messageOf(thrown) };
  const result = response?.result;
  if (!isObject(result)) return { ok: false, code: 'invalid-result', message: '更新接口没有返回结果' };
  const application = result.application;
  if (application === 'failed' || application === 'cancelled') {
    const code = result.error?.code || application;
    const detail = errorDetails(result.error);
    const restoreApplication = response?.restore?.application;
    const restoreFailed = ['failed', 'cancelled'].includes(restoreApplication);
    let message = detail || result.error?.diagnostic || (application === 'cancelled' ? '更新被取消' : `更新在 ${result.stage ?? '未知'} 阶段失败（${code}）`);
    if (restoreFailed) message += '；旧版本回滚也失败了';
    return { ok: false, code, message: clip(message), restoreFailed };
  }
  if (['applied', 'restart-required', 'overridden'].includes(application)) {
    return { ok: true, application, needsRestart: application === 'restart-required' };
  }
  return { ok: false, code: 'unexpected-application', message: `未知的更新结果：${String(application)}（目标 ${target}）` };
}

export class PluginAutoUpdater {
  constructor({ manager, store, config, now = () => new Date(), log = () => {} }) {
    this.manager = manager;
    this.store = store;
    this.config = normalizeConfig(config);
    this.now = now;
    this.log = log;
    this.state = null;
  }

  async ensureLoaded() {
    if (!this.state) this.state = await this.store.load();
    return this.state;
  }

  async persist() {
    await this.store.save(this.state);
  }

  /** One full self-check. Every installable newer version is updated in turn. */
  async run(trigger = 'manual') {
    const config = this.config;
    const startedAt = this.now().toISOString();
    const state = await this.ensureLoaded();
    const previousTracked = state.tracked ?? {};
    const nextTracked = {};
    const history = [...(state.history ?? [])];
    const report = {
      trigger,
      startedAt,
      finishedAt: null,
      scanned: 0,
      eligible: 0,
      updated: [],
      tracked: [],
      upToDate: [],
      skipped: [],
      errors: [],
    };
    const remember = (entry, previous) => {
      if (!previous || previous.reasonCode !== entry.reasonCode || previous.targetVersion !== entry.targetVersion || previous.installedVersion !== entry.installedVersion) {
        history.push({ at: startedAt, name: entry.name, event: entry.event, installedVersion: entry.installedVersion, ...(entry.targetVersion ? { targetVersion: entry.targetVersion } : {}), reasonCode: entry.reasonCode, ...(entry.reason ? { reason: entry.reason } : {}) });
      }
    };

    let bundles;
    try {
      bundles = await this.manager.listBundles();
    } catch (error) {
      const message = messageOf(error);
      report.errors.push({ name: '*', code: 'list-bundles-failed', message });
      report.finishedAt = this.now().toISOString();
      report.fatal = true;
      state.lastRun = report;
      state.updatedAt = report.finishedAt;
      await this.persist();
      return report;
    }

    bundles = Array.isArray(bundles) ? bundles : [];
    report.scanned = bundles.length;
    for (const bundle of bundles) {
      if (!isObject(bundle) || typeof bundle.name !== 'string') continue;
      const name = bundle.name;
      const installed = bundle.version;

      // Only third-party registry copies installed in the profile are safe to replace.
      if (bundle.installed !== true || bundle.availability !== 'profile' || bundle.official === true || bundle.readOnlyReason !== undefined || typeof bundle.source !== 'string' || !SEMVER.test(String(installed ?? ''))) {
        report.skipped.push({ name, version: installed ?? null, reason: 'not-a-replaceable-third-party-package' });
        continue;
      }
      if (bundle.update === 'git') {
        report.skipped.push({ name, version: installed, reason: 'git-package-needs-a-pinned-commit' });
        continue;
      }
      if (bundle.update !== 'registry') {
        report.skipped.push({ name, version: installed, reason: bundle.update ? `unsupported-update-kind:${bundle.update}` : 'not-updatable-from-registry' });
        continue;
      }
      report.eligible += 1;

      let listing;
      try {
        listing = await this.manager.listVersions(name);
      } catch (error) {
        listing = { status: 'refused', problem: 'exception', reason: messageOf(error), attempts: [] };
      }
      if (!isObject(listing) || listing.status !== 'listed') {
        const problem = listing?.problem ?? 'unknown';
        const reason = clip(listing?.reason || '版本查询没有返回结果');
        if (problem === 'not-updatable') {
          report.skipped.push({ name, version: installed, reason: `not-updatable: ${reason}` });
          continue;
        }
        const entry = { name, event: 'check-failed', installedVersion: installed, reasonCode: `check-failed:${problem}`, reason, ...carry(previousTracked[name], startedAt), lastCheckedAt: startedAt, attempts: (previousTracked[name]?.attempts ?? 0) + 1 };
        nextTracked[name] = entry;
        report.tracked.push({ name, installedVersion: installed, reasonCode: entry.reasonCode, reason, firstTrackedAt: entry.firstTrackedAt, attempts: entry.attempts });
        remember(entry, previousTracked[name]);
        continue;
      }

      const from = typeof listing.installed === 'string' ? listing.installed : installed;
      const versions = Array.isArray(listing.versions) ? listing.versions : [];
      const choice = pickCandidate(versions, from, config.includePrerelease);
      if (!choice.candidate) {
        const blocked = choice.blocked;
        if (!blocked) {
          report.upToDate.push({ name, version: from });
          continue;
        }
        const entry = { name, event: 'tracked', installedVersion: from, targetVersion: blocked.version, reasonCode: blocked.reasonCode, reason: blocked.reason, ...carry(previousTracked[name], startedAt), lastCheckedAt: startedAt, attempts: (previousTracked[name]?.attempts ?? 0) + 1 };
        nextTracked[name] = entry;
        report.tracked.push({ name, installedVersion: from, targetVersion: blocked.version, reasonCode: blocked.reasonCode, reason: blocked.reason, firstTrackedAt: entry.firstTrackedAt, attempts: entry.attempts });
        remember(entry, previousTracked[name]);
        continue;
      }

      const target = choice.candidate;
      let response;
      let thrown = null;
      try {
        response = await this.manager.updateBundle(name, target);
      } catch (error) {
        thrown = error;
      }
      const outcome = classifyUpdateResult(response, thrown, target);
      if (outcome.ok) {
        report.updated.push({ name, from, to: target, application: outcome.application, needsRestart: outcome.needsRestart === true });
        history.push({ at: startedAt, name, event: 'updated', from, to: target, ...(outcome.needsRestart ? { needsRestart: true } : {}) });
        this.log(`updated ${name} ${from} -> ${target}${outcome.needsRestart ? ' (restart required)' : ''}`);
      } else {
        const reason = clip(outcome.message || '更新失败');
        const entry = { name, event: 'update-failed', installedVersion: from, targetVersion: target, reasonCode: `update-failed:${outcome.code}`, reason, restoreFailed: outcome.restoreFailed === true, ...carry(previousTracked[name], startedAt), lastCheckedAt: startedAt, attempts: (previousTracked[name]?.attempts ?? 0) + 1 };
        nextTracked[name] = entry;
        report.tracked.push({ name, installedVersion: from, targetVersion: target, reasonCode: entry.reasonCode, reason, firstTrackedAt: entry.firstTrackedAt, attempts: entry.attempts, ...(entry.restoreFailed ? { restoreFailed: true } : {}) });
        report.errors.push({ name, code: outcome.code, message: reason, targetVersion: target, ...(entry.restoreFailed ? { restoreFailed: true } : {}) });
        remember(entry, previousTracked[name]);
        this.log(`failed ${name} ${from} -> ${target}: ${reason}`);
      }
    }

    const finishedAt = this.now().toISOString();
    state.tracked = nextTracked;
    state.history = history.slice(-config.maxHistory);
    state.lastRun = report;
    report.finishedAt = finishedAt;
    state.updatedAt = finishedAt;
    await this.persist();
    return report;
  }
}

function carry(previous, at) {
  return { firstTrackedAt: previous?.firstTrackedAt ?? at };
}
