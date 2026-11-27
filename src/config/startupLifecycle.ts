import { Logger } from '../helpers/loggerHelper';

/**
 * Time budget for everything that runs before the port opens, counted from process start.
 *
 * The startup probe set in cloudbuild.yaml gives an instance 240 s from its creation. Starting the
 * container took up to 52 s before this process ran, so the process stops at 150 s and logs the stage
 * it was in, instead of being shut down by the probe without any message from the application.
 */
export const STARTUP_DEADLINE_MS = 150_000;

/**
 * Startups slower than this log their stage timings at warn, the level production logs show
 * (`MINOR_LOG_LEVEL=warn`); faster ones log them at info.
 */
export const SLOW_STARTUP_MS = 45_000;

/** Cloud Run sends SIGKILL 10 s after SIGTERM, so closing has to finish before that. */
export const SHUTDOWN_TIMEOUT_MS = 8_000;

/** Steps of `main()` before the port opens, in the order they run. */
export type StartupStage = 'preflight' | 'database' | 'cardano' | 'server';

interface StageTiming {
  stage: StartupStage;
  startedAtMs: number;
  endedAtMs?: number;
}

/**
 * Milliseconds since the process started.
 *
 * @returns {number} Process uptime in whole milliseconds
 */
function processUptimeMs(): number {
  return Math.round(process.uptime() * 1000);
}

/**
 * Records which startup stage is running and how long each one took.
 *
 * The start of every stage is logged at warn as it happens: when a startup never finishes, the
 * last of those lines is the stage it stopped in, even if the process is killed before it can
 * report anything else.
 */
export class StartupProgress {
  private readonly stages: StageTiming[] = [];

  private finished = false;

  constructor(private readonly now: () => number = processUptimeMs) {}

  /**
   * Closes the running stage and starts the next one.
   *
   * @param {StartupStage} stage - The stage that starts now
   */
  begin(stage: StartupStage): void {
    const at = this.now();
    this.closeRunningStage(at);
    this.stages.push({ stage, startedAtMs: at });
    Logger.warn('startup', `Stage ${stage} started ${at}ms after process start`);
  }

  /**
   * Closes the last stage and logs the timings, at warn when the startup took longer than
   * SLOW_STARTUP_MS.
   */
  finish(): void {
    const at = this.now();
    this.closeRunningStage(at);
    this.finished = true;
    const summary = `Startup finished ${at}ms after process start: ${this.describe()}`;
    if (at > SLOW_STARTUP_MS) {
      Logger.warn('startup', summary);
    } else {
      Logger.info('startup', summary);
    }
  }

  /** Whether the server finished starting. */
  get isFinished(): boolean {
    return this.finished;
  }

  /** The stage running now, or undefined before the first stage and after `finish()`. */
  get runningStage(): StartupStage | undefined {
    const last = this.stages[this.stages.length - 1];
    return last && last.endedAtMs === undefined ? last.stage : undefined;
  }

  /**
   * Timings of every stage so far, the running one marked as such.
   *
   * Module loading is the time before the first stage: static imports are evaluated before
   * `main()` runs, so it is measured but cannot be interrupted.
   *
   * @returns {string} e.g. `modules 12034ms, preflight 310ms, database 35012ms (running)`
   */
  describe(): string {
    if (this.stages.length === 0) {
      return `no stage started, ${this.now()}ms after process start`;
    }
    const parts = [`modules ${this.stages[0].startedAtMs}ms`];
    this.stages.forEach(({ stage, startedAtMs, endedAtMs }) => {
      parts.push(
        endedAtMs === undefined
          ? `${stage} ${this.now() - startedAtMs}ms (running)`
          : `${stage} ${endedAtMs - startedAtMs}ms`
      );
    });
    return parts.join(', ');
  }

  private closeRunningStage(at: number): void {
    const last = this.stages[this.stages.length - 1];
    if (last && last.endedAtMs === undefined) {
      last.endedAtMs = at;
    }
  }
}

/**
 * Calls `onExpire` if startup has not been disarmed `deadlineMs` after process start.
 *
 * @param {StartupProgress} progress - Progress whose timings go into the message
 * @param {(message: string) => void} onExpire - Receives the reason; expected to end the process
 * @param {number} deadlineMs - Budget counted from process start
 * @param {() => number} now - Milliseconds since process start
 * @returns {() => void} Disarms the deadline
 */
export function armStartupDeadline(
  progress: StartupProgress,
  onExpire: (message: string) => void,
  deadlineMs: number = STARTUP_DEADLINE_MS,
  now: () => number = processUptimeMs
): () => void {
  const timer = setTimeout(
    () => {
      onExpire(
        `Startup did not finish within ${deadlineMs}ms of process start: ${progress.describe()}`
      );
    },
    Math.max(0, deadlineMs - now())
  );
  return () => clearTimeout(timer);
}

export interface ShutdownDependencies {
  progress: StartupProgress;
  /** Closes the HTTP server, if it was started. */
  closeServer: () => Promise<void>;
  closeDatabase: () => Promise<void>;
  exit: (code: number) => void;
  timeoutMs?: number;
}

export interface ShutdownHandler {
  /** Handler for SIGTERM and SIGINT. A signal received while closing is ignored. */
  handle: (signal: NodeJS.Signals) => Promise<void>;
  /** Whether a signal started the shutdown; startup errors after that are part of closing. */
  isClosing: () => boolean;
}

/**
 * Builds the SIGTERM/SIGINT handler: closes the server and the database connection and exits,
 * within `timeoutMs` at the latest.
 *
 * A signal during startup logs the stage that was running, which is what Cloud Run's startup
 * probe produces when it gives up on an instance.
 *
 * @param {ShutdownDependencies} dependencies - What to close and how to exit
 * @returns {ShutdownHandler} The handler and its state
 */
export function createShutdownHandler(dependencies: ShutdownDependencies): ShutdownHandler {
  const { progress, closeServer, closeDatabase, exit } = dependencies;
  const timeoutMs = dependencies.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let closing = false;
  let exited = false;

  const terminate = async (code: number): Promise<void> => {
    if (exited) {
      return;
    }
    exited = true;
    await Logger.flush();
    exit(code);
  };

  const handle = async (signal: NodeJS.Signals): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;

    if (progress.isFinished) {
      Logger.info('shutdown', `${signal} received, closing the server and the database`);
    } else {
      Logger.warn('shutdown', `${signal} received during startup: ${progress.describe()}`);
    }

    const forceExit = setTimeout(() => {
      Logger.error('shutdown', `Shutdown did not finish within ${timeoutMs}ms, exiting`);
      void terminate(1);
    }, timeoutMs);

    let code = 0;
    try {
      await closeServer();
      await closeDatabase();
    } catch (error) {
      code = 1;
      Logger.error('shutdown', 'Error while closing:', error);
    }
    clearTimeout(forceExit);
    await terminate(code);
  };

  return { handle, isClosing: () => closing };
}
