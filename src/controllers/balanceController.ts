import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  BALANCE_CURRENCIES_HEADER,
  toUsdOnlyBalance,
  wantsUsdOnlyBalance
} from '../helpers/balanceCurrencyHelper';
import { Logger } from '../helpers/loggerHelper';
import { returnErrorResponse, returnSuccessResponse } from '../helpers/requestHelper';
import { isValidEthereumWallet, isValidPhoneNumber } from '../helpers/validationHelper';
import type { IBlockchain } from '../models/blockchainModel';
import { NotificationEnum } from '../models/templateModel';
import type { IToken } from '../models/tokenModel';
import type { IUser, IUserWallet } from '../models/userModel';
import {
  calculateBalances,
  calculateBalancesTotals,
  getTokenPrices
} from '../services/balanceService';
import {
  getCardanoTokenBalances,
  getCardanoTokenSymbols,
  isCardanoWalletAddress
} from '../services/cardano/cardanoBalanceService';
import { getFiatQuotes } from '../services/criptoya/criptoYaService';
import { fetchExternalDeposits } from '../services/externalDepositsService';
import { getNotificationTemplate } from '../services/notificationService';
import { getPortfolioBalance } from '../services/portfolioBalanceService';
import { getUser, getUserWalletByChainId } from '../services/userService';
import type { BalanceInfo, Currency } from '../types/commonType';

type CheckExternalDepositsQuery = {
  sendNotification?: string;
};

/**
 * Handles the request to check external deposits.
 *
 * Reads the `sendNotification` flag from the query parameters and fetches
 * external deposits filtered by router and pool addresses.
 *
 * @param request - Fastify request with optional `sendNotification` query param
 * @param reply - Fastify reply object
 * @returns A response with the deposit status
 */
export const checkExternalDeposits = async (
  request: FastifyRequest<{ Querystring: CheckExternalDepositsQuery }>,
  reply: FastifyReply
) => {
  const fastify = request.server;
  const { routerAddress, poolAddress } = fastify.networkConfig.contracts;

  // Read sendNotification from query params and convert to boolean
  const sendNotification = request.query?.sendNotification === 'true';

  const depositsStatus = await fetchExternalDeposits(
    routerAddress!,
    poolAddress!,
    fastify.networkConfig.chainId,
    sendNotification
  );
  return returnSuccessResponse(reply, depositsStatus);
};

/**
 * Route handler for `GET /balance/:wallet`, a public route.
 *
 * Answers the on-chain balances of the address it is given (an EVM address read on the active
 * network, or a Cardano address) and nothing that depends on who owns it.
 *
 * @param request - Fastify request carrying the address in `params.wallet`.
 * @param reply - Fastify reply.
 * @returns The reply with `balances`, `totals`, `certificates` (always empty) and `wallets`.
 */
