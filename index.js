/**
 * DSH Host plugin: watch plugin management, self-check for newer compatible
 * versions, update what can be updated, and keep a persistent tracking marker
 * for every plugin that is temporarily blocked or failed.
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JsonStateStore, PluginAutoUpdater, normalizeConfig, messageOf } from './lib/updater.js';

export const name = 'plugin-auto-updater';
export const inject = ['pluginManager', 'tools'];

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = join(PLUGIN_DIR, 'data', 'state.json');

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const store = new JsonStateStore(STATE_FILE);
  store.warn = (text) => console.warn(`[plugin-auto-updater] ${text}`);
  const log = (text) => console.info(`[plugin-auto-updater] ${text}`);

  let internalOps = 0;
  const manager = {
    listBundles: (...args) => ctx.pluginManager.listBundles(...args),
    listVersions: (...args) => ctx.pluginManager.listVersions(...args),
    updateBundle: async (...args) => {
      internalOps += 1;
      try {
        return await ctx.pluginManager.updateBundle(...args);
      } finally {
        internalOps -= 1;
      }
    },
  };
  const updater = new PluginAutoUpdater({ manager, store, config, log });

  let disposed = false;
  let running = null;
  let rerun = false;
  let debounceTimer = null;
  let intervalTimer = null;

  async function safeRun(trigger) {
    try {
      const report = await updater.run(trigger);
      log(`check(${trigger}) done: updated=${report.updated.length}, tracked=${report.tracked.length}, upToDate=${report.upToDate.length}, skipped=${report.skipped.length}`);
      try {
        ctx.emit?.('plugin-auto-updater/run', report);
      } catch {
        /* A listener must not break the updater. */
      }
      return report;
    } catch (error) {
      const message = messageOf(error);
      console.error(`[plugin-auto-updater] check(${trigger}) crashed: ${message}`);
      return { trigger, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), fatal: true, error: message, updated: [], tracked: [], upToDate: [], skipped: [], errors: [{ name: '*', code: 'updater-crashed', message }] };
    }
  }

  function runNow(trigger) {
    if (disposed) return Promise.resolve(null);
    if (running) {
      rerun = true;
      return running;
    }
    const current = (async () => {
      try {
        return await safeRun(trigger);
      } finally {
        running = null;
        if (rerun && !disposed) {
          rerun = false;
          schedule(Math.min(config.debounceMs, 2_000), 'queued-change');
        }
      }
    })();
    running = current;
    return current;
  }

  function schedule(delay, trigger) {
    if (disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runNow(trigger);
    }, delay);
    debounceTimer.unref?.();
  }

  ctx.on('plugin-manager/changed', (payload) => {
    if (disposed || internalOps > 0) return; // our own updateBundle calls emit this too
    if (running) {
      rerun = true;
      return;
    }
    schedule(config.debounceMs, `plugin-manager:${payload?.reason ?? 'changed'}`);
  });
  ctx.on('plugin-market/changed', () => {
    if (disposed || running) return;
    schedule(config.debounceMs, 'plugin-market:changed');
  });

  ctx.tools.register({
    name: 'plugin_auto_update_status',
    description: '看插件自动更新器的状态：上次自检结果、哪些插件被打了追踪标记以及标记原因、最近更新记录。',
    parameters: {
      type: 'object',
      properties: {
        historyLimit: { type: 'integer', minimum: 0, maximum: 100, description: '返回最近多少条历史记录，默认 10。' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value) }];
      },
    },
    async execute(args) {
      const state = await updater.ensureLoaded();
      const limit = Number.isInteger(args?.historyLimit) && args.historyLimit >= 0 ? Math.min(100, args.historyLimit) : 10;
      return JSON.stringify({
        config,
        running: running !== null,
        updatedAt: state.updatedAt,
        tracked: Object.values(state.tracked),
        lastRun: state.lastRun,
        history: state.history.slice(-limit),
        stateFile: STATE_FILE,
      }, null, 2);
    },
  });

  ctx.tools.register({
    name: 'plugin_auto_update_check',
    description: '立刻做一次插件自检：能更新的直接更新，暂时不能更新的插件写入持久追踪标记，等下次检查可以更新时自动更新。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value) }];
      },
    },
    async execute() {
      const report = await runNow('manual');
      return JSON.stringify(report, null, 2);
    },
  });

  ctx.effect(() => {
    schedule(config.startupDelayMs, 'startup');
    const ms = Math.round(config.intervalMinutes * 60_000);
    if (ms > 0) {
      intervalTimer = setInterval(() => {
        if (disposed || running) return;
        schedule(0, 'interval');
      }, ms);
      intervalTimer.unref?.();
    }
    return () => {
      disposed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      debounceTimer = null;
      intervalTimer = null;
    };
  });
}
