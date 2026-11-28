interface BfsResult<S> {
  model: string;
  statesExplored: number;
  transitionsExplored: number;
  violation: {
    invariant: string;
    detail: string;
    trace: string[];
    state: S;
  } | null;
}

function bfsExplore<S>(
  model: string,
  initial: S,
  encode: (s: S) => string,
  invariant: (s: S) => { name: string; detail: string } | null,
  step: (s: S) => Array<{ action: string; next: S }>,
  maxStates = 25_000,
): BfsResult<S> {
  const visited = new Set<string>();
  const queue: Array<{ state: S; trace: string[] }> = [{ state: initial, trace: [] }];
  visited.add(encode(initial));
  let transitionsExplored = 0;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const broken = invariant(cur.state);
    if (broken) {
      return {
        model,
        statesExplored: visited.size,
        transitionsExplored,
        violation: { invariant: broken.name, detail: broken.detail, trace: cur.trace, state: cur.state },
      };
    }
    for (const edge of step(cur.state)) {
      transitionsExplored += 1;
      const key = encode(edge.next);
      if (!visited.has(key)) {
        if (visited.size >= maxStates) {
          throw new Error(`Model "${model}" exceeded state bound ${maxStates}`);
        }
        visited.add(key);
        queue.push({ state: edge.next, trace: [...cur.trace, edge.action] });
      }
    }
  }
  return { model, statesExplored: visited.size, transitionsExplored, violation: null };
}

/* ---------- Model 1: Turn, Steer, Watcher & Versionless Needs-Input ---------- */

type MutTurn = 'clean' | 'duplicate_steer_tracker' | 'drop_completing_defer' | 'raw_versionless_cmp';

interface TurnState {
  phase: 'idle' | 'running' | 'needs_input_card' | 'completing' | 'done';
  jobState: 'running' | 'needs_input' | 'completed';
  jobVersion: 'v1' | 'none';
  awaitingResumeSentinel: 'unset' | 'v1' | 'final_sentinel';
  activeTrackers: number;
  steeredPending: boolean;
  sseSteerArrived: boolean;
  pendingFinalJob: boolean;
  emptyTurnAlerts: number;
  completeEntriesOnCard: number;
}