export const walletBalance = async (
  request: FastifyRequest<{ Params: { wallet: string } }>,
  reply: FastifyReply
): Promise<FastifyReply> => {
  const { wallet } = request.params;

  if (!wallet) {
    return returnErrorResponse('walletBalance', '', reply, 400, 'Wallet address is required');
  }

  // A Cardano address is answered from the chain's UTxO set rather than from token contracts. The
  // response keeps the `balances` / `totals` shape every existing caller already reads, so nothing
  // downstream has to learn a second contract to show an ADA balance.
  if (isCardanoWalletAddress(wallet)) {
    try {
      // Every display attribute comes from the token catalogue, exactly as the EVM rows do — the
      // database is what says which assets exist on this network, how they are named and how they
      // are scaled. The same price and fiat path is reused so an ADA row converts to USD/ARS/BRL/UYU
      // like a USDC row does.
      const catalogue = await getCardanoTokenSymbols();
      const [prices, fiatQuotes] = await Promise.all([getTokenPrices(catalogue), getFiatQuotes()]);
      const {
        networkName,
        balances: tokenBalances,
        raw
      } = await getCardanoTokenBalances(wallet, (symbol) => prices.get(symbol.toUpperCase()) ?? 0);
      // Same rule as the EVM branch: a token the address does not hold is not a row.
      const balances = calculateBalances(tokenBalances, fiatQuotes, networkName).filter(
        (entry) => entry.balance > 0
      );

      return await returnSuccessResponse(reply, 'Wallet balance fetched successfully', {
        balances,
        totals: calculateBalancesTotals(balances),
        certificates: [],
        wallets: [wallet],
        // The UTxO detail the generic shape has nowhere to put: how much ADA sits beside native
        // assets and therefore cannot be reached by an ADA transfer.
        cardano: raw
      });
    } catch (err) {
      return returnErrorResponse(
        'walletBalance',
        (err as Error).message ?? '',
        reply,
        500,
        'Internal Server Error'
      );
    }
  }

  if (!isValidEthereumWallet(wallet)) {
    return returnErrorResponse(
      'walletBalance',
      '',
      reply,
      400,
      'Wallet must be a valid ethereum wallet address'
    );
  }

  try {
    const { networkConfig, tokens } = request.server as {
      networkConfig: IBlockchain;
      tokens: IToken[];
    };

    Logger.log('walletBalance', `Tokens: ${tokens?.length}, Chain: ${networkConfig?.chainId}`);

    // Public route: only what the chain says about this address. The owner is not looked up, so no
    // phone NFTs, no EOA, and none of the owner's Cardano or Polymarket balances, which would tie
    // this address to the user's other accounts. Without an owner the result is not cached.
    const data = await getPortfolioBalance({
      user: null,
      phoneNumber: null,
      proxyAddress: wallet,
      eoaAddress: '',
      networkConfig,
      tokens
    });

    return await returnSuccessResponse(reply, 'Wallet balance fetched successfully', data);
  } catch (err) {
    // Extremely defensive: service already returns empty data on failure,
    // but if something truly unexpected happens, fail clearly.
    return returnErrorResponse(
      'walletBalance',
      (err as Error).message ?? '',
      reply,
      500,
      'Internal Server Error'
    );
  }
};

/**
 * Route handler for getting balance by phone number.
 *
 * With the `X-Balance-Currencies: usd` request header, `balances[].balance_conv` and `totals` carry
 * USD only. Without it, or with any other value, the response carries every fiat currency.
 *
 * @param request - Fastify request with `channel_user_id` query param and optional
 *   `X-Balance-Currencies` header.
 * @param reply - Fastify reply.
 * @returns The reply with `balances`, `totals`, `certificates`, `wallets` and, when the user has
 *   one, `polymarket`.
 */
export const balanceByPhoneNumber = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply> => {
  const { channel_user_id: phone } = request.query as { channel_user_id?: string };

  if (!phone) {
    return returnErrorResponse('balanceByPhoneNumber', '', reply, 400, 'Phone number is required');
  }

  if (!isValidPhoneNumber(phone)) {
    const msgError = `'${phone}' is invalid. 'phone' parameter must be a phone number (without spaces or symbols)`;
    return returnErrorResponse('balanceByPhoneNumber', '', reply, 400, msgError);
  }

  try {
    const user: IUser | null = await getUser(phone);
    if (!user) {
      const { message } = await getNotificationTemplate(phone, NotificationEnum.wallet_not_created);
      Logger.info('balanceByPhoneNumber', message);
      return await returnSuccessResponse(reply, message);
    }

    const { networkConfig, tokens } = request.server as {
      networkConfig: IBlockchain;
      tokens: IToken[];
    };

    const { chainId } = networkConfig;
    const userWallet: IUserWallet | null = getUserWalletByChainId(user.wallets, chainId);

    if (!userWallet || !userWallet.wallet_proxy) {
      const { message } = await getNotificationTemplate(phone, NotificationEnum.wallet_not_created);
      return await returnSuccessResponse(reply, message);
    }

    const data = await getPortfolioBalance({
      user,
      phoneNumber: user.phone_number,
      proxyAddress: userWallet.wallet_proxy,
      eoaAddress: userWallet.wallet_eoa ?? '',
      networkConfig,
      tokens
    });

    // Narrowed on a copy after the portfolio is read, so the cached portfolio keeps every currency
    // for the callers that do not send the header.
    const body = wantsUsdOnlyBalance(request.headers[BALANCE_CURRENCIES_HEADER])
      ? toUsdOnlyBalance(data)
      : data;

    return await returnSuccessResponse(reply, 'Wallet balance fetched successfully', body);
  } catch (err) {
    return returnErrorResponse(
      'balanceByPhoneNumber',
      (err as Error).message ?? '',
      reply,
      500,
      'Internal Server Error'
    );
  }
};

