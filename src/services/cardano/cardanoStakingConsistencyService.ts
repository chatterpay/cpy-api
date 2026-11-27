/**
 * Checking the local staking records against the users' wallets and the confirmed chain state,
 * repairing what the evidence allows, and recording in `system_issues` what it does not.
 *
 * Called by the staking sync from the passes it already runs. Nothing here reads the chain: what the
 * chain says arrives as an observation the sync already made, and every other check reads local
 * records only, so it costs no provider quota.
 *
 * Three rules hold throughout:
 *
 * - **A repair writes only what evidence establishes.** A registration cycle may be opened as a new
 *   technical identifier for a credential observed registered, and it is recorded as new, never as a
 *   recovered historical one. Consent, preference, opt-out, financing mode, deposits and operations
 *   are never reconstructed.
 * - **An issue is resolved only by a check that ran and passed.** A provider that did not answer, or
 *   an account this run did not reach, leaves its issues as they are.
 * - **A failed issue write is counted, never reported as done.** It does not undo a repair that
 *   already landed and does not lift a block: the automatic-action block of an identity mismatch
 *   comes from the check itself, not from the issue being stored.
 */

import type { Types } from 'mongoose';

import { Logger } from '../../helpers/loggerHelper';
import type { ICardanoStakingAccount } from '../../models/cardanoStakingAccountModel';
import CardanoStakingOperation from '../../models/cardanoStakingOperationModel';
import type { SystemIssueContext, SystemIssueSeverity } from '../../models/systemIssueModel';
import type { IUser } from '../../models/userModel';
import {
  findSystemIssues,
  recordSystemRepair,
  reportSystemIssue,
  resolveSystemIssue,
  type SystemIssueReport,
  systemIssueFingerprint
} from '../systemIssueService';
import {
  type StakingAccountIdentity,
  type StakingAccountOutcome,
  verifyStakingAccountIdentity
} from './cardanoStakingAccountService';
import type { StakingObservation } from './cardanoStakingObservationService';
import { openStakingLifecycle } from './cardanoStakingOperationService';

/** The `module` of every staking issue. */
export const STAKING_ISSUE_MODULE = 'cardano_staking';

/** The entity types staking issues name. */
export const STAKING_ISSUE_ENTITY = {
  account: 'cardano_staking_account',
  operation: 'cardano_staking_operation',
  user: 'user'
} as const;

export type StakingIssueEntity = (typeof STAKING_ISSUE_ENTITY)[keyof typeof STAKING_ISSUE_ENTITY];

/** The problems the staking checks detect. */
export type StakingIssueCode =
  /** The account does not describe the Cardano wallet of the user it names. Blocks automation. */
  | 'account_identity_mismatch'
  /** A user's Cardano wallet could not be given a staking account. */
  | 'wallet_without_account'
  /** A registered credential had no registration cycle; a new one was opened. Recorded as a repair. */
  | 'lifecycle_missing'
  /** Operations and the account disagree about the registration cycle. */
  | 'lifecycle_conflict'
  /** The stored origin was changed on the evidence of an observation. Recorded as a repair. */
  | 'registration_origin_reclassified'
  /** The credential is registered and no source establishes the deposit, which blocks an exit. */
  | 'deposit_unknown'
  /** Reward credits the chain reported could not be stored. */
  | 'reward_history_write_failed'
  /** A live operation is under manual review and holds the account until somebody settles it. */
  | 'operation_under_review'
  /** A live operation could not be reconciled. */
  | 'operation_reconcile_failed'
  /** The account records an opt-out and an enabled preference at the same time. */
  | 'preference_conflict';

/**
 * Whether a run's consistency review can be relied on.
 *
 * - `not_run`: the run did not execute.
 * - `verified`: every check the run reached completed and every finding was recorded.
 * - `incomplete`: a check could not run, an issue could not be read or written, or the run failed.
 *
 * Independent of the run's own status, which describes the economic passes. A tick whose run
 * completed is not run again on redelivery, so an `incomplete` review is answered as such to the
 * redelivery and is repeated by the next scheduled tick.
 */
export type StakingConsistencyStatus = 'not_run' | 'verified' | 'incomplete';

/** What the checks did in one run. Every counter is a fact that happened, not an attempt. */
export interface StakingConsistencyTally {
  status: StakingConsistencyStatus;
  /** Problems found, repaired or not. */
  inconsistenciesDetected: number;
  /** Repairs that landed. */
  repairsApplied: number;
  /** Issues opened or updated. */
  issuesReported: number;
  /** Issues resolved because a check that ran no longer found the problem. */
  issuesResolved: number;
  /** Issue writes or repairs that failed. */
  consistencyFailures: number;
}