function checkTurnModel(mut: MutTurn): BfsResult<TurnState> {
  const init: TurnState = {
    phase: 'idle',
    jobState: 'running',
    jobVersion: 'v1',
    awaitingResumeSentinel: 'unset',
    activeTrackers: 0,
    steeredPending: false,
    sseSteerArrived: false,
    pendingFinalJob: false,
    emptyTurnAlerts: 0,
    completeEntriesOnCard: 0,
  };
  return bfsExplore<TurnState>(
    `TurnSteerLifecycle(${mut})`,
    init,
    (s) => JSON.stringify(s),
    (s) => {
      if (s.activeTrackers > 1) {
        return { name: 'SingleActiveTurnPerThread', detail: `activeTrackers=${s.activeTrackers} > 1 on one thread` };
      }
      if (s.emptyTurnAlerts > 0) {
        return { name: 'NoFalseEmptyTurnOnSteer', detail: 'steer merged into active turn emitted false empty_turn alert' };
      }
      if (s.phase === 'done' && s.pendingFinalJob) {
        return { name: 'NoZombieTurnOnCompletingRace', detail: 'turn stopped with unconsumed pendingFinalJob' };
      }
      if (s.completeEntriesOnCard > 1) {
        return { name: 'NoSpinOnVersionlessNeedsInput', detail: 'versionless needs-input re-entered complete() in loop' };
      }
      return null;
    },
    (s) => {
      const out: Array<{ action: string; next: TurnState }> = [];
      if (s.phase === 'idle') {
        out.push({
          action: 'dispatch_turn(v1)',
          next: { ...s, phase: 'running', activeTrackers: 1, jobVersion: 'v1' },
        });
        out.push({
          action: 'dispatch_turn(versionless)',
          next: { ...s, phase: 'running', activeTrackers: 1, jobVersion: 'none' },
        });
        return out;
      }
      if (s.phase === 'done') return out;

      if (s.phase === 'running' && !s.steeredPending && !s.sseSteerArrived) {
        out.push({
          action: 'steer_queue_send',
          next: { ...s, steeredPending: true },
        });
      }
      if (s.steeredPending && !s.sseSteerArrived) {
        out.push({
          action: 'sse_steered_user_echo',
          next: mut === 'duplicate_steer_tracker'
            ? { ...s, steeredPending: false, sseSteerArrived: true, activeTrackers: s.activeTrackers + 1, emptyTurnAlerts: 1 }
            : { ...s, steeredPending: false, sseSteerArrived: true },
        });
      }
      if (s.phase === 'running') {
        out.push({
          action: 'enter_async_complete',
          next: { ...s, phase: 'completing' },
        });
        out.push({
          action: 'emit_secret_card_with_terminal_job',
          next: {
            ...s,
            phase: 'needs_input_card',
            jobState: 'completed',
            awaitingResumeSentinel: s.jobVersion === 'v1' ? 'v1' : 'final_sentinel',
            completeEntriesOnCard: 1,
          },
        });
      }
      if (s.phase === 'completing') {
        out.push({
          action: 'sse_job_completed_during_complete',
          next: mut === 'drop_completing_defer'
            ? { ...s, phase: 'done', activeTrackers: 0, pendingFinalJob: true }
            : { ...s, pendingFinalJob: true },
        });
        out.push({
          action: 'async_complete_settles_deferred',
          next: { ...s, phase: 'done', activeTrackers: 0, pendingFinalJob: false },
        });
      }
      if (s.phase === 'needs_input_card') {
        const matchesSentinel = mut === 'raw_versionless_cmp'
          ? (s.jobVersion !== 'none' && s.jobVersion === s.awaitingResumeSentinel)
          : ((s.jobVersion === 'none' ? 'final_sentinel' : s.jobVersion) === s.awaitingResumeSentinel);
        out.push({
          action: 'watcher_poll_job',
          next: matchesSentinel
            ? s
            : { ...s, awaitingResumeSentinel: 'unset', completeEntriesOnCard: s.completeEntriesOnCard + 1 },
        });
        out.push({
          action: 'user_resolves_card_finish',
          next: { ...s, phase: 'done', activeTrackers: 0, awaitingResumeSentinel: 'unset' },
        });
      }
      return out;
    },
  );
}

/* ---------- Model 2: Startup Order, Crash-Restart & Clean Stop ---------- */

type MutBoot = 'clean' | 'sse_before_resume' | 'debounced_teardown_save' | 'missing_stop_guard';

interface BootState {
  phase: 'stopped' | 'starting_refresh' | 'running' | 'stopped_done';
  inFlightOnDisk: boolean;
  sseSubscribed: boolean;
  resumed: boolean;
  sseStole: boolean;
  deliveredCount: number;
  timerOrTrackerLeakedAfterStop: boolean;
}

function checkBootModel(mut: MutBoot): BfsResult<BootState> {
  const init: BootState = {
    phase: 'stopped',
    inFlightOnDisk: true,
    sseSubscribed: false,
    resumed: false,
    sseStole: false,
    deliveredCount: 0,
    timerOrTrackerLeakedAfterStop: false,
  };
  return bfsExplore<BootState>(
    `StartupCrashStop(${mut})`,
    init,
    (s) => JSON.stringify(s),
    (s) => {
      if (s.deliveredCount > 1) {
        return { name: 'AtMostOnceFinalDelivery', detail: `deliveredCount=${s.deliveredCount} duplicate reply after crash/startup` };
      }
      if (s.phase === 'stopped_done' && s.timerOrTrackerLeakedAfterStop) {
        return { name: 'CleanStopIsolation', detail: 'active turn/SSE leaked after stop() resolved' };
      }
      return null;
    },
    (s) => {
      const out: Array<{ action: string; next: BootState }> = [];
      if (s.phase === 'stopped') {
        if (mut === 'sse_before_resume') {
          out.push({
            action: 'start_subscribe_sse_early',
            next: { ...s, phase: 'starting_refresh', sseSubscribed: true },
          });
        } else {
          out.push({
            action: 'start_refresh_and_resume',
            next: { ...s, phase: 'starting_refresh' },
          });
        }
        return out;
      }
      if (s.phase === 'starting_refresh') {
        out.push({
          action: 'stop_called_mid_start',
          next: mut === 'missing_stop_guard'
            ? { ...s, phase: 'stopped_done', timerOrTrackerLeakedAfterStop: true }
            : { ...s, phase: 'stopped_done', sseSubscribed: false, resumed: false },
        });
        if (s.sseSubscribed && !s.resumed && !s.sseStole && s.inFlightOnDisk) {
          out.push({
            action: 'sse_steals_reply_before_resume',
            next: { ...s, sseStole: true, deliveredCount: s.deliveredCount + 1 },
          });
        }
        out.push({
          action: 'finish_resume_and_connect_sse',
          next: { ...s, phase: 'running', resumed: true, sseSubscribed: true },
        });
      }
      if (s.phase === 'running') {
        if (s.inFlightOnDisk) {
          out.push({
            action: 'turn_deliver_and_teardown',
            next: mut === 'debounced_teardown_save'
              ? { ...s, deliveredCount: s.deliveredCount + 1, inFlightOnDisk: true }
              : { ...s, deliveredCount: s.deliveredCount + 1, inFlightOnDisk: false },
          });
        }
        out.push({
          action: 'crash_restart',
          next: { ...init, inFlightOnDisk: s.inFlightOnDisk, deliveredCount: s.deliveredCount },
        });
      }
      return out;
    },
  );
}