/**
 * Route handler for getting wallet balance by phone number (simplified response).
 *
 * @param {FastifyRequest} request - Fastify request with `channel_user_id` query param.
 * @param {FastifyReply} reply - Fastify reply instance.
 * @returns {Promise<FastifyReply>} Simplified balance response.
 */
export const balanceByPhoneNumberSync = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply> => {
  const { channel_user_id: phone } = request.query as { channel_user_id?: string };

  if (!phone) {
    return returnErrorResponse('balanceByPhoneNumber', '', reply, 400, 'Phone number is required');
  }

  if (!isValidPhoneNumber(phone)) {
    const msgError = `'${phone}' is invalid. 'phone' parameter must be a phone number (without spaces or symbols)`;
    return returnErrorResponse('balanceByPhoneNumber', '', reply, 400, msgError);
  }

  try {
    const user: IUser | null = await getUser(phone);
    if (!user) {
      const { message } = await getNotificationTemplate(phone, NotificationEnum.wallet_not_created);
      return await returnSuccessResponse(reply, message);
    }

    const { networkConfig, tokens } = request.server as {
      networkConfig: IBlockchain;
      tokens: IToken[];
    };

    const userWallet: IUserWallet | null = getUserWalletByChainId(
      user.wallets,
      networkConfig.chainId
    );

    if (!userWallet || !userWallet.wallet_proxy || !userWallet.wallet_eoa) {
      return await returnErrorResponse('balanceByPhoneNumber', '', reply, 404, 'Wallet not found');
    }

    // Same portfolio as the async variant: both answer the same question, and having one of them
    // omit an asset class is how two screens end up disagreeing about what a user holds.
    const data = await getPortfolioBalance({
      user,
      phoneNumber: user.phone_number,
      proxyAddress: userWallet.wallet_proxy,
      eoaAddress: userWallet.wallet_eoa,
      networkConfig,
      tokens
    });

    const USD = 'USD' as const satisfies Currency;

    const balances: BalanceInfo[] = Array.isArray(data.balances) ? data.balances : [];

    const sorted: BalanceInfo[] = balances
      .slice()
      .sort((a, b) => (b.balance_conv?.[USD] ?? 0) - (a.balance_conv?.[USD] ?? 0))
      .slice(0, 5);

    const tokenLines: string[] = sorted.map((t) => {
      const symbol: string = t.token ?? '—';
      const amount = t.balance;
      const usdRaw = t.balance_conv?.[USD] ?? 0;

      const usdFormatted = Number(usdRaw).toFixed(2);

      if (usdRaw > 0) {
        return `${symbol}: ${amount} (~ $${usdFormatted})`;
      }

      return `${symbol}: ${amount}`;
    });

    // Include Polymarket balance in the text summary
    if (data.polymarket && data.polymarket.total_usd > 0) {
      const pm = data.polymarket;
      if (pm.positions_value > 0) {
        tokenLines.push(`Polymarket Positions: ~ $${pm.positions_value.toFixed(2)}`);
      }
      if (pm.idle_usdc > 0) {
        tokenLines.push(
          `Polymarket USDC.e: ${pm.idle_usdc.toFixed(2)} (~ $${pm.idle_usdc.toFixed(2)})`
        );
      }
    }

    const totalUsdRaw = data.totals?.[USD] ?? 0;
    const totalUsdFormatted = Number(totalUsdRaw).toFixed(2);

    const textResponse: string = [...tokenLines, `Total: $${totalUsdFormatted}`].join('\n');

    return await returnSuccessResponse(reply, textResponse);
  } catch (err) {
    return returnErrorResponse(
      'balanceByPhoneNumber',
      (err as Error).message ?? '',
      reply,
      500,
      'Internal Server Error'
    );
  }
};
