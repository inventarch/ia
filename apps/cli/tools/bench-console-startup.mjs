#!/usr/bin/env node
/**
 * Repeatable startup and interactive responsiveness benchmark for the `ia` console (Stage A / M1).
 *
 * Measures repeated cold launches (fresh Node child processes importing the compiled CLI console) and
 * warm launches (repeated in-process `runConsole` sessions) against an isolated temporary workspace and
 * temporary IA home, reporting p50/p95/min/max/samples for two separate metrics:
 *   1. `launch -> first responsive frame`: time until the first alternate-screen frame is written,
 *      with interactive key handling (`?`) verified immediately while diagnostics are deliberately delayed.
 *   2. `launch -> diagnostics complete`: time until off-thread diagnostics finish and repaint the view.
 *
 * Zero third-party dependencies; never mutates the repository workspace or the real user IA home.
 *
 * Usage:
 *   node apps/cli/tools/bench-console-startup.mjs [--runs <n>] [--warm-runs <n>] [--cold-runs <n>]
 *                                                 [--delay-ms <n>] [--json]
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const CLI_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const DIST_DIR = resolve(CLI_ROOT, 'dist');

const ALT_SCREEN_ON = '\x1b[?1049h';
const ALT_SCREEN_OFF = '\x1b[?1049l';
const SYNC_ON = '\x1b[?2026h';
const SYNC_OFF = '\x1b[?2026l';

const DEFAULT_WARM_RUNS = 10;
const DEFAULT_COLD_RUNS = 5;
const DEFAULT_DELAY_MS = 250;
const DEFAULT_COLUMNS = 120;
const DEFAULT_ROWS = 32;

const PLATFORM_LABELS = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
};

const USAGE = `Usage: node apps/cli/tools/bench-console-startup.mjs [options]

Options:
  --runs <n>        Number of runs for both warm and cold benchmarks (positive integer)
  --warm-runs <n>   Number of warm in-process runs (default: ${DEFAULT_WARM_RUNS})
  --cold-runs <n>   Number of cold child-process runs (default: ${DEFAULT_COLD_RUNS})
  --delay-ms <n>    Deliberate diagnostics delay in milliseconds (default: ${DEFAULT_DELAY_MS})
  --json            Print machine-readable JSON output only
  --help, -h        Show this help text
`;

function parseIntegerOption(name, raw, min) {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`Option ${name} requires an integer >= ${min} (got ${raw ?? 'nothing'}).`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`Option ${name} requires an integer >= ${min} (got ${raw}).`);
  }
  return value;
}

function parseArgs(argv) {
  const options = {
    runs: null,
    warmRuns: null,
    coldRuns: null,
    delayMs: DEFAULT_DELAY_MS,
    json: false,
    help: false,
    internalColdProbe: false,
    probeCwd: null,
    probeHome: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (token === '--json') {
      options.json = true;
      continue;
    }
    if (token === '--internal-cold-probe') {
      options.internalColdProbe = true;
      continue;
    }
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    const nextValue = () => {
      if (eq !== -1) return token.slice(eq + 1);
      i += 1;
      return argv[i];
    };
    if (flag === '--runs') {
      options.runs = parseIntegerOption('--runs', nextValue(), 1);
    } else if (flag === '--warm-runs') {
      options.warmRuns = parseIntegerOption('--warm-runs', nextValue(), 1);
    } else if (flag === '--cold-runs') {
      options.coldRuns = parseIntegerOption('--cold-runs', nextValue(), 1);
    } else if (flag === '--delay-ms') {
      options.delayMs = parseIntegerOption('--delay-ms', nextValue(), 0);
    } else if (flag === '--probe-cwd') {
      options.probeCwd = nextValue() ?? null;
    } else if (flag === '--probe-home') {
      options.probeHome = nextValue() ?? null;
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }

  return {
    ...options,
    warmRuns: options.warmRuns ?? options.runs ?? DEFAULT_WARM_RUNS,
    coldRuns: options.coldRuns ?? options.runs ?? DEFAULT_COLD_RUNS,
  };
}

function elapsedMs(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1_000_000;
}

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function isHelpFrame(plainText) {
  const modalHelp = /\bKEYBOARD SHORTCUTS\b/.test(plainText) && /\bEsc\b[^\n]*\bclose\b/i.test(plainText);
  const legacyHelp = /\bKEYS\b/.test(plainText) && /esc back/i.test(plainText);
  return modalHelp || legacyHelp;
}

function isLoadingFrame(plainText) {
  return /refreshing(?:…|\.\.\.)/i.test(plainText) || /\bloading\b/i.test(plainText);
}

function isFreshWorkspaceFrame(plainText) {
  if (isHelpFrame(plainText) || isLoadingFrame(plainText)) return false;
  return /\bWHAT THIS DOES\b/.test(plainText) || /\b(NEEDS ATTENTION|SET UP|MORE)\b/.test(plainText);
}

/**
 * Tracks alternate-screen transitions and reconstructs full plain-text screen state across
 * differential synchronized-output (`\x1b[?2026h` ... `\x1b[?2026l`) frame writes.
 */
