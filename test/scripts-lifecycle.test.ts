import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { APP_ROOT } from '../src/config.ts';
import { OpenMausBotClient } from '../src/openmausbot/client.ts';
import { isLoopbackUrl, findOpenMausBotServer, ensureOpenMausBot, readPidFile, isPidAlive } from '../scripts/omb.ts';
import { computeBackoffMs, DEFAULT_BACKOFF_MS, parseWatchdogArgs } from '../scripts/watchdog.ts';
import { getFreePort, startMockOmb } from './helpers/mock-omb.ts';

const execFileAsync = promisify(execFile);

test('cross-platform: patchBot, downloadMessageFile path basename on Windows/POSIX, check --fix-cli', async () => {
  const omb = await startMockOmb(
    [{ id: 'b1', name: 'MausBot', threadId: 't1', chiefOfStaff: true, computer: 'local' }],
    { desktopManaged: false },
  );
  const csv = Buffer.from('a,b\n1,2\n', 'utf8');
  omb.setMedia('m1', 'C:\\out\\report.csv', { buf: csv, mime: 'text/csv' });
  omb.setMedia('m1', '/tmp/out/report.csv', { buf: csv, mime: 'text/csv' });

  const client = new OpenMausBotClient({ baseUrl: omb.baseUrl });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omb-check-cli-'));
  const tmpCfg = path.join(tmpDir, 'config.json');
  fs.writeFileSync(tmpCfg, JSON.stringify({ channel: { use: 'sim' }, openmausbot: { url: omb.baseUrl }, dataDir: path.join(tmpDir, 'data') }));

  try {
    const winRes = await client.downloadMessageFile('t1', 'm1', 'C:\\out\\report.csv');
    const posixRes = await client.downloadMessageFile('t1', 'm1', '/tmp/out/report.csv');
    assert.equal(winRes.name, 'report.csv');
    assert.equal(posixRes.name, 'report.csv');

    const p1 = await client.patchBot('b1', { computer: 'off' });
    assert.equal(p1.bot!.computer, 'off');
    await client.patchBot('b1', { computer: 'local' });

    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(APP_ROOT, 'scripts', 'check.ts'), '--fix-cli', '--omb', omb.baseUrl, '--config', tmpCfg],
      { cwd: os.tmpdir() },
    );
    assert.match(stdout, /CLI 模式/);
    assert.match(stdout, /computer 设为 off/);

    const after = await client.listBots();
    assert.equal(after.bots![0].computer, 'off');
  } finally {
    await omb.close();
  }
});

test('scripts/watchdog.ts: computeBackoffMs and parseWatchdogArgs handle defaults and overrides', () => {
  assert.deepEqual([...DEFAULT_BACKOFF_MS], [2000, 5000, 15_000, 30_000, 60_000]);
  assert.equal(computeBackoffMs(0), 2000);
  assert.equal(computeBackoffMs(1), 5000);
  assert.equal(computeBackoffMs(4), 60_000);
  assert.equal(computeBackoffMs(99), 60_000);
  assert.equal(computeBackoffMs(0, 150), 150);
  assert.equal(computeBackoffMs(2, 150), 600);

  const parsed = parseWatchdogArgs(
    ['--config', './cfg.json', '--restart-delay-ms', '250', '--check-interval-ms', '5000', '--hang-threshold', '4', '--port', '9001'],
    { cwd: '/tmp/ws', env: {} },
  );
  assert.equal(parsed.restartDelayMs, 250);
  assert.equal(parsed.checkIntervalMs, 5000);
  assert.equal(parsed.hangThreshold, 4);
  assert.deepEqual(parsed.extraArgs, ['--config', path.resolve('/tmp/ws', './cfg.json'), '--port', '9001']);
});

