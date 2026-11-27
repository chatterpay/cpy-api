import type { AddressBalanceWithNfts, BalanceInfo, Currency } from '../types/commonType';

/**
 * Request header that narrows the fiat conversions of a balance response. Fastify exposes request
 * headers with lowercased names.
 */
export const BALANCE_CURRENCIES_HEADER = 'x-balance-currencies';

const USD = 'USD' as const satisfies Currency;

/** Conversions of a balance restricted to USD. The key is absent when the source had no USD value. */
export type UsdConversions = Partial<Pick<Record<Currency, number>, typeof USD>>;

/** A balance row whose `balance_conv` holds USD only. */
export type UsdOnlyBalanceInfo = Omit<BalanceInfo, 'balance_conv'> & {
  balance_conv: UsdConversions;
};

/** A portfolio response whose `balances[].balance_conv` and `totals` hold USD only. */
export type UsdOnlyAddressBalance = Omit<AddressBalanceWithNfts, 'balances' | 'totals'> & {
  balances: UsdOnlyBalanceInfo[];
  totals: UsdConversions;
};

/**
 * Tells whether the value of {@link BALANCE_CURRENCIES_HEADER} asks for USD conversions only.
 *
 * Only `usd` (case-insensitive, surrounding whitespace ignored) does. Any other value, or no header,
 * keeps every currency, so callers that do not send the header get the full response.
 *
 * @param headerValue - Raw header value as Fastify exposes it; a repeated header uses its first value.
 * @returns `true` when the response must carry USD conversions only.
 */
export function wantsUsdOnlyBalance(headerValue: string | string[] | undefined): boolean {
  const value = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return typeof value === 'string' && value.trim().toLowerCase() === 'usd';
}

/** Keeps the USD entry of a conversions record, without adding one the source did not have. */
function pickUsd(conversions: Partial<Record<Currency, number>> | undefined): UsdConversions {
  return conversions && typeof conversions[USD] === 'number' ? { [USD]: conversions[USD] } : {};
}

/**
 * Returns a copy of a portfolio response whose fiat conversions (`balances[].balance_conv` and
 * `totals`) hold USD only. Every other field is kept as is.
 *
 * The input is not mutated: it can be the object stored in the balance cache, which has to keep
 * every currency for the requests that ask for all of them.
 *
 * @param data - Portfolio response with every currency.
 * @returns A new response restricted to USD conversions.
 */
export function toUsdOnlyBalance(data: AddressBalanceWithNfts): UsdOnlyAddressBalance {
  return {
    ...data,
    balances: (data.balances ?? []).map((entry) => ({
      ...entry,
      balance_conv: pickUsd(entry.balance_conv)
    })),
    totals: pickUsd(data.totals)
  };
}
