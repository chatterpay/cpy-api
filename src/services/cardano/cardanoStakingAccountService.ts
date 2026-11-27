/**
 * Where a Cardano staking account comes into existence.
 *
 * The account is a row in `cardano_staking_accounts`, and until it exists the user has no staking at
 * all: the sweep only refreshes accounts it finds, and every read answers `no_staking_account`. So
 * the alta lives here, in one function, and the two callers that need it — provisioning a wallet and
 * the sweep's discovery pass — share it rather than each building the row their own way. Two writers
 * of the same row is how the `rewardAddress` of one and the `stakeCredentialHex` of the other end up
 * derived by different rules.
 *
 * The row is created neutral: `state` is `awaiting_consent` and `preference.enabled` is `false`.
 * Creating it makes the position visible and decides nothing. Opting in is the user's, and a row
 * written as enabled would enrol somebody who never agreed to the terms.
 *
 * Nothing here derives an address. Both credentials come from what `users.wallets[]` already holds,
 * and the staking credential the key produces is checked against the one the wallet's own base
 * address carries. A reward address built from a different key is well formed and belongs to an
 * account this user has nothing to do with: it reads as empty forever and a withdrawal against it is
 * refused, both of which look exactly like "no rewards yet".
 */

import type { Types } from 'mongoose';

import { CARDANO_MAINNET_CHAIN_ID } from '../../config/cardanoConfig';
import { getPhoneNumberFormatted } from '../../helpers/formatHelper';
import { Logger } from '../../helpers/loggerHelper';
import CardanoStakingAccount, {
  type ICardanoStakingAccount
} from '../../models/cardanoStakingAccountModel';
import { type IUser, type IUserWallet, UserModel } from '../../models/userModel';
import { countUsersStoredUnderPhone } from '../mongo/userPhoneResolver';
import { decodeCardanoAddress, rewardAddress, stakeCredentialHex } from './cardanoAddressService';

/** Why a wallet did not get an account. */
export type StakingAccountRefusal =
  /** The entry is not a Cardano wallet. */
  | 'not_cardano'
  /** The entry carries no chain id, so which network it belongs to is unknown. */
  | 'no_chain_id'
  /** The entry carries no address. */
  | 'no_address'
  /** The address does not decode as a base address, so it has no staking part. */
  | 'address_not_base'
  /** The entry carries no staking public key, so the reward account cannot be named. */
  | 'no_stake_public_key'
  /** The staking key does not produce the credential the address carries. */
  | 'credential_mismatch'
  /** Another account on this network already holds this staking credential. */
  | 'credential_taken'
  /** The user's account on this network describes a different wallet than the entry given. */
  | 'account_mismatch';

/**
 * What {@link ensureStakingAccount} answered.
 *
 * `relinked` is `true` when the account existed under a user that no longer exists and was linked to
 * this one by {@link linkStakingAccountByCredential}. Nothing else about the account changed.
 */
export type StakingAccountOutcome =
  | { ok: true; created: boolean; relinked: boolean; account: ICardanoStakingAccount }
  | { ok: false; refusal: StakingAccountRefusal; detail: string };

/** Why the account holding a wallet's credential was not linked to the wallet's user. */
export type StakingAccountLinkRefusal =
  /** The wallet entry cannot produce an account; the detail names why. */
  | 'wallet_unusable'
  /** The user lists more than one Cardano wallet on the network, and they differ. */
  | 'wallet_ambiguous'
  /** No account on the network holds the credential. */
  | 'no_account'
  /** The account holding the credential names a different base address or reward address. */
  | 'identity_mismatch'
  /** The user the account names still exists. Two live users never share an account. */
  | 'previous_user_exists'
  /** The phone number is stored unnormalised, or more than one user carries it. */
  | 'phone_ambiguous'
  /** Another user lists the same address or the same staking key. */
  | 'claimed_by_other_user'
  /** The user already has a different account on the network. */
  | 'user_has_other_account'
  /** Relinking is not enabled on mainnet: see {@link linkStakingAccountByCredential}. */
  | 'mainnet_review_required'
  /** The account changed between the checks and the write, to a user other than this one. */
  | 'race_lost';