/** Where the checks of one batch run. */
export interface StakingConsistencyScope {
  runId: string | null;
  now: Date;
  /** Shared by every batch of the run. */
  tally: StakingConsistencyTally;
  /**
   * Fingerprints already recorded by this run, shared by every batch. The local pass and the refresh
   * can check the same account in one run; the second detection of a problem is neither counted nor
   * written again.
   */
  recorded: Set<string>;
  /**
   * Fingerprints of the issues open for the entities of the batch, so a passing check writes only
   * when there is something to resolve. `null` when they could not be read, and then nothing is
   * resolved: a resolution that cannot be confirmed against the stored issue is not attempted.
   */
  open: ReadonlySet<string> | null;
}

/** Most open issues prefetched for one batch. A larger answer is treated as unread. */
const OPEN_ISSUE_PREFETCH_LIMIT = 500;

/**
 * Counters at zero.
 *
 * @returns The tally.
 */
export function emptyConsistencyTally(): StakingConsistencyTally {
  return {
    status: 'not_run',
    inconsistenciesDetected: 0,
    repairsApplied: 0,
    issuesReported: 0,
    issuesResolved: 0,
    consistencyFailures: 0
  };
}

/**
 * The fingerprints of the staking issues open for some entities.
 *
 * @param entityType - What the ids name.
 * @param entityIds - The entities.
 * @param tally - Counts a read that failed.
 * @returns The fingerprints, or `null` when they could not be read in full.
 */
