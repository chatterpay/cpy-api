import { CACHE_BALANCE_TTL } from '../config/constants';
import { Logger } from '../helpers/loggerHelper';
import BalanceCache from '../models/balanceCacheModel';
import type { IUser } from '../models/userModel';
import type { AddressBalanceWithNfts } from '../types/commonType';

/**
 * Cache of computed balances. Every function is best effort: a failure is logged and the caller
 * computes the balance as if there were no cache, so the cache can make a request faster but never
 * make it fail.
 */

const normalize = (addresses: Iterable<string | undefined | null>): string[] => [
  ...new Set(
    [...addresses]
      .filter((address): address is string => typeof address === 'string' && address.trim() !== '')
      .map((address) => address.trim().toLowerCase())
  )
];

/**
 * Builds the cache key of one balance variant.
 *
 * @param chainId - Active network of the request.
 * @param kind - `phone` for the full portfolio by phone, `wallet` for the one read by address.
 * @param id - The phone number or the wallet address.
 */
export function balanceCacheKey(chainId: number, kind: 'phone' | 'wallet', id: string): string {
  return `${chainId}:${kind}:${id.trim().toLowerCase()}`;
}

/**
 * Every address an operation of this user can name: its EVM wallets on every network, the
 * addresses the portfolio itself lists (Cardano included) and its Polymarket account.
 */
function addressesOf(user: IUser, data: AddressBalanceWithNfts): string[] {
  return normalize([
    ...data.wallets,
    ...(user.wallets ?? []).flatMap((wallet) => [wallet.wallet_proxy, wallet.wallet_eoa]),
    user.polymarket_account?.polygon_address
  ]);
}

/**
 * Returns the cached balance for a key, or `null` when there is none or it expired.
 */
export async function getCachedBalance(key: string): Promise<AddressBalanceWithNfts | null> {
  try {
    const entry = await BalanceCache.findById(key).lean();
    if (!entry || entry.expiresAt.getTime() <= Date.now()) return null;
    return entry.data as AddressBalanceWithNfts;
  } catch (error) {
    Logger.warn('getCachedBalance', `Balance cache read failed for ${key}: ${String(error)}`);
    return null;
  }
}

/**
 * Stores a computed balance for `CACHE_BALANCE_TTL` seconds, indexed by every address of the user.
 */
export async function setCachedBalance(
  key: string,
  user: IUser,
  data: AddressBalanceWithNfts
): Promise<void> {
  try {
    await BalanceCache.updateOne(
      { _id: key },
      {
        $set: {
          wallets: addressesOf(user, data),
          data,
          expiresAt: new Date(Date.now() + CACHE_BALANCE_TTL * 1000)
        }
      },
      { upsert: true }
    );
  } catch (error) {
    Logger.warn('setCachedBalance', `Balance cache write failed for ${key}: ${String(error)}`);
  }
}

/**
 * Drops every cached balance that lists any of these addresses. Called whenever an operation is
 * recorded, with the addresses it moved funds between.
 */
export async function invalidateBalancesForWallets(
  addresses: Array<string | undefined | null>
): Promise<void> {
  const wallets = normalize(addresses);
  if (wallets.length === 0) return;

  try {
    await BalanceCache.deleteMany({ wallets: { $in: wallets } });
  } catch (error) {
    Logger.warn(
      'invalidateBalancesForWallets',
      `Balance cache invalidation failed for ${wallets.join(', ')}: ${String(error)}`
    );
  }
}