/** What {@link linkStakingAccountByCredential} answered. */
export type StakingAccountLink =
  | { outcome: 'already_linked'; account: ICardanoStakingAccount }
  | { outcome: 'relinked'; account: ICardanoStakingAccount; previousUserId: string }
  | { outcome: 'refused'; refusal: StakingAccountLinkRefusal; detail: string };

/**
 * The two credentials a staking account is keyed by, read off one wallet entry.
 *
 * @param wallet - The entry from `users.wallets[]`.
 * @returns The address, the reward address and the staking credential, or why the entry cannot have
 *   an account.
 */
function credentialsOf(
  wallet: IUserWallet
): { walletAddress: string; reward: string; credential: string } | StakingAccountRefusal {
  if (wallet.address_type !== 'cardano_base') return 'not_cardano';
  if (typeof wallet.chain_id !== 'number') return 'no_chain_id';

  const walletAddress = wallet.wallet_proxy || wallet.wallet_eoa || '';
  if (walletAddress === '') return 'no_address';

  const decoded = decodeCardanoAddress(walletAddress);
  if (decoded === null || decoded.stakeCredentialHex === undefined) return 'address_not_base';

  const stakePublicKey = wallet.cardano_stake_public_key ?? '';
  if (stakePublicKey === '') return 'no_stake_public_key';

  let credential: string;
  let reward: string;
  try {
    credential = stakeCredentialHex(stakePublicKey);
    reward = rewardAddress(stakePublicKey, decoded.network);
  } catch {
    // A key of the wrong size. Unusable and indistinguishable from a key belonging to somebody else,
    // so it is refused rather than worked around.
    return 'credential_mismatch';
  }

  // The network comes from the address rather than from the chain id: the address is what the funds
  // are at, and a row keyed to the other network would name a reward account on a chain the user has
  // nothing on.
  if (credential !== decoded.stakeCredentialHex) return 'credential_mismatch';

  return { walletAddress, reward, credential };
}

/**
 * The staking account of one wallet, creating it when it does not exist yet.
 *
 * Idempotent, and safe to call on every operation: an account that exists is returned untouched,
 * after checking that it describes this wallet. The write is an upsert with `$setOnInsert`, so a
 * concurrent caller that got there first wins and this one reads what they wrote — which is the same
 * row either way, since every field is derived.
 *
 * When another account already holds the credential, it is linked to this user only under the
 * conditions of {@link linkStakingAccountByCredential}; otherwise the answer is `credential_taken`.
 * No second account is ever created for a credential.
 *
 * @param user - The wallet's owner.
 * @param wallet - The `cardano_base` entry from `users.wallets[]`.
 * @returns The account, or why the wallet cannot have one.
 */