function createScreenTracker(rows, onFrame) {
  let buffer = '';
  let altScreenEntered = false;
  let altScreenLeft = false;
  let frameIndex = 0;
  const lines = Array.from({ length: rows }, () => '');

  const applyFrame = (rawFrame) => {
    if (rawFrame.includes('\x1b[2J')) {
      for (let i = 0; i < lines.length; i += 1) lines[i] = '';
    }
    const rowPattern = /\x1b\[(\d+);(\d+)H/g;
    const matches = [...rawFrame.matchAll(rowPattern)];
    for (let i = 0; i < matches.length; i += 1) {
      const match = matches[i];
      const rowNum = Number.parseInt(match[1], 10);
      const start = match.index + match[0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index : rawFrame.length;
      const segment = rawFrame.slice(start, end).replaceAll('\x1b[2K', '');
      if (rowNum >= 1 && rowNum <= lines.length) {
        lines[rowNum - 1] = stripAnsi(segment);
      }
    }
    frameIndex += 1;
    onFrame({
      frameIndex,
      altScreenEntered,
      plainText: lines.join('\n'),
      rawFrame,
    });
  };

  return {
    push(chunk) {
      buffer += chunk;
      if (buffer.includes(ALT_SCREEN_ON)) altScreenEntered = true;
      if (buffer.includes(ALT_SCREEN_OFF)) altScreenLeft = true;

      for (;;) {
        const start = buffer.indexOf(SYNC_ON);
        if (start === -1) {
          // Retain enough tail bytes so markers split across stream chunks still match.
          if (buffer.length > 32) buffer = buffer.slice(-32);
          break;
        }
        const end = buffer.indexOf(SYNC_OFF, start + SYNC_ON.length);
        if (end === -1) {
          if (start > 0) buffer = buffer.slice(start);
          break;
        }
        const rawFrame = buffer.slice(start + SYNC_ON.length, end);
        buffer = buffer.slice(end + SYNC_OFF.length);
        if (rawFrame.includes(ALT_SCREEN_ON)) altScreenEntered = true;
        if (rawFrame.includes(ALT_SCREEN_OFF)) altScreenLeft = true;
        applyFrame(rawFrame);
      }
    },
    get altScreenEntered() {
      return altScreenEntered;
    },
    get altScreenLeft() {
      return altScreenLeft;
    },
    get frameCount() {
      return frameIndex;
    },
  };
}

function abortableDelay(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolveDelay) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveDelay();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveDelay();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createBenchEnv(homeDir) {
  const env = {
    IA_HOME: homeDir,
    IA_NO_UPDATE_CHECK: '1',
    IA_NO_HANDOFF: '1',
    IA_NO_CONSOLE: '',
    CI: '',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
  };
  for (const key of [
    'PATH',
    'Path',
    'PATHEXT',
    'SYSTEMROOT',
    'SystemRoot',
    'COMSPEC',
    'ComSpec',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function createNoopProcessHooks() {
  return {
    on() {},
    off() {},
    exit() {},
    platform: process.platform,
  };
}

function createDelayedOffThreadLoader(workerPool, delayMs, onDiagnosticsSettled) {
  return async (workerInput, signal) => {
    await abortableDelay(delayMs, signal);
    if (signal?.aborted) return null;
    const result = await workerPool.collect(workerInput, signal);
    if (!signal?.aborted && result !== null) onDiagnosticsSettled();
    return result;
  };
}

/**
 * Cold child-process entrypoint: starts with a clean V8 isolate and empty ESM module cache,
 * dynamically imports the compiled CLI console modules, runs one delayed-diagnostics console session
 * piping raw alternate-screen frames to stdout and reading scripted keys from stdin, and reports
 * synchronous in-child ordering verification over IPC.
 */
async function runColdProbeChild(options) {
  if (!options.probeCwd || !options.probeHome) {
    throw new Error('--internal-cold-probe requires --probe-cwd and --probe-home');
  }
  const childStartNs = process.hrtime.bigint();
  // Import the exact entry modules bare `ia` loads on a cold start before entering `runConsole`.
  const [, , appMod, workerMod, selfMod] = await Promise.all([
    import(pathToFileURL(resolve(DIST_DIR, 'handoff.js')).href),
    import(pathToFileURL(resolve(DIST_DIR, 'main.js')).href),
    import(pathToFileURL(resolve(DIST_DIR, 'console/app.js')).href),
    import(pathToFileURL(resolve(DIST_DIR, 'console/doctor-worker.js')).href),
    import(pathToFileURL(resolve(DIST_DIR, 'self.js')).href),
  ]);
  const importMs = elapsedMs(childStartNs);

  const workerPool = workerMod.createDoctorWorkerPool();
  const env = createBenchEnv(options.probeHome);
  let diagnosticsSettled = false;
  let diagnosticsSettledNs = null;
  let helpRenderedBeforeDiagnostics = null;
  let freshRenderedAfterDiagnostics = false;

  const tracker = createScreenTracker(DEFAULT_ROWS, ({ plainText }) => {
    if (helpRenderedBeforeDiagnostics === null && isHelpFrame(plainText)) {
      helpRenderedBeforeDiagnostics = !diagnosticsSettled;
    }
    if (diagnosticsSettled && isFreshWorkspaceFrame(plainText)) {
      freshRenderedAfterDiagnostics = true;
    }
  });

  const io = {
    write(data) {
      tracker.push(data);
      process.stdout.write(data);
    },
    writeSync(data) {
      tracker.push(data);
      process.stdout.write(data);
    },
    columns: () => DEFAULT_COLUMNS,
    rows: () => DEFAULT_ROWS,
    setRawMode() {},
    onResize: () => () => {},
    onError: () => () => {},
  };

  try {
    const exitCode = await appMod.runConsole({
      io,
      input: process.stdin,
      env,
      cwd: options.probeCwd,
      packageRoot: selfMod.packageRoot,
      version: selfMod.version(),
      hooks: createNoopProcessHooks(),
      loadOffThread: createDelayedOffThreadLoader(workerPool, options.delayMs, () => {
        if (!diagnosticsSettled) {
          diagnosticsSettled = true;
          diagnosticsSettledNs = process.hrtime.bigint();
        }
      }),
    });
    if (typeof process.send === 'function') {
      await new Promise((resolveSend) => {
        process.send(
          {
            type: 'probe-result',
            exitCode,
            importMs,
            diagnosticsSettled,
            diagnosticsSettledChildMs:
              diagnosticsSettledNs === null ? null : Number(diagnosticsSettledNs - childStartNs) / 1_000_000,
            helpRenderedBeforeDiagnostics,
            freshRenderedAfterDiagnostics,
            altScreenEntered: tracker.altScreenEntered,
            altScreenLeft: tracker.altScreenLeft,
          },
          () => resolveSend(),
        );
      });
      if (process.connected) process.disconnect();
    }
    process.stdin.pause();
    process.exitCode = exitCode;
  } finally {
    await workerPool.close();
  }
}

/** Measures one cold launch by spawning a fresh Node child process and driving its stdin/stdout. */
function measureColdRun({ workspaceDir, homeDir, delayMs }) {
  rmSync(join(homeDir, 'console-cache.json'), { force: true });
  return new Promise((resolveRun, rejectRun) => {
    const launchStartNs = process.hrtime.bigint();
    let phase = 'waiting-first-frame';
    let firstResponsiveFrameMs = null;
    let keySentNs = null;
    let keyResponseMs = null;
    let diagnosticsCompleteMs = null;
    let childReport = null;
    let stderrText = '';
    let settled = false;

    const child = spawn(
      process.execPath,
      [
        SCRIPT_PATH,
        '--internal-cold-probe',
        '--probe-cwd',
        workspaceDir,
        '--probe-home',
        homeDir,
        '--delay-ms',
        String(delayMs),
      ],
      {
        cwd: workspaceDir,
        env: createBenchEnv(homeDir),
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      },
    );

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-exited child.
      }
      rejectRun(error);
    };

    const timeoutMs = Math.max(15_000, delayMs + 10_000);
    const timeout = setTimeout(() => {
      fail(
        new Error(
          `Cold benchmark run timed out in phase "${phase}" after ${timeoutMs}ms.${stderrText ? ` stderr: ${stderrText.trim()}` : ''}`,
        ),
      );
    }, timeoutMs);
    timeout.unref();

    const tracker = createScreenTracker(DEFAULT_ROWS, ({ altScreenEntered, plainText }) => {
      if (settled) return;
      if (phase === 'waiting-first-frame' && altScreenEntered) {
        firstResponsiveFrameMs = elapsedMs(launchStartNs);
        phase = 'waiting-help-response';
        keySentNs = process.hrtime.bigint();
        child.stdin.write('?');
        return;
      }
      if (phase === 'waiting-help-response' && isHelpFrame(plainText)) {
        keyResponseMs = elapsedMs(keySentNs);
        phase = 'waiting-diagnostics-complete';
        // Toggle the Help modal closed immediately without triggering ESCAPE_TIMEOUT_MS.
        child.stdin.write('?');
        return;
      }
      if (phase === 'waiting-diagnostics-complete' && isFreshWorkspaceFrame(plainText)) {
        diagnosticsCompleteMs = elapsedMs(launchStartNs);
        phase = 'quitting';
        child.stdin.write('q');
        child.stdin.end();
      }
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => tracker.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrText += chunk;
    });
    child.on('message', (msg) => {
      if (msg && typeof msg === 'object' && msg.type === 'probe-result') {
        childReport = msg;
      }
    });
    child.on('error', fail);
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0 || signal !== null) {
        rejectRun(
          new Error(
            `Cold child exited unexpectedly (code=${code}, signal=${signal}, phase=${phase}).${stderrText ? ` stderr: ${stderrText.trim()}` : ''}`,
          ),
        );
        return;
      }
      if (firstResponsiveFrameMs === null || keyResponseMs === null || diagnosticsCompleteMs === null) {
        rejectRun(
          new Error(
            `Cold run did not complete all phases (phase=${phase}, first=${firstResponsiveFrameMs}, key=${keyResponseMs}, diag=${diagnosticsCompleteMs}).`,
          ),
        );
        return;
      }
      if (!tracker.altScreenLeft) {
        rejectRun(new Error('Cold run exited without restoring the normal screen (missing altScreenOff).'));
        return;
      }
      const responsiveBeforeDiagnostics =
        childReport?.helpRenderedBeforeDiagnostics === true || (delayMs === 0 && keyResponseMs !== null);
      if (delayMs > 0 && !responsiveBeforeDiagnostics) {
        rejectRun(
          new Error(
            `Interactive key '?' was not handled before delayed (${delayMs}ms) diagnostics completed in cold run.`,
          ),
        );
        return;
      }
      resolveRun({
        firstResponsiveFrameMs,
        keyResponseMs,
        diagnosticsCompleteMs,
        responsiveBeforeDiagnostics,
      });
    });
  });
}

