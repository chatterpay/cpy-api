import { Logger } from '../helpers/loggerHelper';
import type { IUser } from '../models/userModel';
import { mongoBlockchainService } from './mongo/mongoBlockchainService';
import { mongoSecurityEventsService } from './mongo/mongoSecurityEventsService';
import { deriveDepositWalletAddress } from './polymarket/polymarketRelayerService';
import { secService } from './secService';
import { computeProxyAddressForEoa } from './web3/rpc/rpcService';

/**
 * Integrity gate for the addresses a flow sends the user's own funds to.
 *
 * Those addresses are stored on the user document, but every one of them can be derived again from
 * the account's identity. A flow that is about to move funds to one of them derives it server-side
 * first and refuses to continue when the stored copy differs: a stored destination that does not
 * match the derivation was written by something other than the code that created it.
 *
 * A mismatch is recorded as an `INTERNAL_DESTINATION_MISMATCH` security event before the error is
 * raised. A derivation that cannot complete (RPC down, relayer unreachable) raises without an
 * event, and the flow aborts all the same.
 */

export type InternalDestination =
  | 'polymarket_deposit_wallet'
  | 'chatterpay_proxy_wallet'
  | 'chatterpay_eoa_wallet';

export class InternalDestinationMismatchError extends Error {
  constructor(
    public readonly destination: InternalDestination,
    public readonly flow: string
  ) {
    super(`Stored ${destination} does not match the address derived for the account (${flow})`);
    this.name = 'InternalDestinationMismatchError';
  }
}

const sameAddress = (stored: string | null | undefined, expected: string): boolean =>
  typeof stored === 'string' && stored.toLowerCase() === expected.toLowerCase();

async function refuse(
  user: IUser,
  destination: InternalDestination,
  flow: string,
  stored: string | null | undefined,
  expected: string
): Promise<never> {
  // `user_id` carries the phone number, as every other security event does.
  await mongoSecurityEventsService.logSecurityEvent({
    user_id: user.phone_number,
    event_type: 'INTERNAL_DESTINATION_MISMATCH',
    metadata: { destination, flow, stored_address: stored ?? null, expected_address: expected }
  });
  Logger.error(
    'internalDestinationService',
    `${destination} mismatch on ${flow} for user ${String(user._id)}: stored ${stored ?? 'none'}, derived ${expected}`
  );
  throw new InternalDestinationMismatchError(destination, flow);
}

/**
 * Verifies the stored Polymarket deposit wallet against the one the relayer derives for the
 * user's EOA.
 *
 * @param user - Account whose `polymarket_account.polygon_address` is about to receive funds.
 * @param privateKey - The account's EOA key, the input of the derivation.
 * @param flow - Name of the calling flow, recorded on the security event.
 * @returns The verified address.
 */
export async function assertPolymarketDepositWallet(
  user: IUser,
  privateKey: string,
  flow: string
): Promise<string> {
  const expected = await deriveDepositWalletAddress(privateKey);
  const stored = user.polymarket_account?.polygon_address;
  if (!sameAddress(stored, expected)) {
    return refuse(user, 'polymarket_deposit_wallet', flow, stored, expected);
  }
  return expected;
}

/**
 * Verifies a ChatterPay proxy address against the one the active network's factory assigns to
 * the EOA derived from the account's phone number.
 *
 * @param user - Account the address is supposed to belong to.
 * @param proxyAddress - The address the flow is about to send funds to.
 * @param flow - Name of the calling flow, recorded on the security event.
 * @returns The verified address.
 */
export async function assertChatterpayProxyWallet(
  user: IUser,
  proxyAddress: string,
  flow: string
): Promise<string> {
  const { chainId } = await mongoBlockchainService.getNetworkConfig();
  const { EOAAddress } = secService.get_us(user.phone_number, chainId.toString());
  const expected = await computeProxyAddressForEoa(EOAAddress);
  if (!sameAddress(proxyAddress, expected)) {
    return refuse(user, 'chatterpay_proxy_wallet', flow, proxyAddress, expected);
  }
  return expected;
}

/**
 * Verifies a stored EOA against the one derived from the account's phone number on the active
 * network.
 *
 * @param user - Account the address is supposed to belong to.
 * @param eoaAddress - The address the flow is about to credit.
 * @param flow - Name of the calling flow, recorded on the security event.
 * @returns The verified address.
 */
export async function assertChatterpayEoaWallet(
  user: IUser,
  eoaAddress: string,
  flow: string
): Promise<string> {
  const { chainId } = await mongoBlockchainService.getNetworkConfig();
  const { EOAAddress: expected } = secService.get_us(user.phone_number, chainId.toString());
  if (!sameAddress(eoaAddress, expected)) {
    return refuse(user, 'chatterpay_eoa_wallet', flow, eoaAddress, expected);
  }
  return expected;
}