test('scripts/daemon.ts: watchdog guards against npm run stop & crash, supports restart, and stops on --permanent', async () => {
  const omb = await startMockOmb([{ id: 'b1', name: 'MausBot', threadId: 't1', chiefOfStaff: true }]);
  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-daemon-'));
  const tmpCfg = path.join(tmpDir, 'config.json');
  const dataDir = path.join(tmpDir, 'data');
  fs.writeFileSync(tmpCfg, JSON.stringify({
    openmausbot: { url: omb.baseUrl, autoStart: false },
    channel: { use: 'sim' },
    web: { host: '127.0.0.1', port },
    dataDir,
  }));

  const daemonScript = path.join(APP_ROOT, 'scripts', 'daemon.ts');
  const pidFile = path.join(dataDir, 'cobot.pid');
  const watchdogPidFile = path.join(dataDir, 'watchdog.pid');
  const until = async (fn: () => Promise<boolean> | boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error('timeout waiting for condition');
  };

  try {
    const startRes = await execFileAsync(
      process.execPath,
      [daemonScript, 'start', '--config', tmpCfg, '--restart-delay-ms', '150', '--check-interval-ms', '0'],
      { cwd: os.tmpdir() },
    );
    assert.match(startRes.stdout, /已启动/);
    assert.match(startRes.stdout, /看门狗/);

    const pid1 = readPidFile(pidFile)!;
    const wPid = readPidFile(watchdogPidFile)!;
    assert.ok(pid1 > 0 && isPidAlive(pid1));
    assert.ok(wPid > 0 && isPidAlive(wPid));

    const st = await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json()) as {
      ok: boolean;
      watchdog?: { active?: boolean; pid?: number | null };
    };
    assert.equal(st.ok, true);
    assert.equal(st.watchdog?.active, true);
    assert.equal(st.watchdog?.pid, wPid);

    const statusRes = await execFileAsync(process.execPath, [daemonScript, 'status', '--config', tmpCfg], { cwd: os.tmpdir() });
    assert.match(statusRes.stdout, /运行中/);
    assert.match(statusRes.stdout, /看门狗/);

    // 普通 stop（即 npm run stop）仅停主进程，看门狗仍存活并自动拉起新 co-bot
    const stopRes = await execFileAsync(process.execPath, [daemonScript, 'stop', '--config', tmpCfg], { cwd: os.tmpdir() });
    assert.match(stopRes.stdout, /看门狗仍在运行/);
    assert.equal(isPidAlive(wPid), true);

    await until(async () => {
      const p = readPidFile(pidFile);
      if (!p || p === pid1 || !isPidAlive(p)) return false;
      try {
        const h = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json()) as { ok: boolean };
        return h.ok === true;
      } catch {
        return false;
      }
    });
    const pid2 = readPidFile(pidFile)!;
    assert.notEqual(pid2, pid1);
    assert.equal(readPidFile(watchdogPidFile), wPid);

    // restart 通过看门狗重建新 PID 并保持看门狗稳定运行
    const restartRes = await execFileAsync(process.execPath, [daemonScript, 'restart', '--config', tmpCfg], { cwd: os.tmpdir() });
    assert.match(restartRes.stdout, /已由看门狗重启/);
    const pid3 = readPidFile(pidFile)!;
    assert.ok(pid3 > 0 && pid3 !== pid2 && isPidAlive(pid3));
    assert.equal(readPidFile(watchdogPidFile), wPid);

    // --permanent 彻底关闭看门狗与主进程，不再拉起
    await execFileAsync(process.execPath, [daemonScript, 'stop', '--permanent', '--config', tmpCfg], { cwd: os.tmpdir() });
    assert.equal(fs.existsSync(watchdogPidFile), false);
    assert.equal(fs.existsSync(pidFile), false);
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    await execFileAsync(process.execPath, [daemonScript, 'stop', '--permanent', '--config', tmpCfg], { cwd: os.tmpdir() }).catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await omb.close();
  }
});