/** Measures one warm in-process `runConsole` launch using an already-imported module graph. */
async function measureWarmRun({ runConsole, packageRoot, cliVersion, workerPool, workspaceDir, homeDir, delayMs }) {
  rmSync(join(homeDir, 'console-cache.json'), { force: true });
  const env = createBenchEnv(homeDir);
  const stdin = new PassThrough();
  const launchStartNs = process.hrtime.bigint();

  let phase = 'waiting-first-frame';
  let diagnosticsSettled = false;
  let firstResponsiveFrameMs = null;
  let keySentNs = null;
  let keyResponseMs = null;
  let diagnosticsCompleteMs = null;
  let responsiveBeforeDiagnostics = false;
  let timedOut = false;

  const timeoutMs = Math.max(15_000, delayMs + 10_000);
  const timeout = setTimeout(() => {
    timedOut = true;
    stdin.write('\x03');
  }, timeoutMs);
  timeout.unref();

  const tracker = createScreenTracker(DEFAULT_ROWS, ({ altScreenEntered, plainText }) => {
    if (phase === 'waiting-first-frame' && altScreenEntered) {
      firstResponsiveFrameMs = elapsedMs(launchStartNs);
      phase = 'waiting-help-response';
      keySentNs = process.hrtime.bigint();
      queueMicrotask(() => stdin.write('?'));
      return;
    }
    if (phase === 'waiting-help-response' && isHelpFrame(plainText)) {
      keyResponseMs = elapsedMs(keySentNs);
      responsiveBeforeDiagnostics = !diagnosticsSettled;
      phase = 'waiting-diagnostics-complete';
      queueMicrotask(() => stdin.write('?'));
      return;
    }
    if (phase === 'waiting-diagnostics-complete' && diagnosticsSettled && isFreshWorkspaceFrame(plainText)) {
      diagnosticsCompleteMs = elapsedMs(launchStartNs);
      phase = 'quitting';
      queueMicrotask(() => stdin.write('q'));
    }
  });

  const io = {
    write(data) {
      tracker.push(data);
    },
    writeSync(data) {
      tracker.push(data);
    },
    columns: () => DEFAULT_COLUMNS,
    rows: () => DEFAULT_ROWS,
    setRawMode() {},
    onResize: () => () => {},
    onError: () => () => {},
  };

  try {
    const exitCode = await runConsole({
      io,
      input: stdin,
      env,
      cwd: workspaceDir,
      packageRoot,
      version: cliVersion,
      hooks: createNoopProcessHooks(),
      loadOffThread: createDelayedOffThreadLoader(workerPool, delayMs, () => {
        diagnosticsSettled = true;
      }),
    });
    if (timedOut) {
      throw new Error(`Warm benchmark run timed out in phase "${phase}" after ${timeoutMs}ms.`);
    }
    if (exitCode !== 0) {
      throw new Error(`Warm run exited with non-zero code ${exitCode} (phase=${phase}).`);
    }
    if (firstResponsiveFrameMs === null || keyResponseMs === null || diagnosticsCompleteMs === null) {
      throw new Error(
        `Warm run did not complete all phases (phase=${phase}, first=${firstResponsiveFrameMs}, key=${keyResponseMs}, diag=${diagnosticsCompleteMs}).`,
      );
    }
    if (!tracker.altScreenLeft) {
      throw new Error('Warm run exited without restoring the normal screen (missing altScreenOff).');
    }
    if (delayMs > 0 && !responsiveBeforeDiagnostics) {
      throw new Error(
        `Interactive key '?' was not handled before delayed (${delayMs}ms) diagnostics completed in warm run.`,
      );
    }
    return {
      firstResponsiveFrameMs,
      keyResponseMs,
      diagnosticsCompleteMs,
      responsiveBeforeDiagnostics: responsiveBeforeDiagnostics || delayMs === 0,
    };
  } finally {
    clearTimeout(timeout);
    stdin.end();
  }
}