/* ---------- Model 3: Outbound Buffer Flush vs Concurrent say() ---------- */

type MutOut = 'clean' | 'say_bypasses_flush' | 'drop_on_transient_fail';

interface OutState {
  buffered: string[];
  delivered: string[];
  flushing: boolean;
  transientFailBudget: number;
  pendingSay: string | null;
}

function checkOutboundModel(mut: MutOut): BfsResult<OutState> {
  const init: OutState = {
    buffered: ['1', '2'],
    delivered: [],
    flushing: false,
    transientFailBudget: 1,
    pendingSay: '3',
  };
  return bfsExplore<OutState>(
    `OutboundFlush(${mut})`,
    init,
    (s) => JSON.stringify(s),
    (s) => {
      const expectedPrefix = ['1', '2', '3'].slice(0, s.delivered.length);
      if (JSON.stringify(s.delivered) !== JSON.stringify(expectedPrefix)) {
        return {
          name: 'OutboundFifoAndNoSilentDrop',
          detail: `delivered=${JSON.stringify(s.delivered)} expected prefix=${JSON.stringify(expectedPrefix)}`,
        };
      }
      if (!s.flushing && !s.buffered.length && s.pendingSay === null && s.delivered.length < 3) {
        return { name: 'OutboundFifoAndNoSilentDrop', detail: `silently dropped message, delivered=${JSON.stringify(s.delivered)}` };
      }
      return null;
    },
    (s) => {
      const out: Array<{ action: string; next: OutState }> = [];
      if (!s.flushing && s.buffered.length > 0) {
        out.push({ action: 'start_flush_outbound', next: { ...s, flushing: true } });
      }
      if (s.flushing && s.buffered.length > 0) {
        const [head, ...rest] = s.buffered;
        out.push({
          action: `flush_send_ok(${head})`,
          next: { ...s, buffered: rest, delivered: [...s.delivered, head], flushing: rest.length > 0 },
        });
        if (s.transientFailBudget > 0) {
          out.push({
            action: `flush_transient_fail(${head})`,
            next: mut === 'drop_on_transient_fail'
              ? { ...s, buffered: rest, flushing: false, transientFailBudget: 0 }
              : { ...s, buffered: [head, ...rest], flushing: false, transientFailBudget: 0 },
          });
        }
      }
      if (s.pendingSay !== null) {
        if (!s.flushing && s.buffered.length === 0) {
          out.push({
            action: 'concurrent_say_direct',
            next: { ...s, delivered: [...s.delivered, s.pendingSay], pendingSay: null },
          });
        } else if (mut === 'say_bypasses_flush') {
          out.push({
            action: 'concurrent_say_bypasses_wait',
            next: { ...s, delivered: [...s.delivered, s.pendingSay], pendingSay: null },
          });
        }
      }
      return out;
    },
  );
}

/* ---------- Model 4: Reconnect Card & Burst Reconcile ---------- */

type MutReconcile = 'clean' | 'purge_secret_on_idle' | 'early_return_keeps_burst';

