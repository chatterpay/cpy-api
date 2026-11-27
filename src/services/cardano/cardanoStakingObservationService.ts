/**
 * Reading what the chain already says about a stake credential, and writing down only that.
 *
 * This runs before any decision and it is deliberately incapable of making one. Its whole job is to
 * turn a provider's answer into the account's `onChain` snapshot, a set of reward facts and a
 * governance history — and to do it in a way that is correct for the case the rest of the design
 * would otherwise get wrong: **a wallet that was already staking before ChatterPay looked at it.**
 *
 * On Cardano a stake credential belongs to the key. A user who delegated their wallet in a browser
 * wallet a year ago arrives here registered, delegated, with a deposit locked and rewards accrued,
 * and none of it was ChatterPay's doing. Three things follow, and each of them is a rule this module
 * enforces rather than a case it happens to handle:
 *
 * - **It is not re-registered.** The ledger refuses a second registration for a live credential, so
 *   the only thing a retry buys is a sponsor fee spent to learn what a read would have said.
 * - **No deposit event is invented.** `cardano_staking_deposit_events` records deposits ChatterPay
 *   moved. Writing a row for a deposit somebody else paid would put a payment in the ledger of this
 *   service that never passed through it.
 * - **The deposit figure is read, not assumed.** An exit has to refund exactly what was locked, and
 *   that is not necessarily today's protocol parameter. Where the provider reports the figure it is
 *   recorded; where it does not, it stays `null`, and an exit is blocked rather than built on a
 *   guess that would fail to balance after a fee had been spent.
 *
 * **Nothing here writes a zero it did not read.** A provider that fails leaves the previous snapshot
 * exactly where it was and `asOf` untouched, because a stale figure that is visibly stale is worth
 * more than a fresh-looking zero — and `asOf` is what every economic guard downstream checks.
 */

import type { Types } from 'mongoose';

import { Logger } from '../../helpers/loggerHelper';
import CardanoStakingAccount, {
  type CardanoGovernanceDelegation,
  type ICardanoStakingAccount
} from '../../models/cardanoStakingAccountModel';
import CardanoStakingGovernanceEvent from '../../models/cardanoStakingGovernanceEventModel';
import CardanoStakingOperation from '../../models/cardanoStakingOperationModel';
import CardanoStakingReward from '../../models/cardanoStakingRewardModel';
import { sameDRep } from './cardanoDRepIdService';
import { CardanoProviderError } from './cardanoProviderService';
import {
  type CardanoRegistrationRecord,
  type CardanoStakeAccountState,
  type CardanoStakingProvider,
  depositInForce
} from './cardanoStakingProviderService';

/** What an observation established. */
export type StakingObservationOutcome =
  /** The chain answered and the snapshot was updated. */
  | 'observed'
  /** The provider could not answer. Nothing was written and the old snapshot stands. */
  | 'unavailable';

/**
 * The reward history read of one observation.
 *
 * - `not_read`: the observation did not ask for it.
 * - `unreadable`: the provider did not answer; nothing about the stored credits is established.
 * - `complete`: the provider answered with every credit, and each was written or already on file
 *   unless `rewardWriteFailures` says otherwise.
 * - `partial`: the provider answered with part of the history only.
 */
export type StakingRewardHistoryRead = 'not_read' | 'unreadable' | 'complete' | 'partial';

/** Who registered a credential, as far as the evidence goes. */
export type StakingRegistrationOrigin = ICardanoStakingAccount['onChain']['registrationOrigin'];

/** A change this observation made to the stored origin, and what it rested on. */
export interface StakingOriginChange {
  from: StakingRegistrationOrigin;
  to: StakingRegistrationOrigin;
  evidence: string;
}

export interface StakingObservation {
  outcome: StakingObservationOutcome;
  /** Why it failed, when it did. */
  reason: string | null;
  /** Reward credits written for the first time by this pass. */
  newRewardCredits: number;
  /** The origin stored by this pass. `null` when the provider could not answer. */
  registrationOrigin: StakingRegistrationOrigin | null;
  /** Set when this pass changed the stored origin. */
  originChange: StakingOriginChange | null;
  /** What the reward history read established. */
  rewardHistory: StakingRewardHistoryRead;
  /**
   * Reward credits whose write failed for a reason other than already being on file. Only
   * meaningful when the history was read; zero otherwise.
   */
  rewardWriteFailures: number;
  /** The deposit stored by this pass. `null` when unknown or when the provider could not answer. */
  depositLovelace: bigint | null;
  /** The state as read, absent when the provider could not answer. */
  state: CardanoStakeAccountState | null;
}