export async function ensureStakingAccount(
  user: IUser,
  wallet: IUserWallet
): Promise<StakingAccountOutcome> {
  const credentials = credentialsOf(wallet);
  if (typeof credentials === 'string') {
    return { ok: false, refusal: credentials, detail: `wallet ${wallet.wallet_proxy ?? '(none)'}` };
  }

  const chainId = wallet.chain_id;
  const userId = user._id;
  const existing = await CardanoStakingAccount.findOne({ userId, chainId }).exec();
  if (existing !== null) {
    // Sharing `{ userId, chainId }` is not enough to be this wallet's account: a row that drifted
    // from the wallet would otherwise be handed back as if it matched.
    if (!describesWallet(existing, credentials)) {
      return {
        ok: false,
        refusal: 'account_mismatch',
        detail: `account ${String(existing._id)} describes another wallet`
      };
    }
    return { ok: true, created: false, relinked: false, account: existing };
  }

  // The collection's other unique index is `{ chainId, stakeCredentialHex }`. Two accounts sharing a
  // credential would both claim the same deposit and both try to register it, so the collision is
  // either resolved by linking the existing account or reported with whose account holds it, rather
  // than surfacing as a duplicate-key error nobody can act on.
  const holder = await CardanoStakingAccount.findOne({
    chainId,
    stakeCredentialHex: credentials.credential
  }).exec();
  if (holder !== null && String(holder.userId) !== String(userId)) {
    const link = await linkStakingAccountByCredential(user, wallet);
    if (link.outcome !== 'refused') {
      return {
        ok: true,
        created: false,
        relinked: link.outcome === 'relinked',
        account: link.account
      };
    }
    return {
      ok: false,
      refusal: 'credential_taken',
      detail: `credential held by account ${String(holder._id)} (not linked: ${link.refusal})`
    };
  }

  const now = new Date();
  await CardanoStakingAccount.updateOne(
    { userId, chainId },
    {
      $setOnInsert: {
        userId,
        chainId,
        walletAddress: credentials.walletAddress,
        rewardAddress: credentials.reward,
        stakeCredentialHex: credentials.credential,
        termsConsent: null,
        preference: { enabled: false, version: 0, updatedAt: now },
        optOut: null,
        state: 'awaiting_consent',
        onChain: {
          registered: false,
          poolId: null,
          governanceDelegation: null,
          depositLovelace: null,
          registrationOrigin: 'unknown',
          withdrawableRewardsLovelace: '0',
          pendingRewardsLovelace: '0',
          lifetimeRewardsLovelace: '0',
          historicalCompleteness: 'partial',
          asOf: null
        },
        depositEconomicOwner: 'user',
        financingMode: null,
        currentLifecycleId: null,
        lastPositiveBalanceAt: null,
        lastObservedAt: null,
        lastSyncAt: null,
        lastError: null,
        autoEnrollSuspendedReason: null
      }
    },
    { upsert: true }
  ).exec();

  const account = await CardanoStakingAccount.findOne({ userId, chainId }).exec();
  if (account === null) {
    // The upsert reported no error and the row is not there. Nothing sensible follows from that, and
    // inventing a return value would hand the caller an account that does not exist.
    return { ok: false, refusal: 'credential_taken', detail: 'the account could not be read back' };
  }

  Logger.log(
    'ensureStakingAccount',
    `Cardano staking account created for ${user.phone_number} on ${chainId}: ${credentials.reward}`
  );
  return { ok: true, created: true, relinked: false, account };
}

/** The credentials {@link credentialsOf} reads off a usable wallet entry. */
type WalletCredentials = { walletAddress: string; reward: string; credential: string };

/**
 * Whether an account names exactly the address, reward address and credential of a wallet.
 *
 * @param account - The account.
 * @param credentials - The wallet's credentials.
 * @returns `true` when all three are equal.
 */
function describesWallet(account: ICardanoStakingAccount, credentials: WalletCredentials): boolean {
  return (
    account.walletAddress === credentials.walletAddress &&
    account.rewardAddress === credentials.reward &&
    account.stakeCredentialHex === credentials.credential
  );
}

/**
 * Whether a database error is a unique-index collision.
 *
 * @param error - What was thrown.
 * @returns `true` for code 11000.
 */
function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}

/**
 * A refusal to link.
 *
 * @param refusal - Why.
 * @param detail - What was found.
 * @returns The outcome.
 */
function refuseLink(refusal: StakingAccountLinkRefusal, detail: string): StakingAccountLink {
  return { outcome: 'refused', refusal, detail };
}

/**
 * Why an account whose user no longer exists may not be linked to this user, or `null` when it may.
 *
 * Reads only local records. Ordered so the common refusal, a previous user that still exists, costs
 * one indexed read; the claimant reads scan `users.wallets`, which has no index, and run last.
 *
 * @param user - The user asking for the account.
 * @param wallet - The user's wallet entry.
 * @param holder - The account holding the wallet's credential.
 * @param credentials - The wallet's credentials.
 * @returns The refusal, or `null`.
 */
