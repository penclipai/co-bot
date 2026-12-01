#!/usr/bin/env node
/**
 * co-bot 跨平台后台守护与开机自启管理脚本（Linux / macOS / Windows 通用）：
 *   node scripts/daemon.ts <start|stop|restart|status|logs|install-service|uninstall-service> [--all] [--dry] [--config ...]
 */
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, isPathLikeSpecifier, loadConfig } from '../src/config.ts';
import { resolveChannelSpec } from '../src/plugins/channel-loader.ts';
import type { AppConfig } from '../src/types.ts';
import {
  ensureOpenMausBot,
  isLoopbackUrl,
  isPidAlive,
  printManagedLogs,
  probeHostOf,
  probeHttpJson,
  readPidFile,
  spawnManagedProcess,
  stopManagedProcess,
  stopOpenMausBot,
  tailLogLines,
} from './omb.ts';
import { installService, uninstallService } from './service.ts';

const ACTIONS = new Set(['start', 'stop', 'restart', 'status', 'logs', 'install-service', 'uninstall-service']);
const VALUE_FLAGS = new Set([
  '--config',
  '--port',
  '--omb',
  '--omb-token',
  '--channel',
  '--restart-delay-ms',
  '--check-interval-ms',
  '--startup-grace-ms',
  '--hang-threshold',
  '--disconnect-threshold',
  '--stable-ms',
]);

function parseArgs(argv: string[]) {
  let action = '';
  let help = false;
  let all = false;
  let dry = false;
  let permanent = false;
  let noWatchdog = false;
  const extraArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { help = true; continue; }
    if (a === '--all') { all = true; continue; }
    if (a === '--dry' || a === '--dry-run') { dry = true; continue; }
    if (a === '--permanent' || a === '--force') { permanent = true; continue; }
    if (a === '--no-watchdog') { noWatchdog = true; continue; }
    if (VALUE_FLAGS.has(a) && argv[i + 1] !== undefined) {
      let val = argv[++i];
      if (a === '--config' || (a === '--channel' && isPathLikeSpecifier(val))) {
        val = path.resolve(process.cwd(), val);
      }
      extraArgs.push(a, val);
      continue;
    }
    if (!a.startsWith('-')) {
      if (!action && ACTIONS.has(a)) {
        action = a;
        continue;
      }
      if (!action) {
        throw new Error(`未知子命令「${a}」，支持：${[...ACTIONS].join(', ')}`);
      }
    }
    extraArgs.push(a);
  }

  return { action: action || 'start', help, all, dry, permanent, noWatchdog, extraArgs };
}

function usage(): void {
  console.log([
    '用法：node scripts/daemon.ts <start|stop|restart|status|logs|install-service|uninstall-service> [参数]',
    '  npm run daemon                          # 启动看门狗守护后台（崩溃/假死/npm run stop 后自动拉起恢复）',
    '  npm run daemon -- start --no-watchdog   # 无看门狗单进程启动（仅调试用）',
    '  npm run restart                         # 平滑重启 co-bot（由看门狗安全重建）',
    '  npm run stop [-- --all]                 # 仅停止主进程（看门狗将在 ~2s 内自动恢复，加 --all 含 OpenMausBot）',
    '  npm run stop -- --permanent [--all]     # 彻底永久停机（先停看门狗再停主进程）',
    '  npm run status                          # 查看看门狗、co-bot 与通道连通状态',
    '  npm run daemon -- install-service       # 安装 OS 无条件保活开机自启服务（支持 --dry 仅预览）',
    '  npm run daemon -- uninstall-service     # 卸载 OS 开机自启服务（支持 --dry 仅预览）',
    '可选参数：--config <path> --port <port> --omb <url> --channel <sim|./im-plugin.ts> --dry --permanent --no-watchdog',
  ].join('\n'));
}

