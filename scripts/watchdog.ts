#!/usr/bin/env node
/**
 * co-bot 无条件进程保活看门狗（零外部依赖，Linux / macOS / Windows 通用）：
 *   node scripts/watchdog.ts [--config ...] [--restart-delay-ms 2000] [--check-interval-ms 30000]
 *
 * 特性：
 *   1. 单例守护（data/watchdog.pid），避免 Task Scheduler / 手动重复拉起产生多实例；
 *   2. 无条件拉起（exit code 0 含 `npm run stop` 同样拉起），支持连续快速退出指数退避与稳定运行复位；
 *   3. 固定向子进程传入 `--ensure-omb`，即使执行了 `npm run stop -- --all` 也能连带恢复本机 OpenMausBot CLI；
 *   4. 定时 HTTP 探活 `/api/status`，连续超时/报错或长期断连时主动强杀并重启子进程，防止事件循环假死。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_ROOT, isPathLikeSpecifier, loadConfig } from '../src/config.ts';
import {
  isPidAlive,
  probeHostOf,
  probeHttpJson,
  readPidFile,
  rotateLogIfNeeded,
} from './omb.ts';

export const DEFAULT_BACKOFF_MS = [2000, 5000, 15_000, 30_000, 60_000] as const;

const FORWARD_VALUE_FLAGS = new Set(['--config', '--port', '--omb', '--omb-token', '--channel']);
const WATCHDOG_VALUE_FLAGS = new Set([
  '--restart-delay-ms',
  '--check-interval-ms',
  '--startup-grace-ms',
  '--hang-threshold',
  '--disconnect-threshold',
  '--stable-ms',
]);

export interface WatchdogConfig {
  extraArgs: string[];
  restartDelayMs?: number;
  checkIntervalMs: number;
  startupGraceMs: number;
  hangThreshold: number;
  disconnectThreshold: number;
  stableMs: number;
  help: boolean;
}

function readNumOption(raw: unknown, fallback: number, min = 0): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

export function computeBackoffMs(attemptIndex: number, baseDelayMs?: number): number {
  const idx = Math.max(0, Math.floor(attemptIndex));
  if (baseDelayMs !== undefined && Number.isFinite(baseDelayMs) && baseDelayMs > 0) {
    return Math.min(60_000, Math.round(baseDelayMs * (2 ** Math.min(idx, 5))));
  }
  return DEFAULT_BACKOFF_MS[Math.min(idx, DEFAULT_BACKOFF_MS.length - 1)];
}

export function parseWatchdogArgs(
  argv: string[],
  { cwd = process.cwd(), env = process.env }: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): WatchdogConfig {
  let help = false;
  const extraArgs: string[] = [];
  let restartDelayMs = env.COBOT_WATCHDOG_RESTART_MS
    ? readNumOption(env.COBOT_WATCHDOG_RESTART_MS, 0, 1) || undefined
    : undefined;
  let checkIntervalMs = readNumOption(env.COBOT_WATCHDOG_CHECK_MS, 30_000, 0);
  let startupGraceMs = readNumOption(env.COBOT_WATCHDOG_GRACE_MS, 15_000, 0);
  let hangThreshold = readNumOption(env.COBOT_WATCHDOG_HANG_THRESHOLD, 3, 1);
  let disconnectThreshold = readNumOption(env.COBOT_WATCHDOG_DISCONNECT_THRESHOLD, 10, 1);
  let stableMs = readNumOption(env.COBOT_WATCHDOG_STABLE_MS, 60_000, 0);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { help = true; continue; }
    if (WATCHDOG_VALUE_FLAGS.has(a) && argv[i + 1] !== undefined) {
      const val = argv[++i];
      if (a === '--restart-delay-ms') {
        const parsed = readNumOption(val, 0, 1);
        restartDelayMs = parsed > 0 ? parsed : undefined;
      } else if (a === '--check-interval-ms') {
        checkIntervalMs = readNumOption(val, checkIntervalMs, 0);
      } else if (a === '--startup-grace-ms') {
        startupGraceMs = readNumOption(val, startupGraceMs, 0);
      } else if (a === '--hang-threshold') {
        hangThreshold = readNumOption(val, hangThreshold, 1);
      } else if (a === '--disconnect-threshold') {
        disconnectThreshold = readNumOption(val, disconnectThreshold, 1);
      } else if (a === '--stable-ms') {
        stableMs = readNumOption(val, stableMs, 0);
      }
      continue;
    }
    if (FORWARD_VALUE_FLAGS.has(a) && argv[i + 1] !== undefined) {
      let val = argv[++i];
      if (a === '--config' || (a === '--channel' && isPathLikeSpecifier(val))) {
        val = path.resolve(cwd, val);
      }
      extraArgs.push(a, val);
      continue;
    }
    if (a === '--ensure-omb') continue;
    extraArgs.push(a);
  }

  return {
    extraArgs,
    restartDelayMs,
    checkIntervalMs,
    startupGraceMs,
    hangThreshold,
    disconnectThreshold,
    stableMs,
    help,
  };
}

interface WatchdogStatusResp {
  ok?: boolean;
  bridge?: { connected?: boolean };
  channel?: { name?: string; status?: { connected?: boolean } };
  im?: { kind?: string; connected?: boolean };
}

function removePidIfMatch(pidFile: string, expectedPid: number): void {
  try {
    const cur = readPidFile(pidFile);
    if (cur === expectedPid || !cur) {
      fs.rmSync(pidFile, { force: true });
    }
  } catch { /* ignore */ }
}