interface ReconcileState {
  hasPendingSecretOrBurst: boolean;
  jobIdle: boolean;
  reconciledCards: boolean;
  activeBurstWatch: boolean;
  burstDone: boolean;
  mergeAlreadyDelivered: boolean;
  reconciledBursts: boolean;
}

function checkReconcileModel(mut: MutReconcile): BfsResult<ReconcileState> {
  const init: ReconcileState = {
    hasPendingSecretOrBurst: true,
    jobIdle: true,
    reconciledCards: false,
    activeBurstWatch: true,
    burstDone: true,
    mergeAlreadyDelivered: true,
    reconciledBursts: false,
  };
  return bfsExplore<ReconcileState>(
    `ReconnectReconcile(${mut})`,
    init,
    (s) => JSON.stringify(s),
    (s) => {
      if (s.reconciledCards && !s.hasPendingSecretOrBurst) {
        return { name: 'LiveCardSurvivalOnReconnect', detail: 'unresolved secret/burst card purged on SSE reconnect' };
      }
      if (s.reconciledBursts && s.burstDone && s.activeBurstWatch) {
        return { name: 'NoZombieBurstAfterReconcile', detail: 'completed burst watch stayed active after reconcile' };
      }
      return null;
    },
    (s) => {
      const out: Array<{ action: string; next: ReconcileState }> = [];
      if (!s.reconciledCards) {
        out.push({
          action: 'reconcile_pending_cards',
          next: mut === 'purge_secret_on_idle'
            ? { ...s, reconciledCards: true, hasPendingSecretOrBurst: false }
            : { ...s, reconciledCards: true },
        });
      }
      if (!s.reconciledBursts) {
        out.push({
          action: 'reconcile_active_bursts',
          next: mut === 'early_return_keeps_burst'
            ? { ...s, reconciledBursts: true, activeBurstWatch: true }
            : { ...s, reconciledBursts: true, activeBurstWatch: false },
        });
      }
      return out;
    },
  );
}

const verifyMutations = process.argv.includes('--verify-mutations');

const cleanRuns = [
  checkTurnModel('clean'),
  checkBootModel('clean'),
  checkOutboundModel('clean'),
  checkReconcileModel('clean'),
];

let failed = false;
for (const r of cleanRuns) {
  if (r.violation) {
    console.error(`[FAIL] ${r.model}: ${r.violation.invariant} - ${r.violation.detail}\n  trace=${r.violation.trace.join(' -> ')}`);
    failed = true;
  } else {
    console.log(`[PASS] ${r.model}: states=${r.statesExplored}, transitions=${r.transitionsExplored}, violations=0`);
  }
}

if (verifyMutations) {
  const mutations: Array<{ expected: string; run: () => BfsResult<unknown> }> = [
    { expected: 'SingleActiveTurnPerThread', run: () => checkTurnModel('duplicate_steer_tracker') },
    { expected: 'NoZombieTurnOnCompletingRace', run: () => checkTurnModel('drop_completing_defer') },
    { expected: 'NoSpinOnVersionlessNeedsInput', run: () => checkTurnModel('raw_versionless_cmp') },
    { expected: 'AtMostOnceFinalDelivery', run: () => checkBootModel('sse_before_resume') },
    { expected: 'AtMostOnceFinalDelivery', run: () => checkBootModel('debounced_teardown_save') },
    { expected: 'CleanStopIsolation', run: () => checkBootModel('missing_stop_guard') },
    { expected: 'OutboundFifoAndNoSilentDrop', run: () => checkOutboundModel('say_bypasses_flush') },
    { expected: 'OutboundFifoAndNoSilentDrop', run: () => checkOutboundModel('drop_on_transient_fail') },
    { expected: 'LiveCardSurvivalOnReconnect', run: () => checkReconcileModel('purge_secret_on_idle') },
    { expected: 'NoZombieBurstAfterReconcile', run: () => checkReconcileModel('early_return_keeps_burst') },
  ];
  for (const m of mutations) {
    const res = m.run();
    if (!res.violation || res.violation.invariant !== m.expected) {
      console.error(`[MUTATION_MISSED] ${res.model}: expected ${m.expected}, got ${res.violation?.invariant ?? 'none'}`);
      failed = true;
    } else {
      console.log(`[CAUGHT] ${res.model} -> ${res.violation.invariant}: trace=[${res.violation.trace.join(' -> ')}]`);
    }
  }
}

if (failed) process.exitCode = 1;