async function startDaemon(
  cfg: AppConfig,
  {
    pidFile,
    logFile,
    errFile,
    watchdogPidFile,
    watchdogLogFile,
    watchdogErrFile,
    noWatchdog = false,
    extraArgs,
  }: {
    pidFile: string;
    logFile: string;
    errFile: string;
    watchdogPidFile: string;
    watchdogLogFile: string;
    watchdogErrFile: string;
    noWatchdog?: boolean;
    extraArgs: string[];
  },
): Promise<void> {
  if (!noWatchdog) {
    const oldWatchdogPid = readPidFile(watchdogPidFile);
    if (oldWatchdogPid && isPidAlive(oldWatchdogPid)) {
      const cPid = readPidFile(pidFile);
      console.log(`ℹ co-bot 看门狗已在运行（watchdog PID ${oldWatchdogPid}${cPid && isPidAlive(cPid) ? `，co-bot PID ${cPid}` : ''}）`);
      return;
    }
    fs.rmSync(watchdogPidFile, { force: true });
  } else {
    const oldPid = readPidFile(pidFile);
    if (oldPid && isPidAlive(oldPid)) {
      console.log(`ℹ co-bot 已在运行（PID ${oldPid}）`);
      return;
    }
    fs.rmSync(pidFile, { force: true });
  }

  if (cfg.openmausbot.autoStart !== false && isLoopbackUrl(cfg.openmausbot.url)) {
    try {
      await ensureOpenMausBot(cfg);
    } catch (e) {
      console.warn(`⚠ 自动拉起 OpenMausBot 失败：${e instanceof Error ? e.message : e}（继续启动 co-bot 并自动重连）`);
    }
  }

  const probeHost = probeHostOf(cfg.web.host);
  const baseUrl = `http://${probeHost}:${cfg.web.port}`;
  const healthUrl = `${baseUrl}/api/health`;
  const chan = resolveChannelSpec(cfg);
  const endpointHint = chan.name === 'sim'
    ? `自聊模拟 ${baseUrl}/sim（诊断台 ${baseUrl}/debug）`
    : `本地诊断台 ${baseUrl}/debug`;

  if (!noWatchdog) {
    const { pid: wPid } = await spawnManagedProcess({
      name: 'co-bot 看门狗',
      cmd: process.execPath,
      args: ['--no-deprecation', path.join(APP_ROOT, 'scripts', 'watchdog.ts'), ...extraArgs],
      cwd: APP_ROOT,
      pidFile: watchdogPidFile,
      logFile: watchdogLogFile,
      errFile: watchdogErrFile,
      healthUrl,
      timeoutMs: 12_000,
      pollIntervalMs: 120,
    });
    const outTail = tailLogLines(logFile, 8);
    if (outTail) console.log(outTail);
    const cobotPid = readPidFile(pidFile);
    console.log(`✓ co-bot 已启动（PID ${cobotPid || '?'}，🛡️ 看门狗 PID ${wPid} 守护中，${endpointHint}）`);
    return;
  }

  const { pid } = await spawnManagedProcess({
    name: 'co-bot',
    cmd: process.execPath,
    args: ['--no-deprecation', path.join(APP_ROOT, 'src', 'index.ts'), ...extraArgs],
    cwd: APP_ROOT,
    pidFile,
    logFile,
    errFile,
    healthUrl,
    timeoutMs: 8000,
    pollIntervalMs: 120,
  });

  const outTail = tailLogLines(logFile, 8);
  if (outTail) console.log(outTail);
  console.log(`✓ co-bot 已启动（PID ${pid}，${endpointHint}）`);
}

interface DaemonStatusResp {
  ok?: boolean;
  openmausbot?: { ok?: boolean; version?: string; desktopManaged?: boolean; paired?: boolean; error?: string };
  channel?: { name?: string; status?: { connected?: boolean } };
  im?: { kind?: string; connected?: boolean };
}

async function statusDaemon(cfg: AppConfig, pidFile: string, watchdogPidFile: string): Promise<void> {
  const pid = readPidFile(pidFile);
  const alive = Boolean(pid && isPidAlive(pid));
  const wPid = readPidFile(watchdogPidFile);
  const wAlive = Boolean(wPid && isPidAlive(wPid));
  if (wPid && !wAlive) fs.rmSync(watchdogPidFile, { force: true });

  const baseUrl = `http://${probeHostOf(cfg.web.host)}:${cfg.web.port}`;
  let st: DaemonStatusResp | null = null;
  try {
    st = await probeHttpJson<DaemonStatusResp>(`${baseUrl}/api/status`, 1500);
  } catch { /* unreachable */ }

  const guardTag = wAlive ? `，🛡️ 看门狗 PID ${wPid} 守护中` : '';

  if (alive && st?.ok) {
    const omb = st.openmausbot;
    const ombSummary = omb?.ok
      ? `OpenMausBot v${omb.version ?? '?'}（${omb.desktopManaged ? (omb.paired ? '桌面端已配对' : '桌面端未配对') : 'CLI 模式'}）`
      : `OpenMausBot 离线（${omb?.error || '未连接'}）`;
    const chName = st.channel?.name || st.im?.kind;
    const chConnected = st.channel?.status?.connected ?? st.im?.connected;
    const imSummary = chName && chName !== 'sim'
      ? `，通道 ${chName}: ${chConnected ? '已连接' : '重连中'}`
      : '';
    console.log(`🟢 co-bot 运行中（PID ${pid}，${baseUrl}，${ombSummary}${imSummary}${guardTag}）`);
    return;
  }
  if (alive) {
    console.log(`🟡 co-bot 进程存在（PID ${pid}${guardTag}），但 ${baseUrl}/api/status 暂未就绪`);
    return;
  }
  if (pid) fs.rmSync(pidFile, { force: true });
  if (wAlive) {
    console.log(`🟡 co-bot 正在由看门狗自动拉起恢复（🛡️ 看门狗 PID ${wPid} 运行中）`);
    return;
  }
  if (st?.ok) {
    console.log(`🟡 ${baseUrl} 已有 co-bot 在线（非本 PID 文件托管）`);
    return;
  }
  console.log('⚪ co-bot 未运行');
  process.exitCode = 1;
}