async function linkBlocker(
  user: IUser,
  wallet: IUserWallet,
  holder: ICardanoStakingAccount,
  credentials: WalletCredentials
): Promise<StakingAccountLink | null> {
  const { chainId } = holder;

  if ((await UserModel.exists({ _id: holder.userId })) !== null) {
    return refuseLink('previous_user_exists', `account ${String(holder._id)} names a live user`);
  }

  const phone = getPhoneNumberFormatted(user.phone_number);
  if (phone === '' || phone !== user.phone_number) {
    return refuseLink('phone_ambiguous', 'phone number is not stored normalised');
  }
  if ((await countUsersStoredUnderPhone(phone, 2)) > 1) {
    return refuseLink('phone_ambiguous', 'more than one user carries the phone number');
  }

  const other = await CardanoStakingAccount.exists({
    userId: user._id,
    chainId,
    _id: { $ne: holder._id }
  });
  if (other !== null) {
    return refuseLink('user_has_other_account', `user has account ${String(other._id)}`);
  }

  const claimants = await walletClaimants(chainId, [credentials.walletAddress]);
  const othersListing = (claimants.get(credentials.walletAddress) ?? []).filter(
    (claimant) => claimant !== String(user._id)
  );
  if (othersListing.length > 0) {
    return refuseLink('claimed_by_other_user', `address listed by ${othersListing.length} user(s)`);
  }
  // Two entries with different addresses and the same staking key would share the credential.
  const sharingKey = await UserModel.exists({
    _id: { $ne: user._id },
    wallets: {
      $elemMatch: {
        chain_id: chainId,
        address_type: 'cardano_base',
        cardano_stake_public_key: wallet.cardano_stake_public_key
      }
    }
  });
  if (sharingKey !== null) {
    return refuseLink('claimed_by_other_user', 'staking key listed by another user');
  }

  return null;
}

/**
 * The account holding a wallet's staking credential, linked to the wallet's user when it is a
 * verified orphan.
 *
 * `users._id` is a reference to the current document, not the identity of a staking position: a user
 * deleted by hand and created again with the same phone number gets a new `_id` and the same
 * deterministic wallet, and the account keyed by the old `_id` becomes unreachable. The durable key
 * of an account is `{ chainId, stakeCredentialHex }`, and the base address and reward address must
 * also match exactly.
 *
 * The account is linked to `user` only when all of these hold: the wallet entry is usable and the only
 * Cardano wallet the user lists on the network; one account holds the credential and names the same
 * base address and reward address; the user it names no longer exists; the phone number is stored
 * normalised and no other user carries it; the user has no other account on the network; no other
 * user lists the address or the staking key; and the network is not mainnet. The write is a
 * compare-and-swap on the account id, network, credential, addresses and previous `userId`, and only
 * `userId` (and `updatedAt`) changes. Rewards, operations, governance events and deposits reference the
 * account by `accountId`, so they follow it unchanged; consent, preference, opt-out, state and the
 * on-chain snapshot are not touched.
 *
 * Linking authorises nothing. Every action still goes through the PIN, the grant, the assertion and
 * the signer check, and the sweep decides as it would have for the account before the user was
 * created again.
 *
 * Limits. A missing previous user shows that the account is orphaned, not that whoever holds the phone
 * number now held it then: a reassigned phone number would pass these checks. The wallet is derived
 * from the phone number, so that holder can already sign for its funds, but the position's history
 * would also be shown to them. That is why mainnet refuses: enabling it there needs a decision on how
 * to prove continuity of the account holder. Between the check that the previous user is missing and
 * the write, a user created with the old `_id` is not detected; Mongo here may be standalone, so no
 * transaction spans both collections. Re-creating a user with a specific `_id` does not happen through
 * the application.
 *
 * @param user - The user resolved from the authenticated phone number, or the user discovery reads.
 * @param wallet - The user's `cardano_base` entry on the network.
 * @returns The account and whether it was linked by this call, or why it was not.
 */