function summarizeSamples(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (value) => Number(value.toFixed(2));
  const percentile = (p) => {
    if (sorted.length === 0) return 0;
    if (sorted.length === 1) return sorted[0];
    const index = (sorted.length - 1) * p;
    const lo = Math.floor(index);
    const hi = Math.ceil(index);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
  };
  return {
    p50: round(percentile(0.5)),
    p95: round(percentile(0.95)),
    min: round(sorted[0] ?? 0),
    max: round(sorted[sorted.length - 1] ?? 0),
    samples: samples.map(round),
  };
}

function summarizeSuite(results) {
  return {
    runs: results.length,
    responsiveVerifiedCount: results.filter((entry) => entry.responsiveBeforeDiagnostics).length,
    launchToFirstResponsiveFrameMs: summarizeSamples(results.map((entry) => entry.firstResponsiveFrameMs)),
    interactiveKeyResponseMs: summarizeSamples(results.map((entry) => entry.keyResponseMs)),
    launchToDiagnosticsCompleteMs: summarizeSamples(results.map((entry) => entry.diagnosticsCompleteMs)),
  };
}

function buildCrossPlatformStatus() {
  const allPlatforms = ['win32', 'darwin', 'linux'];
  const unverifiedPlatforms = allPlatforms.filter((entry) => entry !== process.platform);
  const measuredLabel = PLATFORM_LABELS[process.platform] ?? process.platform;
  const unverifiedLabels = unverifiedPlatforms.map((entry) => PLATFORM_LABELS[entry] ?? entry);
  return {
    measuredPlatform: process.platform,
    unverifiedPlatforms,
    note: `Measured only on ${measuredLabel} (${process.platform}/${process.arch}). Cross-platform targets (${unverifiedLabels.join(', ')}) and any millisecond goals on unmeasured platforms remain unverified until measured on those hosts.`,
  };
}