/** What the observation needs from a provider. */
export type StakingObservationProvider = Pick<
  CardanoStakingProvider,
  'stakeAccount' | 'rewardHistory' | 'registrationHistory'
>;

/**
 * Reads one credential's chain state and records it.
 *
 * Idempotent. Running it twice writes the same snapshot and inserts no reward twice: credits are
 * keyed by epoch and source, so a re-read of the same epoch collides with the row already there.
 *
 * @param account - The account to observe.
 * @param provider - Where to read.
 * @param now - Observation time, stamped on the snapshot.
 * @param options - `includeRewardHistory: false` skips the paged reward history and leaves the
 *   stored credits and their completeness as they were. Used after an operation settles, when what
 *   changed is the registration, pool or vote delegation and the history is refreshed by the sweep.
 * @returns What was established.
 */
export async function observeStakingAccount(
  account: ICardanoStakingAccount,
  provider: StakingObservationProvider,
  now: Date = new Date(),
  options: { includeRewardHistory?: boolean } = {}
): Promise<StakingObservation> {
  const accountId = account._id as Types.ObjectId;

  let state: CardanoStakeAccountState;
  try {
    state = await provider.stakeAccount(account.rewardAddress);
  } catch (error) {
    // The snapshot and its `asOf` are left exactly as they were. Every economic guard downstream
    // reads `asOf`, so leaving it alone is what keeps a failed read from looking like a fresh one.
    const reason = error instanceof CardanoProviderError ? error.failure : 'read_failed';
    Logger.warn(
      'observeStakingAccount',
      `Cardano stake account ${account.rewardAddress} could not be read: ${reason}`
    );
    await CardanoStakingAccount.updateOne(
      { _id: accountId },
      { $set: { lastError: `observe:${reason}` } }
    );
    return {
      outcome: 'unavailable',
      reason,
      newRewardCredits: 0,
      registrationOrigin: null,
      originChange: null,
      rewardHistory: 'not_read',
      rewardWriteFailures: 0,
      depositLovelace: null,
      state: null
    };
  }

  // Read at most once per observation, and only by a resolver that needs it.
  const history = registrationHistoryOnce(account, provider);
  const depositLovelace = await resolveDeposit(account, state, history);
  const origin = await resolveOrigin(account, state, history);
  const registrationOrigin = origin.origin;
  const previousOrigin = account.onChain?.registrationOrigin ?? 'unknown';
  // An unregistered credential that holds nothing and never earned anything has no history to read.
  // Skipping it is what keeps the check of an empty wallet at one request.
  const nothingEarned =
    !state.registered &&
    state.controlledLovelace === 0n &&
    (state.lifetimeRewardsLovelace ?? 0n) === 0n;
  const rewards =
    options.includeRewardHistory === false || nothingEarned
      ? null
      : await recordRewards(account, provider);

  await CardanoStakingAccount.updateOne(
    { _id: accountId },
    {
      $set: {
        ...(rewards === null ? {} : { 'onChain.historicalCompleteness': rewards.completeness }),
        'onChain.registered': state.registered,
        'onChain.poolId': state.poolId,
        'onChain.governanceDelegation': state.governanceDelegation,
        'onChain.depositLovelace': depositLovelace === null ? null : String(depositLovelace),
        'onChain.registrationOrigin': registrationOrigin,
        'onChain.withdrawableRewardsLovelace': String(state.withdrawableRewardsLovelace),
        'onChain.lifetimeRewardsLovelace':
          state.lifetimeRewardsLovelace === null ? '0' : String(state.lifetimeRewardsLovelace),
        // Written last in this object and only on a read that succeeded: this is the field that
        // tells every economic path the snapshot is real.
        'onChain.asOf': now,
        lastObservedAt: now,
        lastError: null
      }
    }
  );

  await recordGovernanceChange(account, state.governanceDelegation, now);

  return {
    outcome: 'observed',
    reason: null,
    newRewardCredits: rewards?.inserted ?? 0,
    registrationOrigin,
    originChange:
      previousOrigin === registrationOrigin
        ? null
        : { from: previousOrigin, to: registrationOrigin, evidence: origin.evidence },
    rewardHistory: rewards?.read ?? 'not_read',
    rewardWriteFailures: rewards?.failures ?? 0,
    depositLovelace,
    state
  };
}

