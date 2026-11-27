import type { IBlockchain } from '../models/blockchainModel';
import type { IToken } from '../models/tokenModel';
import type { IUser } from '../models/userModel';
import type { AddressBalanceWithNfts } from '../types/commonType';
import { balanceCacheKey, getCachedBalance, setCachedBalance } from './balanceCacheService';
import { enrichWithUserBalances } from './balanceEnrichmentService';
import { getAddressBalanceWithNfts } from './balanceService';

/** Inputs of one portfolio read; the same ones {@link getAddressBalanceWithNfts} takes. */
export type PortfolioBalanceRequest = {
  /** The owner of the wallet, or `null` when it could not be resolved. */
  user: IUser | null;
  /** Set for the full portfolio by phone (NFT certificates included), `null` for the one by address. */
  phoneNumber: string | null;
  proxyAddress: string;
  eoaAddress: string;
  networkConfig: IBlockchain;
  tokens: IToken[];
};

/**
 * Balance of a user across the EVM wallet of the active network, Cardano and Polymarket, served
 * from the balance cache when there is a current entry.
 *
 * A computed result is kept only when it is complete and has a resolved owner: the EVM read
 * reports a failure as an empty portfolio, and Cardano and Polymarket report theirs through
 * {@link enrichWithUserBalances}, so a degraded answer is returned to this caller but not stored
 * for the next ones. Operations drop the entries of the addresses they touch
 * (see `invalidateBalancesForWallets`).
 *
 * @param request - What to read.
 * @returns The portfolio, in the same shape the balance endpoints have always returned.
 */
export async function getPortfolioBalance(
  request: PortfolioBalanceRequest
): Promise<AddressBalanceWithNfts> {
  const { user, phoneNumber, proxyAddress, eoaAddress, networkConfig, tokens } = request;
  const key = balanceCacheKey(
    networkConfig.chainId,
    phoneNumber ? 'phone' : 'wallet',
    phoneNumber ?? proxyAddress
  );

  if (user) {
    const cached = await getCachedBalance(key);
    if (cached) return cached;
  }

  const data = await getAddressBalanceWithNfts(
    phoneNumber,
    proxyAddress,
    eoaAddress,
    networkConfig,
    tokens
  );
  const evmRead = Object.keys(data.totals ?? {}).length > 0;
  const enrichmentsComplete = await enrichWithUserBalances(data, user);

  if (user && evmRead && enrichmentsComplete) await setCachedBalance(key, user, data);
  return data;
}