function formatStatsLine(label, stats) {
  return `  ${label.padEnd(36)} p50=${String(stats.p50).padStart(7)}ms  p95=${String(stats.p95).padStart(7)}ms  min=${String(stats.min).padStart(7)}ms  max=${String(stats.max).padStart(7)}ms`;
}

function formatHumanReport(report) {
  const lines = [
    'InventArch CLI Console Startup & Responsiveness Benchmark (Stage A / M1)',
    '========================================================================',
    `Environment : ${report.environment.platform}/${report.environment.arch} | Node ${report.environment.nodeVersion} | CLI ${report.environment.cliVersion}`,
    `Hardware    : ${report.environment.cpus.count}x ${report.environment.cpus.model}`,
    `Config      : coldRuns=${report.config.coldRuns}, warmRuns=${report.config.warmRuns}, delayMs=${report.config.delayMs}, viewport=${report.config.columns}x${report.config.rows}`,
    '',
    `Cold (fresh child process, ${report.cold.runs} runs; interactive '?' verified while delayed: ${report.cold.responsiveVerifiedCount}/${report.cold.runs}):`,
    formatStatsLine('launch -> first responsive frame', report.cold.launchToFirstResponsiveFrameMs),
    formatStatsLine('  interactive key (?) latency', report.cold.interactiveKeyResponseMs),
    formatStatsLine('launch -> diagnostics complete', report.cold.launchToDiagnosticsCompleteMs),
    `    first-frame samples (ms) : [${report.cold.launchToFirstResponsiveFrameMs.samples.join(', ')}]`,
    `    diagnostics samples (ms) : [${report.cold.launchToDiagnosticsCompleteMs.samples.join(', ')}]`,
    '',
    `Warm (in-process runConsole, ${report.warm.runs} runs; interactive '?' verified while delayed: ${report.warm.responsiveVerifiedCount}/${report.warm.runs}):`,
    formatStatsLine('launch -> first responsive frame', report.warm.launchToFirstResponsiveFrameMs),
    formatStatsLine('  interactive key (?) latency', report.warm.interactiveKeyResponseMs),
    formatStatsLine('launch -> diagnostics complete', report.warm.launchToDiagnosticsCompleteMs),
    `    first-frame samples (ms) : [${report.warm.launchToFirstResponsiveFrameMs.samples.join(', ')}]`,
    `    diagnostics samples (ms) : [${report.warm.launchToDiagnosticsCompleteMs.samples.join(', ')}]`,
    '',
    `Cross-platform status: ${report.crossPlatformStatus.note}`,
  ];
  return `${lines.join('\n')}\n`;
}

