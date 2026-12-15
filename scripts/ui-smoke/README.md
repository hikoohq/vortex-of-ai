# Hikoo 隔离启动

从 Vortex 仓根目录执行。开发版使用当前工作树的 Electron 和编译产物。已有 Hikoo 主应用或独立插件包可通过 `--app` 指向单独的暂存副本。

```sh
pnpm install --frozen-lockfile
pnpm build
node scripts/ui-smoke/launch-isolated.mjs start
node scripts/ui-smoke/launch-isolated.mjs start --app "$STAGED_APP" --bundled-plugins "$BUNDLED_PLUGINS"
node scripts/ui-smoke/launch-isolated.mjs status --dir "$ROOT_DIR"
node scripts/ui-smoke/launch-isolated.mjs stop --dir "$ROOT_DIR"
node scripts/ui-smoke/launch-isolated.mjs stop --dir "$ROOT_DIR" --cleanup
```

每条命令输出一行 JSON。Hikoo 主窗口加载并显示后，`start` 返回成功。将返回的 `rootDir` 用于后续命令。用 `electronPid` 定位窗口，用 `logFile` 查阅启动和渲染错误。暂存包须包含这套就绪信号。

默认使用短临时目录。可用 `--dir` 指定短路径上的新目录或空的私有目录。隔离目录包含 `HOME`、`HIKOO_HOME`、`HIKOO_PRIVATE_HOME`、`TMPDIR` 和 Electron 的用户数据。启动时关闭 LaunchAgent 与应用自启。插件目录使用常规签名安装流程。可用 `--timeout-ms` 调整启动等待时间。

开发版也可用现有 `HIKOO_ADAPTER_PACKAGES=/path/to/built-plugin` 入口载入本地开发构建。

退出时先让 Electron 关闭，再结束本次启动独占的辅助进程。组内进程全部退出后才报告成功。`--cleanup` 会移除由启动器创建的隔离目录及日志。调用者预先创建的目录予以保留。

构建后执行 `node --test scripts/ui-smoke/launch-isolated.test.mjs`，可验证启动状态、目录与环境、错误日志、签名测试插件的真实安装和进程组清理。也可随 `pnpm verify` 执行。
