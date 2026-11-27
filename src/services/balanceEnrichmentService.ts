import { getCardanoConfig } from '../config/cardanoConfig';
import { Logger } from '../helpers/loggerHelper';
import type { IUser } from '../models/userModel';
import type { AddressBalanceWithNfts, BalanceInfo, Currency } from '../types/commonType';
import { calculateBalances, calculateBalancesTotals, getTokenPrices } from './balanceService';
import { getCardanoTokenBalances, getCardanoTokenSymbols } from './cardano/cardanoBalanceService';
import { deriveCardanoAccount } from './cardano/cardanoWalletService';
import { getFiatQuotes } from './criptoya/criptoYaService';
import { getPolymarketBalanceSummary } from './polymarket';
import { deriveSafeAddress } from './polymarket/polymarketRelayerService';

/** Cardano rows and address of one user, ready to be added to a portfolio. */
type CardanoPortfolio = { address: string; rows: BalanceInfo[] };

/**
 * What a read brought back. `complete` is `false` when the read failed, so the portfolio is missing
 * that part rather than the user having nothing there.
 */
type PortfolioRead<T> = { value: T | null; complete: boolean };

/** Polymarket amounts of one user, with the fiat quotes needed to add them to every total. */
type PolymarketPortfolio = {
  idle_usdc: number;
  positions_value: number;
  total_usd: number;
  fiatQuotes: Awaited<ReturnType<typeof getFiatQuotes>>;
};

/**
 * Reads the user's Cardano wallet and its balances.
 *
 * The address is **derived rather than looked up**, and nothing is written. On Cardano an address
 * is a pure function of a key, so it exists and can receive funds before the user has ever touched
 * the chain — which is exactly what a user in V1 needs, because funding that address themselves is
 * how they get started. Requiring a transfer first in order to see where to send funds would be a
 * loop with no entry point.
 *
 * Best effort: when Cardano is off, or the provider is unreachable, it brings back no value rather
 * than failing. A balance endpoint that throws takes the whole wallet view down.
 *
 * @param phoneNumber - The user's phone number.
 * @returns The Cardano address and its non-zero rows, or no value when there is nothing to add.
 */
async function fetchCardanoPortfolio(
  phoneNumber: string
): Promise<PortfolioRead<CardanoPortfolio>> {
  const config = getCardanoConfig();
  if (!config.enabled) return { value: null, complete: true };

  try {
    const account = deriveCardanoAccount(phoneNumber);
    const catalogue = await getCardanoTokenSymbols();
    // Prices are asked for by ticker, so the catalogue decides which ones to look up. A token with
    // no feed simply comes back without a rate.
    const [prices, fiatQuotes] = await Promise.all([getTokenPrices(catalogue), getFiatQuotes()]);
    const { networkName, balances } = await getCardanoTokenBalances(
      account.address,
      (symbol) => prices.get(symbol.toUpperCase()) ?? 0
    );

    // Zero rows are dropped, the same way `getAddressBalanceWithNfts` drops them for EVM. Keeping
    // them here would put an "ADA 0" row in a list that hides "USDC 0" right next to it, and the
    // address the user has to fund is already in `wallets`.
    const rows = calculateBalances(balances, fiatQuotes, networkName).filter(
      (entry) => entry.balance > 0
    );
    return { value: { address: account.address, rows }, complete: true };
  } catch (error) {
    Logger.warn('enrichWithCardanoBalances', `Skipping Cardano balances: ${String(error)}`);
    return { value: null, complete: false };
  }
}

/**
 * Reads the user's Polymarket balances (idle USDC.e + active positions value).
 * Best effort: without a Polymarket account, with nothing in it, or when the query fails, it
 * brings back no value.
 *
 * @param user - The user, or `null` when the caller could not resolve one.
 * @returns The Polymarket amounts, or no value when there is nothing to add.
 */
async function fetchPolymarketPortfolio(
  user: IUser | null
): Promise<PortfolioRead<PolymarketPortfolio>> {
  if (!user?.polymarket_account?.polygon_address) return { value: null, complete: true };

  const polygonAddress = user.polymarket_account.polygon_address;
  const logKey = `balance-${user.phone_number}`;

  try {
    const eoaAddress = user.wallets[0]?.wallet_eoa;
    const safeAddress =
      user.polymarket_account.wallet_type === 'deposit' && eoaAddress
        ? deriveSafeAddress(eoaAddress)
        : undefined;

    const [{ idle_usdc, positions_value, complete = true }, fiatQuotes] = await Promise.all([
      getPolymarketBalanceSummary(polygonAddress, logKey, safeAddress),
      getFiatQuotes()
    ]);
    const total_usd = idle_usdc + positions_value;
    if (total_usd <= 0) return { value: null, complete };

    return { value: { idle_usdc, positions_value, total_usd, fiatQuotes }, complete };
  } catch (error) {
    Logger.log(
      'warn',
      'balanceController',
      `Polymarket balance enrichment failed: ${String(error)}`
    );
    return { value: null, complete: false };
  }
}

/**
 * Adds the Cardano rows and address to a portfolio and rebuilds its totals from the token rows.
 * Rebuilding drops any amount added to the totals that has no row, such as the Polymarket total, so
 * it is applied before {@link applyPolymarketPortfolio}.
 */
function applyCardanoPortfolio(data: AddressBalanceWithNfts, cardano: CardanoPortfolio): void {
  data.balances.push(...cardano.rows);
  data.wallets.push(cardano.address);
  data.totals = calculateBalancesTotals(data.balances);
}

/**
 * Adds the Polymarket amounts to a portfolio. The total goes into every currency total, not just
 * USD — otherwise the fiat totals (ARS/BRL/UYU) exclude Polymarket while USD includes it, and any
 * client deriving a conversion rate from the totals gets a skewed result.
 */
function applyPolymarketPortfolio(
  data: AddressBalanceWithNfts,
  polymarket: PolymarketPortfolio
): void {
  const { idle_usdc, positions_value, total_usd, fiatQuotes } = polymarket;
  data.polymarket = { idle_usdc, positions_value, total_usd };

  if (data.totals) {
    const USD = 'USD' as const satisfies Currency;
    data.totals[USD] = (data.totals[USD] ?? 0) + total_usd;
    fiatQuotes.forEach(({ currency, rate }) => {
      data.totals[currency] = (data.totals[currency] ?? 0) + total_usd * rate;
    });
  }
}

/**
 * Adds the user's Cardano and Polymarket balances to a portfolio response.
 *
 * Both are read at the same time, so a request waits for the slower of the two rather than for
 * both in turn. They are applied in a fixed order: Cardano rebuilds the totals from the rows, and
 * Polymarket adds its amount on top. Both are best effort; a failure of either leaves its part out.
 *
 * @param data - Portfolio being enriched, mutated in place.
 * @param user - The user, or `null` when the caller could not resolve one.
 * @returns `true` when both parts were read, `false` when one failed and the portfolio is missing
 *   it; a caller that keeps the result must not keep an incomplete one.
 */
export async function enrichWithUserBalances(
  data: AddressBalanceWithNfts,
  user: IUser | null
): Promise<boolean> {
  const noRead: PortfolioRead<CardanoPortfolio> = { value: null, complete: true };
  const [cardano, polymarket] = await Promise.all([
    user ? fetchCardanoPortfolio(user.phone_number) : Promise.resolve(noRead),
    fetchPolymarketPortfolio(user)
  ]);

  if (cardano.value) applyCardanoPortfolio(data, cardano.value);
  if (polymarket.value) applyPolymarketPortfolio(data, polymarket.value);
  return cardano.complete && polymarket.complete;
}