/** The registration history of one credential, read on first use and shared afterwards. */
interface RegistrationHistoryOnce {
  /** The records, or `null` when the provider could not answer. Reads at most once. */
  read(): Promise<readonly CardanoRegistrationRecord[] | null>;
  /** Whether a read has already been made. */
  started(): boolean;
}

/**
 * Wraps the registration history read so the resolvers of one observation share one request.
 *
 * @param account - The account.
 * @param provider - Where to read.
 * @returns The shared reader.
 */
function registrationHistoryOnce(
  account: ICardanoStakingAccount,
  provider: StakingObservationProvider
): RegistrationHistoryOnce {
  let pending: Promise<readonly CardanoRegistrationRecord[] | null> | null = null;
  return {
    started: () => pending !== null,
    read: () => {
      pending ??= provider.registrationHistory(account.rewardAddress).catch((error: unknown) => {
        // An unreadable history establishes nothing: the deposit stays unknown, which blocks an exit,
        // and no origin is attributed from it.
        Logger.warn(
          'observeStakingAccount',
          `Cardano registration history for ${account.rewardAddress} could not be read: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        return null;
      });
      return pending;
    }
  };
}

/**
 * The deposit currently locked for a credential.
 *
 * Three sources, in the order of how much they are worth. A figure this backend recorded on its own
 * confirmed registration is best: it is what this service actually paid. Next is the provider's own
 * account figure, where the dialect reports one. Last is the registration history, which is the only
 * source that exists for a credential registered elsewhere on a provider that does not report a
 * deposit on the account itself.
 *
 * A previously recorded figure is never overwritten with `null`. Losing it would turn an account
 * that can exit into one that cannot, on the strength of a provider that simply stopped reporting.
 *
 * @param account - The account.
 * @param state - What the provider said about it.
 * @param history - The registration history, read only if it comes to that.
 * @returns The deposit in lovelace, or `null` when nothing established one.
 */
async function resolveDeposit(
  account: ICardanoStakingAccount,
  state: CardanoStakeAccountState,
  history: RegistrationHistoryOnce
): Promise<bigint | null> {
  // Not registered means nothing is locked, and that is a fact rather than an absence: the figure
  // is cleared so a later exit cannot read a deposit from a registration that has already ended.
  if (!state.registered) return null;

  if (state.depositLovelace !== null) return state.depositLovelace;

  const recorded = account.onChain?.depositLovelace;
  if (recorded !== null && recorded !== undefined && recorded !== '') return BigInt(recorded);

  const confirmed = await CardanoStakingOperation.findOne({
    accountId: account._id,
    kind: 'register_and_delegate',
    chainOutcome: 'confirmed',
    actualRegistrationDepositLovelace: { $ne: null }
  })
    .sort({ createdAt: -1 })
    .select('actualRegistrationDepositLovelace');
  if (confirmed?.actualRegistrationDepositLovelace) {
    return BigInt(confirmed.actualRegistrationDepositLovelace);
  }

  // A history that cannot be read leaves the deposit unknown, which blocks an exit. That is the
  // intended outcome: an exit built on a guessed refund does not balance and is refused by the
  // ledger after a fee has already been spent.
  const records = await history.read();
  return records === null ? null : depositInForce(records);
}

/**
 * Who registered the registration currently in force, as far as positive evidence goes.
 *
 * The chain does not record who asked for a registration, so the only evidence is this service's own
 * record of having built it: the registration in force on chain being a transaction one of this
 * service's registration operations built. A confirmed registration of ChatterPay's that is not the
 * one in force proves nothing about the current one: the credential may have been deregistered and
 * registered again by somebody else since. So `chatterpay` is re-checked against the registration in
 * force on every observation that can identify it, and becomes `unknown` when that registration is
 * not one ChatterPay built.
 *
 * A stored `chatterpay` is never carried over on its own. When the credential is not registered there
 * is no registration to attribute, and the origin becomes `unknown`: whatever registers it next has
 * to be shown to be ChatterPay's. When the registration in force cannot be identified — the history
 * is unreadable, or names no registration — it may be a different registration from the one the
 * stored value was established for, so the origin is `unknown` too. That only narrows automation:
 * `sweepMayInitiate` treats `unknown` as it treats any origin other than `chatterpay`.
 *
 * Nothing establishes `external`. The absence of an operation proves nothing about who registered a
 * credential: operation records can be lost while the credential stays registered, and the wallet
 * belonging to a ChatterPay user says nothing about who sent the transaction. Without positive
 * evidence the origin is `unknown`. A stored `external` was only ever produced by inferring it from
 * such an absence, so it is read the same way and becomes `unknown` unless evidence makes it
 * `chatterpay`. For automation both read alike: only `chatterpay` lets the sweep act outside the
 * enrolment allowlist.
 *
 * @param account - The account.
 * @param state - What the provider said about it.
 * @param history - The registration history, read only when there is something to match it against.
 * @returns The origin and the evidence it rests on.
 */
async function resolveOrigin(
  account: ICardanoStakingAccount,
  state: CardanoStakeAccountState,
  history: RegistrationHistoryOnce
): Promise<{ origin: StakingRegistrationOrigin; evidence: string }> {
  const storedChatterpay = account.onChain?.registrationOrigin === 'chatterpay';

  if (!state.registered) return { origin: 'unknown', evidence: 'no_registration_in_force' };

  const inForce = await registrationTransactionInForce(account, history, storedChatterpay);
  if (inForce === null) {
    return {
      origin: 'unknown',
      evidence: storedChatterpay ? 'registration_in_force_unidentified' : 'no_positive_evidence'
    };
  }

  const built = await CardanoStakingOperation.exists({
    kind: 'register_and_delegate',
    txId: inForce
  });
  if (built !== null) {
    return { origin: 'chatterpay', evidence: 'registration_transaction_built_by_chatterpay' };
  }
  return { origin: 'unknown', evidence: 'registration_in_force_not_built_by_chatterpay' };
}

/**
 * The hash of the registration in force, when the history is worth reading for it.
 *
 * The history is read for this purpose when the stored origin is `chatterpay`, to confirm it still
 * describes the registration in force, and when the account has registration operations carrying a
 * transaction id, since those are the transactions the hash could match on the account's own record.
 * When the deposit resolver already read it, the same answer is reused at no cost and also matched
 * against operations of other accounts, which is what finds a registration whose account record was
 * recreated.
 *
 * @param account - The account.
 * @param history - The shared history reader.
 * @param verifyStored - Whether a stored `chatterpay` has to be confirmed.
 * @returns The transaction hash, or `null` when the registration in force cannot be identified.
 */
async function registrationTransactionInForce(
  account: ICardanoStakingAccount,
  history: RegistrationHistoryOnce,
  verifyStored: boolean
): Promise<string | null> {
  if (!history.started() && !verifyStored) {
    const candidates = await CardanoStakingOperation.exists({
      accountId: account._id,
      kind: 'register_and_delegate',
      txId: { $ne: null }
    });
    if (candidates === null) return null;
  }

  const records = await history.read();
  if (records === null) return null;
  const ordered = [...records].sort((left, right) => (left.slot ?? 0) - (right.slot ?? 0));
  const last = ordered[ordered.length - 1];
  if (last === undefined || last.action !== 'registered' || last.txHash === '') return null;
  return last.txHash;
}

/**
 * Writes down every reward credit the chain has for this credential.
 *
 * Append-only and keyed, so a re-read inserts nothing. The insert is attempted per credit rather
 * than filtered against what is already stored: the unique index is the thing that decides, and
 * reading first would leave a window in which two syncs both decide a credit is new.
 *
 * A collision on the unique index is a credit already on file. Any other write failure is counted,
 * logged and makes the history `partial`: a credit the chain reported and this service failed to
 * store is missing from the record, and calling the record complete would hide that.
 *
 * @param account - The account.
 * @param provider - Where to read.
 * @returns What the read established, how many credits were new, how many failed to be written,
 *   and the completeness to store.
 */
async function recordRewards(
  account: ICardanoStakingAccount,
  provider: StakingObservationProvider
): Promise<{
  read: Exclude<StakingRewardHistoryRead, 'not_read'>;
  inserted: number;
  failures: number;
  completeness: 'complete' | 'partial';
}> {
  let history: Awaited<ReturnType<StakingObservationProvider['rewardHistory']>>;
  try {
    history = await provider.rewardHistory(account.rewardAddress);
  } catch (error) {
    Logger.warn(
      'observeStakingAccount',
      `Cardano reward history for ${account.rewardAddress} could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    // Unreadable history is `partial` rather than an error: the withdrawable balance comes from the
    // account snapshot and is unaffected, and what is lost is only the record of what was earned.
    return { read: 'unreadable', inserted: 0, failures: 0, completeness: 'partial' };
  }

  let inserted = 0;
  let failures = 0;
  for (const credit of history.credits) {
    try {
      await CardanoStakingReward.create({
        accountId: account._id,
        chainId: account.chainId,
        epoch: credit.epoch,
        amountLovelace: String(credit.amountLovelace),
        sourceKey: credit.sourceKey,
        sourceType: credit.sourceType
      });
      inserted += 1;
    } catch (error) {
      // Already on file: the ordinary outcome of every pass after the first, and the reason lifetime
      // earnings do not drift upward every time the sweep runs.
      if ((error as { code?: unknown }).code === 11000) continue;
      failures += 1;
      Logger.error(
        'observeStakingAccount',
        `Cardano reward credit ${credit.sourceKey} for ${account.rewardAddress} could not be written: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return {
    read: history.completeness,
    inserted,
    failures,
    completeness: failures > 0 ? 'partial' : history.completeness
  };
}

/**
 * Records a vote delegation that has changed since the last look.
 *
 * Compared by canonical identity rather than by text, because the same DRep is spelled differently
 * by different providers and a text comparison would log a change on every single sync.
 *
 * Deduplicated against the latest stored event rather than against the snapshot alone. The snapshot
 * is written first, so comparing only against it would be enough — until a process dies between the
 * two writes, and the next pass sees a snapshot that already moved and an audit trail that never
 * learnt why. Reading the last event closes that window.
 *
 * @param account - The account, carrying the previous delegation.
 * @param current - What the chain says now.
 * @param now - Observation time.
 */
async function recordGovernanceChange(
  account: ICardanoStakingAccount,
  current: CardanoGovernanceDelegation,
  now: Date
): Promise<void> {
  const previous = account.onChain?.governanceDelegation ?? null;
  if (sameDelegation(previous, current)) return;

  const latest = await CardanoStakingGovernanceEvent.findOne({ accountId: account._id })
    .sort({ requestedAt: -1 })
    .select('kind drepIdCip129');
  if (
    latest !== null &&
    sameDelegation({ kind: latest.kind, idCip129: latest.drepIdCip129 ?? undefined }, current)
  ) {
    return;
  }

  await CardanoStakingGovernanceEvent.create({
    accountId: account._id,
    chainId: account.chainId,
    kind: current.kind,
    drepIdCip129: current.idCip129 ?? null,
    credential: current.credential ?? null,
    previousKind: previous?.kind ?? null,
    previousDrepIdCip129: previous?.idCip129 ?? null,
    // Observed rather than requested: this change was found on chain, and whoever made it did not
    // do so through this service. The audit trail says so rather than attributing it to a user.
    actor: 'chain',
    // No operation produced it, and borrowing an id to satisfy a column would make the trail claim
    // otherwise.
    operationId: null,
    requestedAt: now,
    confirmedAt: now
  });
}

/**
 * Whether two delegations say the same thing.
 *
 * @param left - One delegation, or nothing at all.
 * @param right - The other.
 * @returns `true` when they name the same kind and, for a DRep, the same credential.
 */
function sameDelegation(
  left: { kind?: string; idCip129?: string | null } | null,
  right: CardanoGovernanceDelegation
): boolean {
  if (left === null || left.kind !== right.kind) return false;
  if (right.kind !== 'drep') return true;
  return sameDRep(left.idCip129 ?? null, right.idCip129 ?? null);
}
