/**
 * Cardano wallets: derived, then remembered.
 *
 * The derivation is the source of truth and the database is a cache of it. That inversion is not
 * how the EVM side works, and it is what Cardano's account model buys: an address is a pure
 * function of a public key (CIP-19), so it exists and can receive funds before anything is written
 * anywhere. Nothing here performs a chain call, and provisioning a wallet costs one Mongo write and
 * no gas.
 *
 * The practical consequence is the one that matters for transfers: **a recipient who has never used
 * Cardano still has a Cardano address**, so sending to a phone number works the first time, without
 * asking them to do anything first.
 */

import { getCardanoConfig } from '../../config/cardanoConfig';
import { getPhoneNumberForNewUser } from '../../helpers/formatHelper';
import { Logger } from '../../helpers/loggerHelper';
import { type IUser, type IUserWallet, UserModel } from '../../models/userModel';
import type { CardanoAccount } from '../../types/cardanoType';
import { mongoCountryService } from '../mongo/mongoCountryService';
import { mongoSecurityEventsService } from '../mongo/mongoSecurityEventsService';
import { findUserByPhone } from '../mongo/userPhoneResolver';
import { getUserWalletByChainId } from '../userService';
import { cardanoSignerService } from './cardanoSignerService';
import { ensureStakingAccountQuietly } from './cardanoStakingAccountService';

/** A user's Cardano wallet, as the rest of the code needs it. */
export interface CardanoWallet {
  /** Bech32 address on the configured network. */
  address: string;
  /** Raw Ed25519 public key, hex with `0x`. */
  publicKey: string;
  /** Whether this call is what persisted it. */
  wasCreated: boolean;
}

/**
 * The Cardano account a phone number resolves to, without touching the database.
 *
 * Every path that provisions, stores or signs for a Cardano address goes through here, which is
 * why the availability of the family is asserted here rather than trusted from the caller. The
 * callers do check — but a derivation is the one operation whose result looks correct even when the
 * configuration behind it is wrong, so the last function before the key material refuses on its
 * own rather than relying on somebody upstream having asked.
 *
 * @param phoneNumber - The user's phone number, in any accepted format.
 * @returns The derived account.
 * @throws Error `CARDANO_DISABLED` when the family is unavailable, carrying the reason.
 */
export function deriveCardanoAccount(phoneNumber: string): CardanoAccount {
  const { network, chainId, enabled, disabledReason } = getCardanoConfig();
  if (!enabled) throw new Error(`CARDANO_DISABLED: ${disabledReason || 'disabled'}`);
  return cardanoSignerService.getAccount(phoneNumber, network, chainId);
}

/**
 * Builds the `wallets[]` entry for a Cardano account.
 *
 * `wallet_proxy` and `wallet_eoa` both carry the bech32 address on purpose. There is no proxy and
 * no EOA here — but every existing reader in the product (bot, dashboard, balance, notifications)
 * reaches for `wallet_proxy`, and giving them an address they can display is what keeps this from
 * being a change that ripples through all of them.
 *
 * @param account - The derived account.
 * @param chainId - Internal chain id of the Cardano network.
 * @returns The wallet entry to persist.
 */
function walletEntryFor(account: CardanoAccount, chainId: number): IUserWallet {
  return {
    wallet_proxy: account.address,
    wallet_eoa: account.address,
    created_with_chatterpay_proxy_address: '',
    created_with_factory_address: '',
    chain_id: chainId,
    status: 'active',
    address_type: 'cardano_base',
    cardano_public_key: account.publicKey,
    cardano_stake_public_key: account.stakePublicKey
  };
}

/**
 * The Cardano wallet of an existing user, provisioning it on first use.
 *
 * Idempotent, and safe to call on every transfer: the address is derived either way, so the write
 * only records what was already true.
 *
 * @param user - The user document. Mutated and saved when a wallet is added.
 * @returns The wallet.
 * @throws Error `CARDANO_ADDRESS_MISMATCH` when the stored address is not the one this deployment's
 *   keys derive. That means the seed changed, or the row was written by a different deployment —
 *   either way the funds are at an address these keys cannot sign for, and continuing would build a
 *   transaction nobody can authorise.
 */
