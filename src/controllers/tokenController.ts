import type { FastifyReply, FastifyRequest } from 'fastify';
import { IS_DEVELOPMENT } from '../config/constants';
import { Logger } from '../helpers/loggerHelper';
import { returnErrorResponse, returnSuccessResponse } from '../helpers/requestHelper';
import { isValidEthereumWallet, isValidPhoneNumber } from '../helpers/validationHelper';
import { NotificationEnum } from '../models/templateModel';
import type { IToken } from '../models/tokenModel';
import type { IUser, IUserWallet } from '../models/userModel';
import { coingeckoService } from '../services/coingecko/coingeckoService';
import { getNotificationTemplate } from '../services/notificationService';
import { getUser, getUserWalletByChainId } from '../services/userService';
import { issueTokens } from '../services/walletService';

/**
 * Retrieves all tokens.
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object.
 * @returns {Promise<FastifyReply>} A promise that resolves to the Fastify reply object containing all tokens.
 */
export const getAllTokens = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply> => {
  try {
    // Use the cached tokens from the Fastify instance.
    const { tokens } = request.server;
    return await returnSuccessResponse(reply, 'Tokens fetched successfully', { tokens });
  } catch (error) {
    return returnErrorResponse('getAllTokens', '', reply, 400, 'Failed to fetch tokens');
  }
};

/**
 * Retrieves all token conversion rates from the CoinGecko service.
 *
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object used to send the response.
 * @returns {Promise<FastifyReply>} A promise that resolves with the Fastify reply containing the token conversion rates.
 */
export const getAllTokenConvertionRates = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply> => {
  try {
    const rates = await coingeckoService.getConversationRates();
    return await returnSuccessResponse(reply, 'Tokens conversion rates fetched successfully', {
      rates
    });
  } catch (error) {
    return returnErrorResponse(
      'getAllTokenConvertionRates',
      '',
      reply,
      400,
      'Failed to fetch tokens conversion rates'
    );
  }
};

/**
 * Retrieves a token by its ID.
 * @param {FastifyRequest<{ Params: { id: string } }>} request - The Fastify request object containing the token ID in the params.
 * @param {FastifyReply} reply - The Fastify reply object.
 * @returns {Promise<FastifyReply>} A promise that resolves to the Fastify reply object containing the found token or an error message.
 */
export const getTokenById = async (
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply
): Promise<FastifyReply> => {
  const { id } = request.params as { id: string };

  try {
    // Use the cached tokens from the Fastify instance.
    const { tokens } = request.server;

    // Find the token in the cached array.
    const token = tokens.find((tokenItem: IToken) => tokenItem.id.toString() === id);

    if (!token) {
      return await returnErrorResponse('getTokenById', '', reply, 404, 'Token not found');
    }

    return await returnSuccessResponse(reply, 'Token fetched successfully', token.toJSON());
  } catch (error) {
    return returnErrorResponse('getTokenById', '', reply, 400, 'Failed to fetch token');
  }
};

/**
 * Fastify route handler for issuing tokens.
 *
 * @param request - The Fastify request object containing the recipient's address.
 * @param reply - The Fastify reply object.
 * @returns {Promise<FastifyReply>} A promise that resolves to the Fastify reply object.
 */
export const issueTokensHandler = async (
  request: FastifyRequest<{ Body: { identifier: string } }>,
  reply: FastifyReply
): Promise<FastifyReply> => {
  type RequestBody = {
    identifier: string;
  };

  try {
    if (!request.body) {
      return await returnErrorResponse(
        'issueTokensHandler',
        '',
        reply,
        400,
        'You must send a body with this request.'
      );
    }

    const fastify = request.server;
    if (fastify.networkConfig.environment.toUpperCase() === 'PRODUCTION' || !IS_DEVELOPMENT) {
      return await returnErrorResponse(
        'issueTokensHandler',
        '',
        reply,
        401,
        'This endpoint is disabled on the production blockchains.'
      );
    }

    const { identifier } = request.body as RequestBody;
    if (!identifier) {
      return await returnErrorResponse(
        'issueTokensHandler',
        '',
        reply,
        400,
        'Missing parameters in body. You must send: an identifier (ddress or phone number).'
      );
    }

    if (!isValidEthereumWallet(identifier) && !isValidPhoneNumber(identifier)) {
      const validationError: string = `'${identifier}' is invalid. It must be a Wallet or phone number (without spaces or symbols)`;
      Logger.info('issueTokensHandler', validationError);
      // must return 200, so the bot displays the message instead of an error!
      return await returnSuccessResponse(reply, validationError);
    }

    let finalAddress: string = identifier;

    if (!identifier.toLowerCase().startsWith('0x')) {
      const fromUser: IUser | null = await getUser(identifier);
      if (!fromUser) {
        const { message: walletNotCreatedMessage } = await getNotificationTemplate(
          identifier,
          NotificationEnum.wallet_not_created
        );
        Logger.info('issueTokensHandler', walletNotCreatedMessage);
        // must return 200, so the bot displays the message instead of an error!
        return await returnSuccessResponse(reply, walletNotCreatedMessage);
      }
      const userWallet: IUserWallet | null = getUserWalletByChainId(
        fromUser?.wallets,
        fastify.networkConfig.chainId
      );
      if (!userWallet) {
        const validationError: string = `Wallet not found for user ${identifier} and chain ${fastify.networkConfig.chainId}`;
        Logger.info('issueTokensHandler', validationError);
        // must return 200, so the bot displays the message instead of an error!
        return await returnSuccessResponse(reply, validationError);
      }
      finalAddress = userWallet.wallet_proxy;
    }

    const results = await issueTokens(
      finalAddress,
      request.server.tokens,
      request.server.networkConfig
    );
    return await returnSuccessResponse(reply, 'Tokens minted successfully', { results });
  } catch (error: unknown) {
    if (error instanceof Error) {
      return returnErrorResponse(
        'issueTokensHandler',
        '',
        reply,
        400,
        'Bad Request',
        error.message
      );
    }
    return returnErrorResponse('issueTokensHandler', '', reply, 400, 'Bad Request');
  }
};