test('scripts/omb.ts: isLoopbackUrl, global CLI discovery, and ensureOpenMausBot CLI computer=off alignment', async () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:8799'), true);
  assert.equal(isLoopbackUrl('http://localhost:8799'), true);
  assert.equal(isLoopbackUrl('http://10.0.0.5:8799'), false);

  assert.equal(findOpenMausBotServer({ run: () => ({ status: 1, stdout: '' }), platform: 'linux' }), null);
  assert.deepEqual(
    findOpenMausBotServer({
      run: (cmd) => (cmd === 'openmausbot' ? { status: 0, stdout: '0.1.177\n' } : { status: 1, stdout: '' }),
      platform: 'linux',
    }),
    { kind: 'cli', command: 'openmausbot', version: '0.1.177' },
  );

  const posixPkg = path.join('/usr/local/lib/node_modules/openmausbot');
  const posixBin = '/usr/local/bin/openmausbot';
  const posixCli = path.join(posixPkg, 'cli.js');
  const posixEntry = path.join(posixPkg, 'dist-server', 'index.js');
  const posixStatic = path.join(posixPkg, 'dist');
  const posixSkills = path.join(posixPkg, 'skills');
  assert.deepEqual(
    findOpenMausBotServer({
      platform: 'linux',
      run: (cmd) => (cmd === 'openmausbot'
        ? { status: 0, stdout: '0.1.177\n' }
        : { status: 0, stdout: `${posixBin}\n` }),
      exists: (p) => new Set([posixBin, posixEntry, path.join(posixStatic, 'index.html'), posixSkills]).has(p),
      realpath: () => posixCli,
    }),
    { kind: 'node', entry: posixEntry, version: '0.1.177', staticDir: posixStatic, skillsDir: posixSkills },
  );

  const fakeNpmDir = path.join(os.tmpdir(), 'fake-npm-global');
  const winPkg = path.join(fakeNpmDir, 'node_modules', 'openmausbot');
  const winEntry = path.join(winPkg, 'dist-server', 'index.js');
  const winStatic = path.join(winPkg, 'dist');
  const winSkills = path.join(winPkg, 'skills');
  assert.deepEqual(
    findOpenMausBotServer({
      platform: 'win32',
      run: (cmd) => (cmd === 'cmd.exe'
        ? { status: 0, stdout: '0.1.177\r\n' }
        : { status: 0, stdout: `${path.join(fakeNpmDir, 'openmausbot.cmd')}\r\n` }),
      exists: (p) => new Set([winEntry, path.join(winStatic, 'index.html'), winSkills]).has(p),
    }),
    { kind: 'node', entry: winEntry, version: '0.1.177', staticDir: winStatic, skillsDir: winSkills },
  );

  const realFound = findOpenMausBotServer();
  assert.ok(realFound === null || realFound.kind === 'cli' || realFound.kind === 'node');

  const omb = await startMockOmb(
    [{ id: 'b1', name: 'MausBot', threadId: 't1', chiefOfStaff: true, computer: 'local' }],
    { desktopManaged: false },
  );
  const client = new OpenMausBotClient({ baseUrl: omb.baseUrl });
  const logs: string[] = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omb-ensure-'));

  try {
    const res1 = await ensureOpenMausBot(
      { openmausbot: { url: omb.baseUrl, autoStart: true, cliComputerOff: false }, dataDir },
      { log: (s) => logs.push(s) },
    );
    assert.deepEqual(res1, { running: true, started: false });
    assert.equal((await client.listBots()).bots![0].computer, 'local');

    const res2 = await ensureOpenMausBot(
      { openmausbot: { url: omb.baseUrl, autoStart: true, cliComputerOff: true }, dataDir },
      { log: (s) => logs.push(s) },
    );
    assert.deepEqual(res2, { running: true, started: false });
    assert.equal((await client.listBots()).bots![0].computer, 'off');
    assert.ok(logs.some((l) => l.includes('computer 设为 off')));
  } finally {
    await omb.close();
  }
});