async function killPidTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ESRCH') return;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 80));
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch { /* ignore */ }
  }
}

export async function runWatchdog(opts: Partial<WatchdogConfig> = {}): Promise<void> {
  const parsed = opts.extraArgs
    ? {
        extraArgs: opts.extraArgs,
        restartDelayMs: opts.restartDelayMs,
        checkIntervalMs: opts.checkIntervalMs ?? 30_000,
        startupGraceMs: opts.startupGraceMs ?? 15_000,
        hangThreshold: opts.hangThreshold ?? 3,
        disconnectThreshold: opts.disconnectThreshold ?? 10,
        stableMs: opts.stableMs ?? 60_000,
        help: false,
      }
    : parseWatchdogArgs(process.argv.slice(2));

  const cfg = loadConfig(parsed.extraArgs);
  fs.mkdirSync(cfg.dataDir, { recursive: true });

  const watchdogPidFile = path.join(cfg.dataDir, 'watchdog.pid');
  const cobotPidFile = path.join(cfg.dataDir, 'cobot.pid');
  const logFile = path.join(cfg.dataDir, 'cobot.log');
  const errFile = path.join(cfg.dataDir, 'cobot.err.log');
  const probeUrl = `http://${probeHostOf(cfg.web.host)}:${cfg.web.port}/api/status`;

  const oldWatchdogPid = readPidFile(watchdogPidFile);
  if (oldWatchdogPid && oldWatchdogPid !== process.pid && isPidAlive(oldWatchdogPid)) {
    console.log(`ℹ co-bot 看门狗已在运行（PID ${oldWatchdogPid}）`);
    return;
  }
  fs.writeFileSync(watchdogPidFile, `${process.pid}\n`, 'utf8');

  const wlog = (msg: string) => {
    console.log(`[${new Date().toISOString()}] [watchdog] ${msg}`);
  };

  let shuttingDown = false;
  let activeChild: ChildProcess | null = null;
  let activePid = 0;
  let childStartedAt = Date.now();
  let fastCrashCount = 0;
  let healthFails = 0;
  let disconnectCount = 0;
  let respawnTimer: NodeJS.Timeout | null = null;
  let adoptTimer: NodeJS.Timeout | null = null;
  let healthTimer: NodeJS.Timeout | null = null;
  let probing = false;
  let resolveDone: (() => void) | null = null;

  const entryScript = path.join(APP_ROOT, 'src', 'index.ts');

  const scheduleRespawn = (delayMs: number, reason: string) => {
    if (shuttingDown || respawnTimer) return;
    wlog(`${reason}，将在 ${delayMs}ms 后自动拉起恢复…`);
    respawnTimer = setTimeout(() => {
      respawnTimer = null;
      if (!shuttingDown) startOrAdopt();
    }, delayMs);
  };

  const spawnChild = () => {
    if (shuttingDown) return;
    rotateLogIfNeeded(logFile);
    rotateLogIfNeeded(errFile);
    const outFd = fs.openSync(logFile, 'a');
    const errFd = fs.openSync(errFile, 'a');
    let child: ChildProcess;
    try {
      child = spawn(
        process.execPath,
        ['--no-deprecation', entryScript, '--ensure-omb', ...parsed.extraArgs],
        {
          cwd: APP_ROOT,
          env: process.env,
          detached: false,
          stdio: ['ignore', outFd, errFd],
          windowsHide: true,
        },
      );
    } finally {
      fs.closeSync(outFd);
      fs.closeSync(errFd);
    }

    activeChild = child;
    activePid = child.pid ?? 0;
    childStartedAt = Date.now();
    healthFails = 0;
    disconnectCount = 0;
    if (activePid > 0) {
      fs.writeFileSync(cobotPidFile, `${activePid}\n`, 'utf8');
      wlog(`已拉起 co-bot（PID ${activePid}）`);
    }

    child.once('error', (err) => {
      wlog(`拉起 co-bot 失败：${err.message}`);
    });

    child.once('exit', (code, signal) => {
      const exitedPid = child.pid ?? activePid;
      if (activeChild === child) {
        activeChild = null;
        activePid = 0;
      }
      if (exitedPid > 0) removePidIfMatch(cobotPidFile, exitedPid);
      if (shuttingDown) {
        resolveDone?.();
        return;
      }
      const uptime = Date.now() - childStartedAt;
      if (uptime >= parsed.stableMs) {
        fastCrashCount = 0;
      }
      const delayMs = computeBackoffMs(fastCrashCount, parsed.restartDelayMs);
      if (uptime < parsed.stableMs) {
        fastCrashCount += 1;
      }
      scheduleRespawn(
        delayMs,
        `co-bot 已退出（PID ${exitedPid || '?'}, code=${code ?? 'null'}, signal=${signal ?? 'null'}, uptime=${Math.round(uptime / 1000)}s）`,
      );
    });
  };

  const startOrAdopt = () => {
    if (shuttingDown) return;
    const existingPid = readPidFile(cobotPidFile);
    if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
      activeChild = null;
      activePid = existingPid;
      childStartedAt = Date.now();
      healthFails = 0;
      disconnectCount = 0;
      wlog(`接管已在运行的 co-bot 进程（PID ${existingPid}）`);
      const pollMs = Math.min(1000, Math.max(150, parsed.checkIntervalMs || 1000));
      adoptTimer = setInterval(() => {
        if (shuttingDown) {
          if (adoptTimer) { clearInterval(adoptTimer); adoptTimer = null; }
          return;
        }
        if (!isPidAlive(existingPid)) {
          if (adoptTimer) { clearInterval(adoptTimer); adoptTimer = null; }
          activePid = 0;
          removePidIfMatch(cobotPidFile, existingPid);
          const delayMs = computeBackoffMs(0, parsed.restartDelayMs);
          scheduleRespawn(delayMs, `被接管的 co-bot（PID ${existingPid}）已退出`);
        }
      }, pollMs);
      adoptTimer.unref?.();
      return;
    }
    spawnChild();
  };

  if (parsed.checkIntervalMs > 0) {
    healthTimer = setInterval(async () => {
      if (shuttingDown || probing || !activePid || !isPidAlive(activePid)) return;
      if (Date.now() - childStartedAt < parsed.startupGraceMs) return;
      probing = true;
      try {
        const st = await probeHttpJson<WatchdogStatusResp>(probeUrl, 5000);
        if (!st?.ok) {
          throw new Error('/api/status returned ok != true');
        }
        healthFails = 0;
        const chName = st.channel?.name || st.im?.kind;
        const chDown = Boolean(
          chName
          && chName !== 'sim'
          && (st.channel?.status?.connected === false || st.im?.connected === false),
        );
        const bridgeDown = st.bridge?.connected === false;
        if (bridgeDown || chDown) {
          disconnectCount += 1;
          if (disconnectCount >= parsed.disconnectThreshold) {
            const targetPid = activePid;
            disconnectCount = 0;
            wlog(`检测到通道/桥接连续 ${parsed.disconnectThreshold} 次断连，准备重启 co-bot（PID ${targetPid}）…`);
            await killPidTree(targetPid);
          }
        } else {
          disconnectCount = 0;
        }
      } catch (e) {
        if (shuttingDown || !activePid || !isPidAlive(activePid)) return;
        healthFails += 1;
        if (healthFails >= parsed.hangThreshold) {
          const targetPid = activePid;
          healthFails = 0;
          wlog(`探活连续失败 ${parsed.hangThreshold} 次（${e instanceof Error ? e.message : String(e)}），判定假死并强制重启 PID ${targetPid}…`);
          await killPidTree(targetPid);
        }
      } finally {
        probing = false;
      }
    }, parsed.checkIntervalMs);
    healthTimer.unref?.();
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    wlog('收到永久停机信号，正在退出看门狗与 co-bot…');
    if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
    if (adoptTimer) { clearInterval(adoptTimer); adoptTimer = null; }
    if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
    const targetPid = activeChild?.pid || activePid;
    if (targetPid > 0) {
      await killPidTree(targetPid);
      removePidIfMatch(cobotPidFile, targetPid);
    }
    removePidIfMatch(watchdogPidFile, process.pid);
    resolveDone?.();
  };

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      shutdown().catch(() => { resolveDone?.(); });
    });
  }

  startOrAdopt();
  await new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
}

function usage(): void {
  console.log([
    '用法：node scripts/watchdog.ts [options]',
    '  --config <path>              指定配置文件',
    '  --restart-delay-ms <ms>      基础拉起退避延迟（默认按 2s/5s/15s/30s/60s 阶梯）',
    '  --check-interval-ms <ms>     /api/status 探活周期（默认 30000，0 关闭）',
    '  --startup-grace-ms <ms>      启动后探活宽限期（默认 15000）',
    '  --hang-threshold <n>         连续探活失败阈值（默认 3）',
    '  --disconnect-threshold <n>   连续断连阈值（默认 10）',
    '  --stable-ms <ms>             稳定运行复位退避阈值（默认 60000）',
  ].join('\n'));
}

const isDirect = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const opts = parseWatchdogArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
  } else {
    runWatchdog(opts).catch((e: unknown) => {
      console.error(`[watchdog] ${e instanceof Error ? (e.stack || e.message) : String(e)}`);
      process.exitCode = 1;
    });
  }
}
