import { start } from '@google-cloud/trace-agent';
import type { FastifyInstance } from 'fastify/types/instance';
import { loadCardanoNetworkSettings } from './config/cardanoNetworkLoader';
import { $B, $S, GCP_CLOUD_TRACE_ENABLED } from './config/constants';
import { closeDatabaseConnection, connectToDatabaseWithRetry } from './config/database';
import { startServer } from './config/server';
import {
  armStartupDeadline,
  createShutdownHandler,
  StartupProgress
} from './config/startupLifecycle';
import { Logger } from './helpers/loggerHelper';
import { verifyCardanoDerivation } from './services/cardano/cardanoDerivationCheck';
import { installCardanoProviderMeter } from './services/cardano/cardanoProviderQuotaService';
import { assertPolymarketCredentialsKeyConfigured } from './services/polymarket/polymarketClientService';
import { registerPolymarketApiAdapter } from './services/polymarket/polymarketProxyHelper';
import { secService } from './services/secService';

/**
 * Initializes Cloud Trace for the application.
 * Should be called before any other operations to ensure tracing works.
 */
function initializeCloudTrace(): void {
  if (GCP_CLOUD_TRACE_ENABLED) {
    try {
      start({
        // logLevel: 4,
        samplingRate: 20, // capture up to 20 requests per second for tracing.
        serviceContext: {
          service: `chatterpay-service-${$B}`,
          version: '1.0.0'
        }
      });
      Logger.log('Cloud Trace initialized.');
    } catch (error) {
      Logger.error(`Error initializing cloud Trace: ${(error as Error).message}`);
    }
  } else {
    Logger.log('Cloud Trace is not enabled.');
  }
}

/**
 * Logs why startup failed and exits with code 1, after the log stream is written out.
 *
 * @param {...unknown} args - Message and details for the error log
 */
async function exitOnStartupFailure(...args: unknown[]): Promise<void> {
  Logger.error('main', ...args);
  await Logger.flush();
  process.exit(1);
}

/**
 * The main function that initializes the application.
 * It connects to the database and starts the server, within the startup deadline, and handles
 * SIGTERM/SIGINT from the first line, so a signal during startup reports the stage it stopped.
 */
async function main(): Promise<void> {
  const progress = new StartupProgress();
  let server: FastifyInstance | undefined;

  const shutdown = createShutdownHandler({
    progress,
    closeServer: async () => {
      await server?.close();
    },
    closeDatabase: closeDatabaseConnection,
    exit: (code) => process.exit(code)
  });
  process.on('SIGTERM', shutdown.handle);
  process.on('SIGINT', shutdown.handle);

  // Ends the process before Cloud Run's startup probe does, with the stage that did not finish.
  // A pending connection or query is abandoned with the process.
  const disarmDeadline = armStartupDeadline(progress, (message) => {
    if (!shutdown.isClosing()) {
      void exitOnStartupFailure(message);
    }
  });

  try {
    progress.begin('preflight');
    // Every user wallet key is derived from this salt; without it the derivation silently yields
    // keys for other addresses than the ones on record, so the process does not start.
    if (!$S) {
      throw new Error('SEED_INTERNAL_SALT_EVM is not configured');
    }
    secService.assert_bs();
    assertPolymarketCredentialsKeyConfigured();

    initializeCloudTrace();
    registerPolymarketApiAdapter();

    // The database has to be up before the server is built: networkConfigPlugin
    // reads the token list while registering, and mongoose would buffer that
    // query until it times out. Retrying here means a transient connection error
    // delays startup instead of killing the container; the startup deadline above
    // bounds the retries.
    progress.begin('database');
    await connectToDatabaseWithRetry();

    progress.begin('cardano');

    // The six operational settings of the Cardano network live in its `blockchains` document, and
    // this is where they are read: once, before anything can ask for them, and published in memory
    // for the synchronous readers. Doing it per transfer would put a database round trip in the
    // middle of every operation and let two halves of one transfer disagree about the TTL they were
    // built with. Changing any of them therefore takes a restart, which is the deliberate trade.
    // It answers by switching Cardano off, never by stopping the process.
    await loadCardanoNetworkSettings();

    // Before the port opens: an address issued by a deployment whose derivation moved is an address
    // nobody can sign for, and no request should be served until that is ruled out. It answers by
    // switching Cardano off, never by stopping the process — the rest of the product has nothing to
    // do with this deployment's Cardano keys.
    verifyCardanoDerivation();

    // Every Cardano provider request from here on is reserved against the credential's shared daily
    // quota in Mongo, whichever instance and whichever flow sends it.
    installCardanoProviderMeter();

    progress.begin('server');
    server = await startServer();
    disarmDeadline();
    progress.finish();
  } catch (err) {
    disarmDeadline();
    // Closing the database on SIGTERM makes the pending startup step throw; that is the
    // shutdown in progress, not a startup failure.
    if (shutdown.isClosing()) {
      return;
    }
    await exitOnStartupFailure('Error starting application:', err, progress.describe());
  }
}

main();