export async function linkStakingAccountByCredential(
  user: IUser,
  wallet: IUserWallet
): Promise<StakingAccountLink> {
  const credentials = credentialsOf(wallet);
  if (typeof credentials === 'string') return refuseLink('wallet_unusable', credentials);

  const chainId = wallet.chain_id;
  const listed = user.wallets.filter(
    (entry) => entry.chain_id === chainId && entry.address_type === 'cardano_base'
  );
  if (
    listed.some((entry) => (entry.wallet_proxy || entry.wallet_eoa) !== credentials.walletAddress)
  ) {
    return refuseLink('wallet_ambiguous', `${listed.length} Cardano wallets on ${chainId}`);
  }

  const holder = await CardanoStakingAccount.findOne({
    chainId,
    stakeCredentialHex: credentials.credential
  }).exec();
  if (holder === null) return refuseLink('no_account', `no account on ${chainId}`);
  if (!describesWallet(holder, credentials)) {
    return refuseLink('identity_mismatch', `account ${String(holder._id)} names other addresses`);
  }

  const previousUserId = holder.userId;
  if (String(previousUserId) === String(user._id)) {
    return { outcome: 'already_linked', account: holder };
  }
  if (chainId === CARDANO_MAINNET_CHAIN_ID) {
    return refuseLink('mainnet_review_required', `account ${String(holder._id)}`);
  }

  const blocker = await linkBlocker(user, wallet, holder, credentials);
  if (blocker !== null) return blocker;

  let modified: number;
  try {
    const written = await CardanoStakingAccount.updateOne(
      {
        _id: holder._id,
        chainId,
        stakeCredentialHex: credentials.credential,
        walletAddress: credentials.walletAddress,
        rewardAddress: credentials.reward,
        userId: previousUserId
      },
      { $set: { userId: user._id } }
    ).exec();
    modified = written.modifiedCount;
  } catch (error) {
    // `user_chain_unique`: an account for this user on this network was created after the check.
    if (isDuplicateKey(error)) {
      return refuseLink('user_has_other_account', 'user_chain_unique collision');
    }
    throw error;
  }

  const current = await CardanoStakingAccount.findById(holder._id).exec();
  if (current === null || !describesWallet(current, credentials)) {
    return refuseLink('race_lost', `account ${String(holder._id)} changed during the link`);
  }
  if (String(current.userId) !== String(user._id)) {
    return refuseLink('race_lost', `account ${String(holder._id)} was linked to another user`);
  }
  // A concurrent caller wrote the same link first: this call answers as a repeat of it.
  if (modified !== 1) return { outcome: 'already_linked', account: current };

  Logger.warn(
    'linkStakingAccountByCredential',
    `Cardano staking account ${String(current._id)} on ${chainId} relinked from missing user ${String(
      previousUserId
    )} to user ${String(user._id)}`
  );
  return { outcome: 'relinked', account: current, previousUserId: String(previousUserId) };
}

/**
 * Creates the staking account of a wallet without ever failing the caller.
 *
 * For the paths whose job is something else — provisioning a wallet, running a transfer. Staking is
 * not what they were asked to do, and a row that could not be written is a reason to log, not a
 * reason to fail an operation the user is waiting on. The next call creates it.
 *
 * @param user - The wallet's owner.
 * @param wallet - The `cardano_base` entry.
 * @returns Whether an account was created.
 */
export async function ensureStakingAccountQuietly(
  user: IUser,
  wallet: IUserWallet
): Promise<boolean> {
  try {
    const outcome = await ensureStakingAccount(user, wallet);
    if (!outcome.ok) {
      Logger.warn(
        'ensureStakingAccountQuietly',
        `No staking account for ${user.phone_number}: ${outcome.refusal} (${outcome.detail})`
      );
      return false;
    }
    return outcome.created;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    Logger.error(
      'ensureStakingAccountQuietly',
      `Could not create the staking account for ${user.phone_number}: ${detail}`
    );
    return false;
  }
}

/** Why a staking account does not match the wallet of the user it names. */
export type StakingAccountIdentityProblem =
  /** The user the account names does not exist. */
  | 'user_missing'
  /** The user has no Cardano wallet on the account's network. */
  | 'wallet_missing'
  /** The user's wallet entry cannot produce an account; the detail names why. */
  | 'wallet_unusable'
  /** The account's base address is not the user's wallet address. */
  | 'wallet_address_mismatch'
  /** The account's reward address is not the one the user's wallet produces. */
  | 'reward_address_mismatch'
  /** The account's stake credential is not the one the user's wallet carries. */
  | 'credential_mismatch'
  /** Another user's wallets list the same address. */
  | 'wallet_claimed_by_other_user';

export type StakingAccountIdentity =
  | { ok: true }
  | { ok: false; problem: StakingAccountIdentityProblem; detail: string };