export async function openStakingIssues(
  entityType: StakingIssueEntity,
  entityIds: readonly string[],
  tally: StakingConsistencyTally
): Promise<Set<string> | null> {
  if (entityIds.length === 0) return new Set();
  try {
    const open = await findSystemIssues({
      module: STAKING_ISSUE_MODULE,
      entityType,
      entityId: entityIds,
      status: 'open',
      limit: OPEN_ISSUE_PREFETCH_LIMIT
    });
    if (open.length >= OPEN_ISSUE_PREFETCH_LIMIT) {
      Logger.warn(
        'stakingConsistency',
        `More than ${OPEN_ISSUE_PREFETCH_LIMIT} open staking issues in one batch; none are resolved this batch`
      );
      return null;
    }
    return new Set(open.map((issue) => issue.fingerprint));
  } catch (error) {
    tally.consistencyFailures += 1;
    Logger.error(
      'stakingConsistency',
      `Open staking issues could not be read: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
}

/**
 * Checks that an account describes the Cardano wallet of the user it names.
 *
 * A mismatch is recorded and returned; the caller must not decide or start anything automatic for
 * the account while it stands.
 *
 * @param account - The account.
 * @param user - The user it names, or `null`.
 * @param claimants - Users listing each wallet address, read for the batch.
 * @param scope - The batch.
 * @returns The verdict.
 */
export async function checkStakingAccountIdentity(
  account: ICardanoStakingAccount,
  user: IUser | null,
  claimants: ReadonlyMap<string, readonly string[]>,
  scope: StakingConsistencyScope
): Promise<StakingAccountIdentity> {
  const identity = verifyStakingAccountIdentity(account, user, claimants);
  if (identity.ok) {
    await clear(scope, 'account_identity_mismatch', STAKING_ISSUE_ENTITY.account, account, {
      detail: 'The account matches the user wallet.'
    });
    // The wallet has its account, however it came to exist; discovery no longer looks at this user.
    await clear(
      scope,
      'wallet_without_account',
      STAKING_ISSUE_ENTITY.user,
      { id: String(account.userId) },
      { detail: 'The wallet has a staking account.', evidence: { accountId: String(account._id) } }
    );
    return identity;
  }

  await raise(
    scope,
    accountReport(account, 'account_identity_mismatch', 'high', {
      description:
        'The staking account does not match the Cardano wallet of the user it names. Automatic actions on it are blocked.',
      context: { problem: identity.problem, detail: identity.detail }
    })
  );
  return identity;
}

/**
 * Checks the account's own records: its registration cycle, an operation stuck in review, and its
 * preference against its opt-out. Local only.
 *
 * Opens a registration cycle for a credential observed registered that has none, through
 * {@link openStakingLifecycle}, so the first operation does not find it missing. Does not open one
 * for a credential that is not registered or has never been read: those need no cycle until an
 * operation creates one.
 *
 * @param account - The account, as stored now.
 * @param scope - The batch.
 */
export async function checkStakingAccountRecords(
  account: ICardanoStakingAccount,
  scope: StakingConsistencyScope
): Promise<void> {
  const operation = await accountOperation(account);
  await checkLifecycle(account, operation, scope);
  await checkOperationUnderReview(account, operation, scope);
  await checkPreference(account, scope);
}

/** The operation fields the record checks read. */
interface AccountOperation {
  _id: Types.ObjectId;
  lifecycleId: string;
  liveness: string;
  status: string;
  kind: string;
  errorCode?: string | null;
}

/**
 * The one operation the record checks need, read in one query.
 *
 * An account holds at most one live operation (`one_live_op_per_account`). With a registration cycle,
 * that live operation is the one to compare. Without one, any operation of the account contradicts
 * the missing cycle, and the live one is preferred so the review check still sees it.
 *
 * @param account - The account.
 * @returns The operation, or `null`.
 */
async function accountOperation(account: ICardanoStakingAccount): Promise<AccountOperation | null> {
  const fields = '_id lifecycleId liveness status kind errorCode';
  if (account.currentLifecycleId) {
    return CardanoStakingOperation.findOne({ accountId: account._id, liveness: 'live' })
      .select(fields)
      .lean<AccountOperation | null>();
  }
  return CardanoStakingOperation.findOne({ accountId: account._id })
    .sort({ liveness: 1 })
    .select(fields)
    .lean<AccountOperation | null>();
}

/**
 * Checks what an observation established: an origin it changed, a deposit it could not establish,
 * and reward credits it could not store. Only for an observation the chain answered.
 *
 * @param account - The account.
 * @param observation - The observation.
 * @param scope - The batch.
 */
export async function checkStakingObservation(
  account: ICardanoStakingAccount,
  observation: StakingObservation,
  scope: StakingConsistencyScope
): Promise<void> {
  if (observation.outcome !== 'observed' || observation.state === null) return;

  if (observation.originChange !== null) {
    const change = observation.originChange;
    scope.tally.inconsistenciesDetected += 1;
    await repaired(
      scope,
      accountReport(account, 'registration_origin_reclassified', 'low', {
        description: `The registration origin was changed from ${change.from} to ${change.to}.`,
        context: { from: change.from, to: change.to }
      }),
      {
        detail: `Origin set to ${change.to} by an on-chain observation.`,
        evidence: {
          from: change.from,
          to: change.to,
          evidence: change.evidence,
          observedAt: scope.now.toISOString()
        }
      }
    );
  }

  if (observation.state.registered && observation.depositLovelace === null) {
    await raise(
      scope,
      accountReport(account, 'deposit_unknown', 'medium', {
        description:
          'The credential is registered and no source establishes its deposit. An exit stays blocked until it is known.',
        context: { registered: true }
      })
    );
  } else {
    await clear(scope, 'deposit_unknown', STAKING_ISSUE_ENTITY.account, account, {
      detail: observation.state.registered
        ? 'The deposit was established by an observation.'
        : 'The credential is no longer registered.',
      evidence: {
        registered: observation.state.registered,
        depositLovelace:
          observation.depositLovelace === null ? null : String(observation.depositLovelace)
      }
    });
  }

  // An unread or unreadable history establishes nothing about the stored credits.
  const history = observation.rewardHistory;
  if (history === 'not_read' || history === 'unreadable') return;
  if (observation.rewardWriteFailures > 0) {
    await raise(
      scope,
      accountReport(account, 'reward_history_write_failed', 'medium', {
        description: 'Reward credits reported by the chain could not be stored.',
        context: { failures: observation.rewardWriteFailures, history }
      })
    );
    return;
  }
  // Only a complete history covers the credits an earlier write failed on; a partial one may not
  // include them.
  if (history === 'complete') {
    await clear(scope, 'reward_history_write_failed', STAKING_ISSUE_ENTITY.account, account, {
      detail: 'Every reward credit of a complete history read is stored.',
      evidence: { history }
    });
  }
}

/**
 * Records what discovery could not do for a user's wallet, or resolves it once an account exists.
 *
 * @param user - The wallet's owner.
 * @param chainId - The network.
 * @param outcome - What `ensureStakingAccount` answered.
 * @param scope - The run.
 */
export async function checkDiscoveryOutcome(
  user: IUser,
  chainId: number,
  outcome: StakingAccountOutcome,
  scope: StakingConsistencyScope
): Promise<void> {
  const userId = String(user._id);
  if (outcome.ok) {
    await clear(
      scope,
      'wallet_without_account',
      STAKING_ISSUE_ENTITY.user,
      { id: userId },
      { detail: 'The wallet has a staking account.' }
    );
    return;
  }

  await raise(scope, {
    module: STAKING_ISSUE_MODULE,
    code: 'wallet_without_account',
    severity: outcome.refusal === 'credential_taken' ? 'high' : 'medium',
    entityType: STAKING_ISSUE_ENTITY.user,
    entityId: userId,
    chainId,
    userId: user._id as Types.ObjectId,
    description: 'The user has a Cardano wallet that could not be given a staking account.',
    context: { refusal: outcome.refusal, detail: outcome.detail }
  });
}

/**
 * Records a live operation the reconciliation could not settle, or resolves it once it can.
 *
 * @param operation - The operation.
 * @param failure - What the reconciliation threw, or `null` when it went through.
 * @param scope - The run.
 */
export async function checkReconciliation(
  operation: { _id: unknown; accountId: Types.ObjectId; chainId: number },
  failure: string | null,
  scope: StakingConsistencyScope
): Promise<void> {
  const operationId = String(operation._id);
  if (failure === null) {
    await clear(
      scope,
      'operation_reconcile_failed',
      STAKING_ISSUE_ENTITY.operation,
      { id: operationId },
      { detail: 'The operation was reconciled.' }
    );
    return;
  }

  await raise(scope, {
    module: STAKING_ISSUE_MODULE,
    code: 'operation_reconcile_failed',
    severity: 'medium',
    entityType: STAKING_ISSUE_ENTITY.operation,
    entityId: operationId,
    chainId: operation.chainId,
    userId: null,
    description: 'A live staking operation could not be reconciled. It stays live and is retried.',
    context: { accountId: String(operation.accountId), error: failure }
  });
}

/**
 * The registration cycle against the account's operations.
 *
 * @param account - The account.
 * @param operation - From {@link accountOperation}.
 * @param scope - The batch.
 */
async function checkLifecycle(
  account: ICardanoStakingAccount,
  operation: AccountOperation | null,
  scope: StakingConsistencyScope
): Promise<void> {
  const accountId = account._id as Types.ObjectId;
  const current = account.currentLifecycleId ?? null;

  // Operations name the cycle they belong to. Operations whose cycle the account does not carry are
  // the one piece of evidence of a historical cycle; choosing between it and a new one is not a
  // decision this check takes.
  const conflict =
    operation !== null && (current === null || operation.lifecycleId !== current)
      ? operation
      : null;

  if (conflict !== null) {
    await raise(
      scope,
      accountReport(account, 'lifecycle_conflict', 'high', {
        description:
          current === null
            ? 'The account has no registration cycle and operations of the account name one.'
            : 'A live operation belongs to a registration cycle other than the account’s.',
        context: {
          accountLifecycleId: current,
          operationId: String(conflict._id),
          operationLifecycleId: conflict.lifecycleId
        }
      })
    );
    return;
  }
  await clear(scope, 'lifecycle_conflict', STAKING_ISSUE_ENTITY.account, account, {
    detail: 'The account and its operations agree on the registration cycle.'
  });

  if (current !== null || !account.onChain?.registered || account.onChain.asOf === null) return;

  scope.tally.inconsistenciesDetected += 1;
  let opened: string;
  try {
    opened = await openStakingLifecycle(account);
  } catch (error) {
    scope.tally.consistencyFailures += 1;
    Logger.error(
      'stakingConsistency',
      `Registration cycle for account ${String(accountId)} could not be opened: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return;
  }
  await repaired(
    scope,
    accountReport(account, 'lifecycle_missing', 'low', {
      description: 'A registered credential had no registration cycle.',
      context: { registered: true }
    }),
    {
      detail:
        'Opened a new registration cycle for a credential observed registered. It is a new identifier, not a recovered one.',
      evidence: {
        lifecycleId: opened,
        newIdentifier: true,
        registered: true,
        observedAt: account.onChain.asOf.toISOString()
      }
    }
  );
}

/**
 * A live operation under manual review, which nothing settles automatically.
 *
 * @param account - The account.
 * @param operation - From {@link accountOperation}.
 * @param scope - The batch.
 */
async function checkOperationUnderReview(
  account: ICardanoStakingAccount,
  operation: AccountOperation | null,
  scope: StakingConsistencyScope
): Promise<void> {
  const review =
    operation !== null && operation.liveness === 'live' && operation.status === 'manual_review'
      ? operation
      : null;

  if (review === null) {
    await clear(scope, 'operation_under_review', STAKING_ISSUE_ENTITY.account, account, {
      detail: 'No live operation of the account is under review.'
    });
    return;
  }
  await raise(
    scope,
    accountReport(account, 'operation_under_review', 'high', {
      description:
        'A live operation is under manual review. It holds the account until it is settled.',
      context: {
        operationId: String(review._id),
        kind: review.kind,
        errorCode: review.errorCode ?? null
      }
    })
  );
}

/**
 * An opt-out recorded next to an enabled preference.
 *
 * Nothing is rewritten: the opt-out already outranks the preference in every decision, which is the
 * safe reading, and which of the two the user meant is not something the records establish.
 *
 * @param account - The account.
 * @param scope - The batch.
 */
async function checkPreference(
  account: ICardanoStakingAccount,
  scope: StakingConsistencyScope
): Promise<void> {
  const optOut = account.optOut ?? null;
  if (optOut === null || account.preference?.enabled !== true) {
    await clear(scope, 'preference_conflict', STAKING_ISSUE_ENTITY.account, account, {
      detail: 'The preference and the opt-out agree.'
    });
    return;
  }
  await raise(
    scope,
    accountReport(account, 'preference_conflict', 'medium', {
      description:
        'The account records an opt-out and an enabled preference. The opt-out is applied.',
      context: { optOutReason: optOut.reason, preferenceVersion: account.preference.version }
    })
  );
}

/**
 * A report about an account.
 *
 * @param account - The account.
 * @param code - The problem.
 * @param severity - How serious.
 * @param text - Description and context.
 * @returns The report.
 */
function accountReport(
  account: ICardanoStakingAccount,
  code: StakingIssueCode,
  severity: SystemIssueSeverity,
  text: { description: string; context: SystemIssueContext }
): SystemIssueReport {
  return {
    module: STAKING_ISSUE_MODULE,
    code,
    severity,
    entityType: STAKING_ISSUE_ENTITY.account,
    entityId: String(account._id),
    chainId: account.chainId,
    userId: account.userId as Types.ObjectId,
    description: text.description,
    context: text.context
  };
}

/**
 * Opens or updates an issue, counting the detection and the write.
 *
 * @param scope - The batch.
 * @param report - The problem.
 */
async function raise(scope: StakingConsistencyScope, report: SystemIssueReport): Promise<void> {
  const fingerprint = systemIssueFingerprint(
    report.module,
    report.code,
    report.entityType,
    report.entityId
  );
  if (scope.recorded.has(fingerprint)) return;
  scope.recorded.add(fingerprint);
  scope.tally.inconsistenciesDetected += 1;
  try {
    await reportSystemIssue(report, { runId: scope.runId, now: scope.now });
    scope.tally.issuesReported += 1;
  } catch (error) {
    scope.tally.consistencyFailures += 1;
    Logger.error(
      'stakingConsistency',
      `Staking issue ${report.code} for ${report.entityType} ${report.entityId} could not be recorded: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * Resolves an open issue for a problem a check that ran no longer found.
 *
 * @param scope - The batch.
 * @param code - The problem.
 * @param entityType - What the id names.
 * @param entity - The entity.
 * @param resolution - Why it is closed.
 */
async function clear(
  scope: StakingConsistencyScope,
  code: StakingIssueCode,
  entityType: StakingIssueEntity,
  entity: { _id?: unknown; id?: string },
  resolution: { detail: string; evidence?: SystemIssueContext }
): Promise<void> {
  const entityId = entity.id ?? String(entity._id);
  const fingerprint = systemIssueFingerprint(STAKING_ISSUE_MODULE, code, entityType, entityId);
  if (scope.open === null || !scope.open.has(fingerprint)) return;
  try {
    const resolved = await resolveSystemIssue(
      fingerprint,
      { kind: 'condition_cleared', detail: resolution.detail, evidence: resolution.evidence },
      { runId: scope.runId, now: scope.now }
    );
    if (resolved) scope.tally.issuesResolved += 1;
  } catch (error) {
    scope.tally.consistencyFailures += 1;
    Logger.error(
      'stakingConsistency',
      `Staking issue ${fingerprint} could not be resolved: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * Records a repair that already landed.
 *
 * @param scope - The batch.
 * @param report - The problem repaired.
 * @param resolution - How, and on what evidence.
 */
async function repaired(
  scope: StakingConsistencyScope,
  report: SystemIssueReport,
  resolution: { detail: string; evidence: SystemIssueContext }
): Promise<void> {
  scope.tally.repairsApplied += 1;
  try {
    await recordSystemRepair(report, resolution, { runId: scope.runId, now: scope.now });
  } catch (error) {
    // The repair stands; only its record is missing, and the log carries what it would have said.
    scope.tally.consistencyFailures += 1;
    Logger.error(
      'stakingConsistency',
      `Staking repair ${report.code} for ${report.entityType} ${report.entityId} could not be recorded (${resolution.detail}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}