function prepareScratchWorkspace() {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'ia-console-bench-'));
  const homeDir = join(scratchRoot, 'home');
  const workspaceDir = join(scratchRoot, 'workspace');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const mainEntry = resolve(DIST_DIR, 'main.js');
  execFileSync(process.execPath, [mainEntry, 'init', workspaceDir, '--apply', '--yes', '--host', 'none'], {
    cwd: workspaceDir,
    env: createBenchEnv(homeDir),
    stdio: 'pipe',
    windowsHide: true,
    timeout: 30_000,
  });

  if (!existsSync(join(workspaceDir, '.ia', 'src', 'workspace.ia'))) {
    throw new Error(`Failed to initialize temporary benchmark workspace at ${workspaceDir}`);
  }
  return { scratchRoot, homeDir, workspaceDir };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }

  const appEntry = resolve(DIST_DIR, 'console/app.js');
  if (!existsSync(appEntry)) {
    process.stderr.write(
      `Compiled CLI artifacts not found at ${appEntry}. Run "pnpm --filter @inventarch/cli build" first.\n`,
    );
    process.exitCode = 1;
    return;
  }

  if (options.internalColdProbe) {
    await runColdProbeChild(options);
    return;
  }

  const { scratchRoot, homeDir, workspaceDir } = prepareScratchWorkspace();
  const cleanup = () => {
    try {
      rmSync(scratchRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  };
  process.once('exit', cleanup);

  try {
    // 1. Cold measurements (fresh child processes) before importing heavy CLI modules into this parent.
    const coldResults = [];
    for (let i = 0; i < options.coldRuns; i += 1) {
      coldResults.push(await measureColdRun({ workspaceDir, homeDir, delayMs: options.delayMs }));
    }

    // 2. Warm measurements (in-process `runConsole` over the already-loaded module graph).
    const [appMod, workerMod, selfMod] = await Promise.all([
      import(pathToFileURL(resolve(DIST_DIR, 'console/app.js')).href),
      import(pathToFileURL(resolve(DIST_DIR, 'console/doctor-worker.js')).href),
      import(pathToFileURL(resolve(DIST_DIR, 'self.js')).href),
    ]);
    const cliVersion = selfMod.version();
    const workerPool = workerMod.createDoctorWorkerPool();
    const warmResults = [];
    try {
      // One unmeasured warm-up pass primes V8 JIT and the off-thread worker pool.
      await measureWarmRun({
        runConsole: appMod.runConsole,
        packageRoot: selfMod.packageRoot,
        cliVersion,
        workerPool,
        workspaceDir,
        homeDir,
        delayMs: options.delayMs,
      });
      for (let i = 0; i < options.warmRuns; i += 1) {
        warmResults.push(
          await measureWarmRun({
            runConsole: appMod.runConsole,
            packageRoot: selfMod.packageRoot,
            cliVersion,
            workerPool,
            workspaceDir,
            homeDir,
            delayMs: options.delayMs,
          }),
        );
      }
    } finally {
      await workerPool.close();
    }

    const cpuInfo = cpus();
    const report = {
      version: 1,
      benchmark: 'cli-console-startup',
      timestamp: new Date().toISOString(),
      config: {
        coldRuns: options.coldRuns,
        warmRuns: options.warmRuns,
        delayMs: options.delayMs,
        columns: DEFAULT_COLUMNS,
        rows: DEFAULT_ROWS,
      },
      environment: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        cpus: {
          count: cpuInfo.length,
          model: cpuInfo[0]?.model?.trim() || 'unknown',
        },
        cliVersion,
      },
      crossPlatformStatus: buildCrossPlatformStatus(),
      cold: summarizeSuite(coldResults),
      warm: summarizeSuite(warmResults),
    };

    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatHumanReport(report));
    }
  } finally {
    cleanup();
  }
}

await main();
