import type { FastifyInstance } from 'fastify';

import { Logger } from '../../helpers/loggerHelper';
import { reconcilePendingUserOperations } from '../../services/userOpFinisherService';
import { BUNDLER_RECONCILE_INTERVAL_MS } from '../constants';

/**
 * Reconciles userOps with an unknown outcome when the server starts and then periodically, so a
 * userOp left pending by a timeout or a restart is resolved without any request waiting for it.
 */
export async function setupUserOpReconciliationPlugin(server: FastifyInstance): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  const run = async () => {
    if (running) return;
    running = true;
    try {
      const examined = await reconcilePendingUserOperations();
      if (examined > 0) {
        Logger.info('userOpReconciliation', `Examined ${examined} pending user operation(s)`);
      }
    } catch (error) {
      Logger.error('userOpReconciliation', error);
    } finally {
      running = false;
    }
  };

  server.addHook('onReady', async () => {
    run();
    timer = setInterval(run, BUNDLER_RECONCILE_INTERVAL_MS);
    timer.unref();
  });

  server.addHook('onClose', async () => {
    if (timer) clearInterval(timer);
  });
}