/**
 * Whether a staking account describes the Cardano wallet of the user it names.
 *
 * Ownership comes from `users.wallets[]`: the account must name an existing user, that user must hold
 * a Cardano wallet on the account's network, and the address, reward address and credential on the
 * account must be the ones that wallet entry produces, by the same rule the account is created with.
 * Nothing is derived from anything else to make a mismatch match.
 *
 * `ensureStakingAccount` compares an existing account with the wallet entry it is given; this check
 * also covers the account's user, its wallet list and the other users' claims, for the sweep.
 *
 * Pure. The other users' claims are read beforehand by {@link walletClaimants}, once for a whole
 * batch.
 *
 * @param account - The account.
 * @param user - The user it names, or `null` when none exists.
 * @param claimants - Users whose wallets list each address, from {@link walletClaimants}.
 * @returns Whether it matches, and why not.
 */
export function verifyStakingAccountIdentity(
  account: ICardanoStakingAccount,
  user: IUser | null,
  claimants: ReadonlyMap<string, readonly string[]>
): StakingAccountIdentity {
  if (user === null) {
    return { ok: false, problem: 'user_missing', detail: `user ${String(account.userId)}` };
  }

  const wallets = user.wallets.filter(
    (entry) => entry.chain_id === account.chainId && entry.address_type === 'cardano_base'
  );
  if (wallets.length === 0) {
    return { ok: false, problem: 'wallet_missing', detail: `chain ${account.chainId}` };
  }
  // The entry the account was created from, when there is one; otherwise the first, which is the
  // entry discovery would have used.
  const wallet =
    wallets.find((entry) => (entry.wallet_proxy || entry.wallet_eoa) === account.walletAddress) ??
    wallets[0];

  const credentials = credentialsOf(wallet);
  if (typeof credentials === 'string') {
    return { ok: false, problem: 'wallet_unusable', detail: credentials };
  }
  if (credentials.walletAddress !== account.walletAddress) {
    return { ok: false, problem: 'wallet_address_mismatch', detail: 'base address differs' };
  }
  if (credentials.reward !== account.rewardAddress) {
    return { ok: false, problem: 'reward_address_mismatch', detail: 'reward address differs' };
  }
  if (credentials.credential !== account.stakeCredentialHex) {
    return { ok: false, problem: 'credential_mismatch', detail: 'stake credential differs' };
  }

  const others = (claimants.get(account.walletAddress) ?? []).filter(
    (userId) => userId !== String(user._id)
  );
  if (others.length > 0) {
    return {
      ok: false,
      problem: 'wallet_claimed_by_other_user',
      detail: `also listed by ${others.length} other user(s)`
    };
  }

  return { ok: true };
}

/**
 * The users whose Cardano wallets list each of the given addresses.
 *
 * One query for the whole batch: `users.wallets` has no index, so a lookup per account would read
 * the collection once per account.
 *
 * @param chainId - The network.
 * @param addresses - The base addresses to look for.
 * @returns For each address found, the ids of the users listing it.
 */
export async function walletClaimants(
  chainId: number,
  addresses: readonly string[]
): Promise<Map<string, string[]>> {
  const claimants = new Map<string, string[]>();
  if (addresses.length === 0) return claimants;

  const users = await UserModel.find({
    wallets: {
      $elemMatch: {
        chain_id: chainId,
        address_type: 'cardano_base',
        $or: [{ wallet_proxy: { $in: addresses } }, { wallet_eoa: { $in: addresses } }]
      }
    }
  })
    .select('_id wallets')
    .lean<{ _id: Types.ObjectId; wallets: IUserWallet[] }[]>();

  const wanted = new Set(addresses);
  const listings = users.flatMap((user) =>
    user.wallets
      .filter((entry) => entry.chain_id === chainId && entry.address_type === 'cardano_base')
      .flatMap((entry) => [...new Set([entry.wallet_proxy, entry.wallet_eoa])])
      .filter((address) => wanted.has(address))
      .map((address) => ({ address, userId: String(user._id) }))
  );
  for (const { address, userId } of listings) {
    claimants.set(address, [...(claimants.get(address) ?? []), userId]);
  }
  return claimants;
}
