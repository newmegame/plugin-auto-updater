# 插件自检自动更新

给 DSH 用的小插件：插件市场更新容易出错，那就让插件自己检查、自己更新、自己记下谁暂时更不了。

## 安装

npm 包名是 `@amane779/dsh-plugin-auto-updater`，可以让 DSH 从 npm 安装，或者在插件管理里填这个包名。

## 它什么时候自检

- DSH 启动后约 15 秒；
- 每次插件管理操作完成（安装、更新、移除、开关等）后约 6 秒，短时间内的连续操作会合并成一次；
- 插件市场索引源变更后；
- 每隔 6 小时；
- 手动让 Agent 调用 `plugin_auto_update_check`。

同一时间只跑一轮，自己触发的更新事件会被忽略，不会死循环。

## 怎么判断能不能更

只处理当前 profile 里从 npm registry 安装的第三方插件。本地 link 插件、官方内置包、Git 插件不动，也不打追踪标记，只在每次报告里列为 skipped。

对每个可替换插件调用 DSH 自己的 `pluginManager.listVersions()`：

1. 跳过非插件包、已弃用、与当前 DSH 不兼容的版本；
2. 默认不把稳定版升到预发布版；已装的是预发布版时可以先升稳定版，没有稳定版才继续升预发布版；
3. 在剩下的版本里选最新的，调用 `pluginManager.updateBundle(name, version)` 直接更新；
4. 更新失败由 DSH 自己回滚旧版，本插件把失败原因记下来，下次检查再试。

## 追踪标记

暂时更不了的插件会写进 `data/state.json` 的 `tracked`，记录：

- 当前安装版本、想升的目标版本；
- `reasonCode`：`incompatible`、`prerelease-only`、`deprecated`、`not-bundle`、`check-failed:network`、`update-failed:incompatible-version` 等；
- 中文原因说明（不兼容时带当前 DSH 版本和插件要求）；
- 第一次被标记的时间、最近检查时间、连续尝试次数。

以后每次自检都会重新查询这些插件。检测到可安装的新版就直接更新，成功后把它的标记删掉。插件被卸载、已经是最新，或不再需要追踪时，标记也会自动清除。更新失败时如果旧版回滚也失败，会额外标 `restoreFailed: true`。

`history` 只留最近的更新、新标记、失败记录；`lastRun` 是最近一轮的完整报告。

## 给 Agent 用的工具

- `plugin_auto_update_status`：看上次自检结果、当前追踪标记和最近历史。可选参数 `historyLimit`（0–100，默认 10）。
- `plugin_auto_update_check`：立刻跑一轮完整自检并自动更新，返回本轮报告。

## 配置（可选）

在 profile 的 `cordis.patch.yml` 里给 id `plugin-auto-updater` 加 `config`，不写就用默认值：

```yaml
- id: plugin-auto-updater
  name: '@amane779/dsh-plugin-auto-updater'
  config:
    includePrerelease: false   # true = 稳定版也自动升预发布版
    startupDelayMs: 15000      # 启动后延迟多久首次自检
    debounceMs: 6000           # 插件变动后等多久再自检
    intervalMinutes: 360       # 定时自检间隔，0 = 关闭定时
    maxHistory: 100            # 最多保留多少条历史（10–500）
```

## 文件

- `index.js`：DSH Host 接线、事件、定时器、两个工具。
- `lib/updater.js`：纯逻辑：版本筛选、更新、结果分类、追踪状态、原子写状态文件。
- `data/state.json`：运行后生成的状态与追踪标记。
- `test/updater.test.mjs`：`node --test` 单元测试，用假的插件管理器覆盖更新、拦截、失败回滚、下一轮重试。

更新成功后，有的插件需要重启 DSH 才能生效，报告里会写 `needsRestart: true`。