function logsDaemon(logFile: string, errFile: string, watchdogLogFile: string): void {
  printManagedLogs(logFile, errFile, 40);
  const wTail = tailLogLines(watchdogLogFile, 20);
  if (wTail) console.log(`=== ${watchdogLogFile} ===\n${wTail}`);
}

async function waitForWatchdogRespawn(
  cfg: AppConfig,
  pidFile: string,
  oldPid: number | null,
  timeoutMs = 12_000,
): Promise<number> {
  const healthUrl = `http://${probeHostOf(cfg.web.host)}:${cfg.web.port}/api/health`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const curPid = readPidFile(pidFile);
    if (curPid && curPid !== oldPid && isPidAlive(curPid)) {
      try {
        const h = await probeHttpJson<{ ok?: boolean }>(healthUrl, 600);
        if (h?.ok !== false) return curPid;
      } catch { /* wait */ }
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`等待看门狗拉起新 co-bot 超时（>${timeoutMs}ms）`);
}

async function main(): Promise<void> {
  const { action, help, all, dry, permanent, noWatchdog, extraArgs } = parseArgs(process.argv.slice(2));
  if (help) {
    usage();
    return;
  }

  const cfg = loadConfig(extraArgs);
  const pidFile = path.join(cfg.dataDir, 'cobot.pid');
  const logFile = path.join(cfg.dataDir, 'cobot.log');
  const errFile = path.join(cfg.dataDir, 'cobot.err.log');
  const watchdogPidFile = path.join(cfg.dataDir, 'watchdog.pid');
  const watchdogLogFile = path.join(cfg.dataDir, 'watchdog.log');
  const watchdogErrFile = path.join(cfg.dataDir, 'watchdog.err.log');

  if (action === 'install-service') {
    installService(cfg, { dry, extraArgs });
  } else if (action === 'uninstall-service') {
    uninstallService(cfg, { dry, extraArgs });
  } else if (action === 'stop') {
    if (permanent) {
      await stopManagedProcess({ name: 'co-bot 看门狗', pidFile: watchdogPidFile });
      await stopManagedProcess({ name: 'co-bot', pidFile });
      if (all) await stopOpenMausBot(cfg);
    } else {
      await stopManagedProcess({ name: 'co-bot', pidFile });
      if (all) await stopOpenMausBot(cfg);
      const wPid = readPidFile(watchdogPidFile);
      if (wPid && isPidAlive(wPid)) {
        console.log(`🛡️ 看门狗仍在运行（PID ${wPid}），co-bot 将自动拉起恢复；如需彻底永久停机，请执行：npm run stop -- --permanent`);
      }
    }
  } else if (action === 'restart') {
    const wPid = readPidFile(watchdogPidFile);
    if (wPid && isPidAlive(wPid) && !noWatchdog) {
      const oldPid = readPidFile(pidFile);
      await stopManagedProcess({ name: 'co-bot', pidFile });
      const newPid = await waitForWatchdogRespawn(cfg, pidFile, oldPid);
      console.log(`✓ co-bot 已由看门狗重启（PID ${newPid}，🛡️ 看门狗 PID ${wPid}）`);
    } else {
      await stopManagedProcess({ name: 'co-bot', pidFile });
      await startDaemon(cfg, {
        pidFile,
        logFile,
        errFile,
        watchdogPidFile,
        watchdogLogFile,
        watchdogErrFile,
        noWatchdog,
        extraArgs,
      });
    }
  } else if (action === 'status') {
    await statusDaemon(cfg, pidFile, watchdogPidFile);
  } else if (action === 'logs') {
    logsDaemon(logFile, errFile, watchdogLogFile);
  } else {
    await startDaemon(cfg, {
      pidFile,
      logFile,
      errFile,
      watchdogPidFile,
      watchdogLogFile,
      watchdogErrFile,
      noWatchdog,
      extraArgs,
    });
  }
}

main().catch((e: unknown) => {
  console.error(`[daemon] ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
