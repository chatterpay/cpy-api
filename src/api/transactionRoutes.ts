import type { FastifyInstance } from 'fastify';

import { checkTransactionStatus, makeTransaction } from '../controllers/transactionController';

/**
 * Configures routes related to transactions.
 * @param {FastifyInstance} fastify - Fastify instance
 * @returns {Promise<void>} Resolves once all routes are registered
 */
const transactionRoutes = async (fastify: FastifyInstance): Promise<void> => {
  /**
   * Route to check the status of a transaction
   * @route GET /transaction/:trx_hash/status
   * @param {string} trx_hash - The unique identifier (hash) of the transaction
   * @returns {Object} The status of the transaction
   */
  fastify.get('/transaction/:trx_hash/status', checkTransactionStatus);

  /**
   * Route to make a transaction
   * @route POST /make_transaction/
   * @returns {Object} The result of the transaction operation
   */
  fastify.post('/make_transaction/', makeTransaction);
};

export default transactionRoutes;