export async function ensureCardanoWalletForUser(user: IUser): Promise<CardanoWallet> {
  const { chainId, network } = getCardanoConfig();
  const account = deriveCardanoAccount(user.phone_number);
  const existing = getUserWalletByChainId(user.wallets, chainId);

  if (existing) {
    if (existing.wallet_proxy !== account.address) {
      // The detail is what makes this actionable — the address is a pure function of its inputs, so
      // a mismatch means one of them changed — and it belongs in the log and nowhere else. The
      // message on the error travels to the user through the failure path, so it carries the code
      // alone: the two addresses and the fingerprint are not theirs to read.
      Logger.error(
        'ensureCardanoWalletForUser',
        `CARDANO_ADDRESS_MISMATCH: stored ${existing.wallet_proxy}, derived ${account.address}, ` +
          `network(${network}) chainId(${chainId})`
      );
      await mongoSecurityEventsService.logSecurityEvent({
        user_id: user.phone_number,
        event_type: 'INTERNAL_DESTINATION_MISMATCH',
        metadata: {
          destination: 'cardano_wallet',
          flow: 'ensure_cardano_wallet',
          stored_address: existing.wallet_proxy,
          expected_address: account.address
        }
      });
      throw new Error('CARDANO_ADDRESS_MISMATCH');
    }
    // The staking account is ensured here too, not only on the branch that writes the wallet. Every
    // wallet provisioned before staking existed reaches this branch and no other, so creating it only
    // alongside a new wallet would leave exactly the users who have been here longest without one.
    await ensureStakingAccountQuietly(user, existing);
    return { address: account.address, publicKey: account.publicKey, wasCreated: false };
  }

  // An atomic append rather than `user.save()`.
  //
  // The document handed to this function is often minutes old by the time it gets here: a transfer
  // loads the user, then takes the operation lock and runs the security gate, and both of those
  // write. Saving the stale copy fails Mongoose's optimistic concurrency check with a `VersionError`
  // — which is what a transfer used to die on, after having already opened the lock.
  //
  // The filter is the idempotency: if a concurrent request added the wallet first, it matches
  // nothing and nothing happens, which is the same outcome as the branch above. There is no
  // conflict to resolve because the value being written is derived, so both writers would have
  // written the same entry.
  const entry = walletEntryFor(account, chainId);
  await UserModel.updateOne(
    { _id: user._id, 'wallets.chain_id': { $ne: chainId } },
    { $push: { wallets: entry } }
  );
  // The caller keeps using this document, so the in-memory copy has to agree with the database.
  if (!getUserWalletByChainId(user.wallets, chainId)) user.wallets.push(entry);

  Logger.log(
    'ensureCardanoWalletForUser',
    `Cardano wallet provisioned for ${user.phone_number}: ${account.address}`
  );

  // Alongside the wallet, so a user who asks about staking right after signing up has a position to
  // be shown rather than a refusal. Best effort: staking is not what provisioning was asked to do.
  await ensureStakingAccountQuietly(user, entry);

  return { address: account.address, publicKey: account.publicKey, wasCreated: true };
}

/**
 * The Cardano wallet of a phone number, creating the user when there is none.
 *
 * The user this creates carries only what Cardano needs. It is deliberately not routed through
 * `createUserWithWallet`, which computes an ERC-4337 proxy address and registers it with Alchemy:
 * a Cardano-only recipient has no EVM wallet to provision, and doing it anyway would create an
 * account on a network they never asked for.
 *
 * @param phoneNumber - The recipient's phone number.
 * @returns The user and their Cardano wallet.
 */
export async function getOrCreateCardanoWallet(
  phoneNumber: string
): Promise<{ user: IUser; wallet: CardanoWallet }> {
  // Resolved across the spellings of the number (see `userPhoneResolver`); a new user is stored
  // under the spelling WhatsApp uses, so the owner finds it when they write to the bot.
  let user = await findUserByPhone(phoneNumber);

  if (!user) {
    const formatted = getPhoneNumberForNewUser(phoneNumber);
    const { chainId } = getCardanoConfig();
    const account = deriveCardanoAccount(formatted);
    Logger.log(
      'getOrCreateCardanoWallet',
      `Phone ${formatted} not registered, creating with Cardano wallet ${account.address}`
    );
    const entry = walletEntryFor(account, chainId);
    const language = await mongoCountryService.getNotificationLanguageByPhoneNumber(formatted);
    user = new UserModel({
      phone_number: formatted,
      wallets: [entry],
      creationDate: new Date(),
      settings: { notifications: { language } }
    });
    await user.save();
    // The same alta `ensureCardanoWalletForUser` runs next to a new wallet. Without it a recipient
    // created here is answered `no_staking_account` until the sweep's discovery pass reaches them.
    // After the save, because the account is keyed by the user's `_id`.
    await ensureStakingAccountQuietly(user, entry);
    return {
      user,
      wallet: { address: account.address, publicKey: account.publicKey, wasCreated: true }
    };
  }

  return { user, wallet: await ensureCardanoWalletForUser(user) };
}
