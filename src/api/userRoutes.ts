import type { FastifyInstance } from 'fastify';

import { updateUserLanguage } from '../controllers/userController';

/**
 * Configures routes related to user settings.
 * @param {FastifyInstance} fastify - Fastify instance
 * @returns {Promise<void>} Resolves once all routes are registered
 */
const userRoutes = async (fastify: FastifyInstance): Promise<void> => {
  /**
   * Route to set the notification language of a user.
   * @route POST /update_user_language/
   */
  fastify.post('/update_user_language/', updateUserLanguage);
};

export default userRoutes;
