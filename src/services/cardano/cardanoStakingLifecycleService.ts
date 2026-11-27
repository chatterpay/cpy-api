/**
 * Taking one staking operation from "queued" to a transaction on chain, crash by crash.
 *
 * Every step here can be interrupted — the container is replaced mid-flight, the provider times
 * out, Mongo blinks — and the question each step answers is not "did it work" but "what does the
 * next attempt see, and what must it not do". Cardano has no nonce and no replace-by-fee, so a
 * second transaction built for the same intent is a genuinely different transaction that can also
 * land. Everything below exists to make sure a retry either finishes the transaction that already
 * exists or does nothing at all.
 *
 * The order is fixed, and each step is idempotent on its own:
 *
 * 1. **Reserve the fee budget.** Keyed by operation id, so a repeat charges nothing. Before the
 *    build, because over-reserving is recoverable and over-spending is not. A window with no room
 *    cancels the operation.
 * 2. **Build.** Pure. Produces the body, its id, and the exact inputs it spends.
 * 3. **Claim the inputs.** All or nothing. A collision means another operation got there first and
 *    this one is cancelled; the next attempt is a new operation built around other inputs.
 * 4. **Sign, pin the claims, then store the signed bytes — in that order, before submitting.**
 *    Storing the bytes is what makes recovery possible at all: a process that dies afterwards comes
 *    back holding the exact transaction it was about to send, and can ask the chain about it
 *    instead of guessing. Pinning first is what stops the claim store from expiring those inputs
 *    while nothing is running to notice.
 * 5. **Submit.** Three outcomes, not two — accepted, refused, and *unknown*. An unknown submit is
 *    the dangerous one and is treated as live: the transaction may be propagating. A refusal is
 *    treated as unknown too, except one: the ledger refusing a first submit of a vote delegation
 *    because its DRep is not registered ({@link definitiveDRepRejection}).
 * 6. **Reconcile.** Only a lookup settles an unknown, and only a settled absence releases anything.
 *    A confirmation settles the fee reservation against the fee actually paid; an absence releases
 *    it.
 *
 * **An operation that never produced signed bytes never waits.** Nothing was sent, so its absence is
 * proved by this backend's own history, and it is cancelled on the spot with its inputs and its fee
 * reservation given back. Leaving it pending would hold the account's credential with nothing
 * coming to move it, since only operations with a transaction are reconciled. Operations stranded
 * unsigned by a process that died are cancelled the same way by
 * {@link recoverStrandedStakingOperations}.
 *
 * **Nothing here depends on staying running.** The sync that drives reconciliation runs once a day
 * on an instance that scales to zero in between, so any guarantee that had to be refreshed on a
 * timer would be no stronger than that gap. The claims are pinned rather than renewed, the budget
 * reservation is a stored document rather than a lease, and an operation that is uncertain stays
 * uncertain for as long as it takes.
 *
 * **A retry never builds a different economic transaction.** If the operation already carries signed
 * bytes, the retry resubmits *those*; it does not re-select inputs, re-quote or rebuild. Rebuilding
 * is what turns one intended registration into two paid deposits.
 */

import type { Types } from 'mongoose';

import { Logger } from '../../helpers/loggerHelper';
import CardanoStakingOperation, {
  type CardanoStakingOperationStatus,
  type ICardanoStakingOperation
} from '../../models/cardanoStakingOperationModel';
import { parseDRepId } from './cardanoDRepIdService';
import type { CardanoProvider } from './cardanoProviderService';
import { CardanoProviderError } from './cardanoProviderService';
import {
  releaseOperationStakingFee,
  reserveStakingFee,
  type StakingFeeReservationRequest,
  settleOperationStakingFee
} from './cardanoStakingBudgetService';
import {
  type BuiltCardanoStakingTransaction,
  buildCardanoStakingTransaction,
  type CardanoStakingPlan
} from './cardanoStakingBuilderService';
import {
  claimKeysOf,
  outpointsOf,
  pinStakingInputs,
  releaseStakingInputs,
  reserveStakingInputs
} from './cardanoStakingReservationService';
import { encodeSignedTransaction } from './cardanoTxService';
import { outpointOf } from './cardanoUtxoClaimService';

/** How far {@link executeStakingOperation} got. */
export type StakingExecutionOutcome =
  /** Submitted and accepted by the provider. */
  | 'submitted'
  /** Submitted, and the provider's answer did not establish anything. The operation stays live. */
  | 'unknown_submit'
  /**
   * Submitted for the first time and refused by the ledger for a reason that proves the transaction
   * was not accepted. The operation is settled with `absenceProof: 'chain_rejected'`. See
   * {@link definitiveDRepRejection}.
   */
  | 'rejected_by_chain'
  /** Another operation holds one of the inputs. This one is cancelled; a new one has to be built. */
  | 'input_collision'
  /** The window has no room. Nothing was built or claimed, and the operation is cancelled. */
  | 'budget_exhausted'
  /** Refused before anything was built: the plan cannot produce a transaction. */
  | 'refused';

export interface StakingExecutionResult {
  outcome: StakingExecutionOutcome;
  operationId: Types.ObjectId;
  transactionId: string | null;
  /** Why it was refused, when it was. */
  reason: string | null;
}

/** Signs the body hash with each key the transaction needs. */
export interface StakingSigner {
  /**
   * @param transactionId - The body hash.
   * @returns One entry per distinct key, public key and signature as hex.
   */
  witnessesFor(transactionId: string): { publicKey: string; signature: string }[];
}

export interface StakingExecutionRequest {
  operation: ICardanoStakingOperation;
  plan: CardanoStakingPlan;
  budget: Omit<StakingFeeReservationRequest, 'amountLovelace' | 'operationId' | 'accountId'>;
  signer: StakingSigner;
  provider: Pick<CardanoProvider, 'submit'>;
  /**
   * Lovelace to hold for the fee before the transaction is built.
   *
   * An estimate on purpose: the exact fee is only known once the body exists, and the window has to
   * be charged before anything is built so that a crash in between over-reserves rather than
   * spending budget nothing recorded. The difference goes back when the operation settles.
   */
  estimatedFeeLovelace: number;
}

/**
 * Moves an operation forward by exactly one step, and records what it did.
 *
 * Safe to call again for the same operation at any point: it reads where the operation actually is
 * and resumes from there rather than starting over.
 *
 * @param request - The operation, its plan, and the collaborators it needs.
 * @returns What happened.
 */
export async function executeStakingOperation(
  request: StakingExecutionRequest
): Promise<StakingExecutionResult> {
  const { operation, plan, signer, provider } = request;
  const operationId = operation._id as Types.ObjectId;

  // Already carries signed bytes: the only correct move is to finish *that* transaction.
  if (operation.signedCborProtected !== null && operation.txId !== null) {
    return resubmit(operation, provider);
  }

  const reservation = await reserveStakingFee({
    ...request.budget,
    accountId: operation.accountId,
    operationId,
    amountLovelace: request.estimatedFeeLovelace
  });
  if (reservation.outcome === 'insufficient_budget' || reservation.outcome === 'invalid_cap') {
    // Nothing was reserved, built or claimed. Cancelling is what keeps the account from being held
    // by an operation nothing will ever resume; the next attempt is a new operation.
    await abandonUnsignedOperation(operation, `budget:${reservation.outcome}`);
    return {
      outcome: 'budget_exhausted',
      operationId,
      transactionId: null,
      reason: reservation.outcome
    };
  }

  let built: BuiltCardanoStakingTransaction;
  try {
    built = buildCardanoStakingTransaction(plan);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await mark(operationId, 'manual_review', reason);
    return { outcome: 'refused', operationId, transactionId: null, reason };
  }

  const claim = await reserveStakingInputs(built, operationId);
  if (claim.outcome === 'collision') {
    // Nothing was signed and nothing was submitted, which is itself the proof of absence, so the
    // operation is cancelled and its fee reservation given back. Retrying it would need a rebuild
    // around other inputs, and nothing picks up an operation left waiting for one.
    await abandonUnsignedOperation(operation, 'input_collision');
    return { outcome: 'input_collision', operationId, transactionId: null, reason: null };
  }

  const witnesses = signer.witnessesFor(built.transactionId);
  const signedCbor = encodeSignedTransaction(built.bodyBytes, witnesses);

  // Pinned **before** the bytes are stored, not after, and the order is the whole point. A claim
  // that is pinned while no signature is recorded is recoverable — `releaseUnsignedStakingInputs`
  // establishes that nothing was sent and gives it back. A signature that is recorded while the
  // claim can still expire is not: the store would release inputs a live transaction spends, on a
  // timer, with nothing watching. So the reversible ordering is the one taken.
  await pinStakingInputs(operationId);

  // Written **before** the submit, and this is the load-bearing line of the whole module. Without
  // it a process that dies here cannot tell whether the transaction exists, and rebuilding a
  // different one risks a second deposit.
  //
  // Conditioned on the operation still being unsigned. The stranded-operation recovery cancels an
  // unsigned operation under the same condition, so exactly one of the two writes lands: either
  // the signature is recorded and the recovery leaves the operation alone, or the operation was
  // cancelled and nothing is submitted.
  const recorded = await CardanoStakingOperation.updateOne(
    { _id: operationId, ...UNSIGNED_FILTER },
    {
      $set: {
        status: 'signed' satisfies CardanoStakingOperationStatus,
        chainOutcome: 'none',
        signedCborProtected: signedCbor,
        txId: built.transactionId,
        ttlSlot: plan.ttlSlot,
        selectedOutpoints: outpointsOf(built),
        networkFeeLovelace: String(built.networkFeeLovelace),
        commercialFeeLovelace: String(built.commercialFeeLovelace),
        actualRegistrationDepositLovelace:
          built.depositLovelace > 0n ? String(built.depositLovelace) : null,
        availableRewardWithdrawalLovelace:
          built.withdrawalLovelace > 0n ? String(built.withdrawalLovelace) : null
      },
      $inc: { attempts: 1 }
    }
  );
  if (recorded.matchedCount === 0) {
    // The recovery cancelled the operation while it was being built. The claims just taken are
    // held under its id and pinned; `releaseStakingInputs` gives them back only if the
    // cancellation's absence proof is on record, which is the case this branch exists for.
    await releaseStakingInputs(operationId, []);
    Logger.warn(
      'executeStakingOperation',
      `Cardano staking operation ${operationId.toHexString()} was cancelled before its signature was recorded; nothing was submitted`
    );
    return { outcome: 'refused', operationId, transactionId: null, reason: 'cancelled' };
  }

  return submit(operationId, built.transactionId, signedCbor, provider, {
    chainId: operation.chainId,
    drepIdCip129: operation.kind === 'delegate_vote' ? operation.governanceDrepIdCip129 : null
  });
}

/**
 * What a first submit knows that a resubmission does not.
 *
 * Present only on the call that follows the conditional write recording the signature. That write
 * matches an unsigned operation only, so the bytes did not exist before it, and no code path sends
 * an operation's stored bytes except this call: nothing can have submitted them before, and nothing
 * else submits them while this call waits for the answer.
 */
interface FirstSubmit {
  chainId: number;
  /** The DRep a vote delegation names, canonical. `null` for any other operation or target. */
  drepIdCip129: string | null;
}

/** The `errorCode` of an operation the ledger refused because its DRep is not registered. */
export const DREP_NOT_REGISTERED = 'drep_not_registered';

/**
 * Sends a transaction that is already signed and recorded.
 *
 * @param operationId - The operation it belongs to.
 * @param transactionId - Its id.
 * @param signedCbor - The bytes to send, verbatim.
 * @param provider - Where to send them.
 * @param first - Set on the first submit only; `null` on a resubmission.
 * @returns What happened.
 */
async function submit(
  operationId: Types.ObjectId,
  transactionId: string,
  signedCbor: string,
  provider: Pick<CardanoProvider, 'submit'>,
  first: FirstSubmit | null
): Promise<StakingExecutionResult> {
  try {
    await provider.submit(signedCbor);
    await CardanoStakingOperation.updateOne(
      { _id: operationId },
      { $set: { status: 'submitted', chainOutcome: 'pending' } }
    );
    return { outcome: 'submitted', operationId, transactionId, reason: null };
  } catch (error) {
    const reason = error instanceof CardanoProviderError ? error.failure : 'submit_failed';
    // The message carries the provider's answer, which for a refusal is the ledger's reason. The
    // category alone says the node refused, not why.
    const detail = error instanceof Error ? error.message : String(error);
    Logger.warn(
      'submitStakingOperation',
      `Cardano staking submit for ${transactionId} did not establish an outcome: ${reason}: ${detail}`
    );

    // The one refusal that is proof of absence: see `FirstSubmit` and `definitiveDRepRejection`.
    if (
      first !== null &&
      definitiveDRepRejection(error, first.drepIdCip129) &&
      (await settleChainRejection(operationId, transactionId, first.chainId, DREP_NOT_REGISTERED))
    ) {
      return {
        outcome: 'rejected_by_chain',
        operationId,
        transactionId,
        reason: DREP_NOT_REGISTERED
      };
    }

    // Any other refusal is not proof of absence. A node answers "rejected" to a resubmission of a
    // transaction it has already accepted, and a submit that timed out can be refused by the next
    // node asked while the first one propagates it. So every other failure here is `unknown`, and
    // only a lookup can settle it.
    await CardanoStakingOperation.updateOne(
      { _id: operationId },
      { $set: { status: 'unknown_submit', chainOutcome: 'unknown', errorCode: reason } }
    );
    return { outcome: 'unknown_submit', operationId, transactionId, reason };
  }
}

/** The ledger's refusal of a vote delegation to a DRep it has no registration for. */
const DREP_NOT_REGISTERED_FAILURE =
  /^ConwayCertsFailure \(CertFailure \(DelegFailure \(DelegateeDRepNotRegisteredDELEG \((KeyHashObj|ScriptHashObj) /;

/** The longest chain of JSON documents nested as strings that is unwrapped. */
const MAX_NESTED_BODIES = 5;

/**
 * Whether a submit failure is the ledger refusing a vote delegation because its DRep is not
 * registered, and nothing else.
 *
 * Every condition has to hold, and anything that cannot be read answers `false`:
 *
 * - a `rejected_by_chain` provider error from HTTP 400 or 422;
 * - a body, the error's `body` and not its message, that parses completely. A body the error had to
 *   cut does not parse, and may have lost further failures;
 * - exactly one ledger validation error list (`kind: 'ShelleyTxValidationError'`), found through
 *   JSON documents nested as strings, as the submit API and the provider wrap it;
 * - every failure in that list is `DelegateeDRepNotRegisteredDELEG`, for the credential the
 *   delegation names and of the same credential type. A list that also reports spent inputs, for
 *   example, could come from a transaction that was already accepted.
 *
 * @param error - What the submit threw.
 * @param drepIdCip129 - The DRep the delegation names, canonical; `null` answers `false`.
 * @returns `true` only for that refusal.
 */
export function definitiveDRepRejection(error: unknown, drepIdCip129: string | null): boolean {
  if (drepIdCip129 === null) return false;
  if (!(error instanceof CardanoProviderError) || error.failure !== 'rejected_by_chain') {
    return false;
  }
  if (error.status !== 400 && error.status !== 422) return false;
  const drep = parseDRepId(drepIdCip129);
  if (drep === null) return false;

  if (error.body === undefined) return false;
  const root = parseJson(error.body);
  if (root === undefined) return false;

  const lists: unknown[] = [];
  collectValidationErrors(root, lists, 0);
  if (lists.length !== 1) return false;
  const failures = lists[0];
  if (!Array.isArray(failures) || failures.length === 0) return false;

  const holder = drep.credential.type === 'key_hash' ? 'KeyHashObj' : 'ScriptHashObj';
  return failures.every((failure) => {
    if (typeof failure !== 'string') return false;
    const match = DREP_NOT_REGISTERED_FAILURE.exec(failure);
    return (
      match !== null && match[1] === holder && failure.includes(`"${drep.credential.hashHex}"`)
    );
  });
}

/**
 * Parses a JSON document.
 *
 * @param text - The text.
 * @returns The value, or `undefined` when the text is not JSON.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Collects every ledger validation error list in a submit answer.
 *
 * @param value - Part of the answer. A string holding a JSON object is unwrapped and searched.
 * @param found - Where the lists go.
 * @param nested - How many string-wrapped documents have been unwrapped to get here.
 */
function collectValidationErrors(value: unknown, found: unknown[], nested: number): void {
  if (typeof value === 'string') {
    if (nested >= MAX_NESTED_BODIES || !value.trim().startsWith('{')) return;
    const inner = parseJson(value);
    if (inner !== undefined) collectValidationErrors(inner, found, nested + 1);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectValidationErrors(entry, found, nested);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (record.kind === 'ShelleyTxValidationError' && 'error' in record) {
    found.push(record.error);
    return;
  }
  for (const entry of Object.values(record)) collectValidationErrors(entry, found, nested);
}

/**
 * Settles an operation the ledger refused on its first submit, and gives back what it held.
 *
 * Conditioned on the operation being exactly as the first submit left it — signed, this
 * transaction, no outcome recorded — so it lands at most once, and a later write by anything else
 * keeps it from landing. The inputs and the fee reservation are released after the proof is
 * recorded, because the input release reads it; a release that fails is logged and leaves the
 * operation settled.
 *
 * Does not write `confirmedAt`, so the 24-hour hold on vote delegations does not start.
 *
 * @param operationId - The operation.
 * @param transactionId - The transaction the ledger refused.
 * @param chainId - Its network, for the fee reservation.
 * @param errorCode - Why the ledger refused it.
 * @returns `true` when this call settled it.
 */
async function settleChainRejection(
  operationId: Types.ObjectId,
  transactionId: string,
  chainId: number,
  errorCode: string
): Promise<boolean> {
  const settled = await CardanoStakingOperation.updateOne(
    {
      _id: operationId,
      txId: transactionId,
      status: 'signed' satisfies CardanoStakingOperationStatus,
      chainOutcome: 'none'
    },
    {
      $set: {
        status: 'rejected' satisfies CardanoStakingOperationStatus,
        chainOutcome: 'rejected',
        absenceProof: 'chain_rejected',
        errorCode
      }
    }
  );
  if (settled.matchedCount === 0) return false;

  Logger.info(
    'submitStakingOperation',
    `Cardano staking operation ${operationId.toHexString()} was refused by the ledger (${errorCode}); settled as rejected`
  );
  try {
    await releaseStakingInputs(operationId, []);
  } catch (error) {
    Logger.error(
      'submitStakingOperation',
      `Cardano staking operation ${operationId.toHexString()} was refused by the ledger but its inputs could not be released:`,
      error
    );
  }
  try {
    await releaseOperationStakingFee(chainId, operationId);
  } catch (error) {
    Logger.error(
      'submitStakingOperation',
      `Cardano staking operation ${operationId.toHexString()} was refused by the ledger but its fee reservation could not be released:`,
      error
    );
  }
  return true;
}

/**
 * Finishes an operation that was already signed.
 *
 * Resubmits the stored bytes rather than rebuilding, which is what keeps one intent from becoming
 * two transactions.
 *
 * @param operation - The operation, carrying its signed bytes.
 * @param provider - Where to send them.
 * @returns What happened.
 */
async function resubmit(
  operation: ICardanoStakingOperation,
  provider: Pick<CardanoProvider, 'submit'>
): Promise<StakingExecutionResult> {
  // Not a first submit: the bytes may have been sent before, so no refusal settles it.
  return submit(
    operation._id as Types.ObjectId,
    operation.txId as string,
    operation.signedCborProtected as string,
    provider,
    null
  );
}

/**
 * Records a step that produced no transaction.
 *
 * @param operationId - The operation.
 * @param status - Where it now stands.
 * @param errorCode - Why.
 */
async function mark(
  operationId: Types.ObjectId,
  status: CardanoStakingOperationStatus,
  errorCode: string
): Promise<void> {
  await CardanoStakingOperation.updateOne(
    { _id: operationId },
    { $set: { status, errorCode }, $inc: { attempts: 1 } }
  );
}

/**
 * The condition under which an operation provably has no transaction: it has not got past the
 * build, and no signed bytes or transaction id were ever recorded for it.
 */
const UNSIGNED_FILTER = {
  status: { $in: ['queued', 'executing'] satisfies CardanoStakingOperationStatus[] },
  signedCborProtected: null,
  txId: null
};

/**
 * How long an unsigned operation may go without a write before it counts as stranded.
 *
 * An execution records the signature within one request, so an unsigned operation this old
 * belongs to a process that stopped. The margin only keeps the recovery from racing an execution
 * that is still running; the conditional writes on both sides are what make that race harmless.
 */
export const STRANDED_UNSIGNED_OPERATION_MS = 15 * 60 * 1000;

/** Most stranded operations one recovery call cancels. */
const STRANDED_RECOVERY_LIMIT = 100;

/**
 * Cancels an operation that never produced signed bytes, and gives back what it held.
 *
 * The absence proof is `never_submitted`: the lifecycle stores signed bytes before any submit, so an
 * operation without them never reached a node. The cancellation is conditioned on the operation
 * still being unsigned, and the signature write in {@link executeStakingOperation} on the same, so
 * the two cannot both land.
 *
 * Releasing the inputs and the fee reservation comes after the cancellation and does not undo it
 * when it fails: the operation is settled either way, and what is left held is logged.
 *
 * @param operation - The operation, with its network.
 * @param errorCode - Why it was cancelled.
 * @param filter - Further conditions the operation has to meet.
 * @returns `true` when this call cancelled it.
 */
async function abandonUnsignedOperation(
  operation: { _id: unknown; chainId: number },
  errorCode: string,
  filter: Record<string, unknown> = {}
): Promise<boolean> {
  const operationId = operation._id as Types.ObjectId;
  const cancelled = await CardanoStakingOperation.updateOne(
    { ...filter, _id: operationId, ...UNSIGNED_FILTER },
    {
      $set: {
        status: 'cancelled' satisfies CardanoStakingOperationStatus,
        chainOutcome: 'rejected',
        absenceProof: 'never_submitted',
        errorCode
      },
      $inc: { attempts: 1 }
    }
  );
  if (cancelled.matchedCount === 0) return false;

  try {
    await releaseStakingInputs(operationId, []);
  } catch (error) {
    Logger.error(
      'abandonUnsignedOperation',
      `Cardano staking operation ${operationId.toHexString()} was cancelled but its inputs could not be released:`,
      error
    );
  }
  try {
    await releaseOperationStakingFee(operation.chainId, operationId);
  } catch (error) {
    Logger.error(
      'abandonUnsignedOperation',
      `Cardano staking operation ${operationId.toHexString()} was cancelled but its fee reservation could not be released:`,
      error
    );
  }
  return true;
}

/**
 * Cancels operations left unsigned by a process that stopped mid-execution.
 *
 * Such an operation holds its account's credential, and nothing else moves it: reconciliation only
 * looks at operations that have a transaction. Every new action on the account is refused while it
 * stands, including an exit.
 *
 * @param scope - The network or the account to look in.
 * @param now - The clock.
 * @returns How many operations were cancelled.
 */
export async function recoverStrandedStakingOperations(
  scope: { chainId: number } | { accountId: Types.ObjectId },
  now: Date = new Date()
): Promise<number> {
  const staleSince = {
    updatedAt: { $lte: new Date(now.getTime() - STRANDED_UNSIGNED_OPERATION_MS) }
  };
  const stranded = await CardanoStakingOperation.find({
    ...scope,
    ...UNSIGNED_FILTER,
    ...staleSince
  })
    .select('_id chainId')
    .limit(STRANDED_RECOVERY_LIMIT)
    .lean<{ _id: Types.ObjectId; chainId: number }[]>();

  let recovered = 0;
  for (const operation of stranded) {
    if (await abandonUnsignedOperation(operation, 'stranded_unsigned', staleSince)) recovered += 1;
  }
  if (recovered > 0) {
    Logger.info(
      'recoverStrandedStakingOperations',
      `Cancelled ${recovered} Cardano staking operation(s) left unsigned for over ${STRANDED_UNSIGNED_OPERATION_MS / 60_000} minutes`
    );
  }
  return recovered;
}

/** What a reconciliation concluded. */
export type StakingReconciliationOutcome =
  /** Seen on chain with enough blocks on top to be treated as settled. */
  | 'confirmed'
  /** Nothing settled yet; the operation stays live and its claims were renewed. */
  | 'still_pending'
  /** Absent past its validity window, established over repeated readings. It can never land. */
  | 'absent_past_ttl'
  /** A transaction this service had already settled is no longer on chain. Needs a human. */
  | 'reorg_suspected'
  /** Nothing could be established. The operation stays live and keeps everything it holds. */
  | 'undetermined';

/**
 * How sure a reconciliation has to be before it settles anything.
 *
 * Every field here exists because a provider can be wrong in a specific way, and the defaults are
 * the answers to those ways rather than round numbers.
 */
export interface StakingReconciliationPolicy {
  /**
   * Blocks on top of the including block before a sighting counts as settled.
   *
   * A transaction in the tip block is on chain in the sense that a provider will report it, and off
   * chain again if that block loses a short fork. Settling on the first sighting is what makes a
   * deposit appear, be recorded as paid, and then not exist.
   */
  minConfirmations: number;
  /**
   * Slots past the validity window before an empty lookup may begin to count as absence.
   *
   * A transaction submitted in its last valid slot can still be included, and then indexed some
   * slots after that. Concluding absence the moment the window closes reads that lag as a
   * transaction that never existed.
   */
  absenceMarginSlots: number;
  /**
   * Separate readings, spread over at least {@link absenceMarginSlots}, before absence is declared.
   *
   * This is the guard against a desynchronised provider, and it is the reason a single reading is
   * never enough: the slot that says the window has closed and the index that says the transaction
   * is unknown come from the same provider, so a provider that is behind is internally consistent
   * and wrong. Readings spread across slots cannot all come from one stale moment — either the
   * provider catches up and the count resets, or it stays behind and the tip stops advancing, which
   * keeps the margin from ever being cleared.
   */
  requiredAbsentObservations: number;
}

/** The defaults, for a chain whose slot is one second. */
export const DEFAULT_RECONCILIATION_POLICY: StakingReconciliationPolicy = {
  minConfirmations: 3,
  absenceMarginSlots: 600,
  requiredAbsentObservations: 3
};

/**
 * Asks the chain what became of a submitted transaction, and settles what can be settled.
 *
 * The only path that frees anything, and it is deliberately reluctant. Absence is not concluded
 * from one empty lookup: see {@link StakingReconciliationPolicy} for what each condition defends
 * against. While nothing is settled, the operation's input claims are renewed — an expiry would
 * otherwise release them silently, past every guard here.
 *
 * @param operation - The operation to reconcile.
 * @param provider - Where to ask. Its tip and its transaction index must be the same provider's,
 *   so that one being behind shows up as the other being behind rather than as a contradiction.
 * @param tipSlot - The chain's current slot, from the chain and not from this machine's clock.
 * @param policy - How sure to be before settling.
 * @returns What was established.
 */
export async function reconcileStakingOperation(
  operation: ICardanoStakingOperation,
  provider: Pick<CardanoProvider, 'statusOf'>,
  tipSlot: number,
  policy: StakingReconciliationPolicy = DEFAULT_RECONCILIATION_POLICY
): Promise<StakingReconciliationOutcome> {
  const operationId = operation._id as Types.ObjectId;
  if (operation.txId === null) return 'undetermined';

  let status: { known: boolean; confirmations: number };
  try {
    status = await provider.statusOf(operation.txId);
  } catch {
    // A provider that cannot answer has not told us the transaction is absent.
    await pinStakingInputs(operationId);
    return 'undetermined';
  }

  if (status.known) {
    // Any sighting undoes earlier absences: a provider that has caught up has just contradicted
    // every reading taken while it was behind.
    if (status.confirmations < policy.minConfirmations) {
      await CardanoStakingOperation.updateOne(
        { _id: operationId },
        { $set: { chainOutcome: 'pending', absentObservations: 0, firstAbsentAtSlot: null } }
      );
      await pinStakingInputs(operationId);
      return 'still_pending';
    }
    // Before the confirmation is written, so a failure here leaves the operation reconcilable and
    // the next lookup settles it. A repeat finds the charge already settled and changes nothing.
    await settleConfirmedFee(operation, operationId);
    await CardanoStakingOperation.updateOne(
      { _id: operationId },
      {
        $set: {
          status: 'confirmed',
          chainOutcome: 'confirmed',
          // Written once: `reconcileWhenDue` claims only unsettled statuses, so a confirmed operation
          // never reaches this update again.
          confirmedAt: new Date(),
          absentObservations: 0,
          firstAbsentAtSlot: null
        }
      }
    );
    return 'confirmed';
  }

  // A transaction this service already settled has stopped existing. That is a rollback deeper than
  // the confirmation threshold, and nothing here may act on it: the deposit it recorded as paid,
  // the rewards it withdrew and the certificates it placed all have to be re-established by hand.
  // `unknown` is what puts the credential back under lock while that happens.
  if (operation.status === 'confirmed' || operation.chainOutcome === 'confirmed') {
    await CardanoStakingOperation.updateOne(
      { _id: operationId },
      {
        $set: {
          status: 'manual_review',
          chainOutcome: 'unknown',
          absenceProof: null,
          errorCode: 'reorg_suspected'
        }
      }
    );
    Logger.error(
      'reconcileStakingOperation',
      `Cardano staking transaction ${operation.txId} was confirmed and is no longer on chain; operation ${operationId.toHexString()} needs review`
    );
    return 'reorg_suspected';
  }

  // Without a validity window there is no slot past which absence becomes final, so nothing can be
  // concluded from not seeing it.
  if (operation.ttlSlot === null) {
    await pinStakingInputs(operationId);
    return 'undetermined';
  }
  if (tipSlot <= operation.ttlSlot + policy.absenceMarginSlots) {
    await pinStakingInputs(operationId);
    return 'still_pending';
  }

  const firstAbsentAtSlot = operation.firstAbsentAtSlot ?? tipSlot;
  const observations = operation.absentObservations + 1;
  await CardanoStakingOperation.updateOne(
    { _id: operationId },
    { $set: { firstAbsentAtSlot }, $inc: { absentObservations: 1 } }
  );

  // Both conditions, not either. Counting alone is satisfied by three calls in a tight loop against
  // one stale provider; spread alone is satisfied by a single reading taken late.
  const spreadEnough = tipSlot - firstAbsentAtSlot >= policy.absenceMarginSlots;
  if (observations < policy.requiredAbsentObservations || !spreadEnough) {
    await pinStakingInputs(operationId);
    return 'still_pending';
  }

  await CardanoStakingOperation.updateOne(
    { _id: operationId },
    {
      $set: {
        status: 'expired_unconfirmed',
        chainOutcome: 'rejected',
        absenceProof: 'ttl_expired_and_absent'
      }
    }
  );

  // Only now, with the proof recorded on the operation, may the inputs go back.
  const released = await releaseStakingInputs(
    operationId,
    operation.selectedOutpoints.map(outpointOf)
  );
  Logger.info(
    'reconcileStakingOperation',
    `Cardano staking operation ${operationId.toHexString()} is absent past its TTL after ${observations} readings; inputs ${released}`
  );

  // After the absence proof is recorded, because the release reads it from the operation. The
  // operation is no longer reconciled after this point, so a failure is logged rather than retried.
  try {
    await releaseOperationStakingFee(operation.chainId, operationId);
  } catch (error) {
    Logger.error(
      'reconcileStakingOperation',
      `Cardano staking operation ${operationId.toHexString()} is absent but its fee reservation could not be released:`,
      error
    );
  }

  return 'absent_past_ttl';
}

/**
 * Settles a confirmed operation's fee reservation against the network fee its transaction paid.
 *
 * The fee is the one recorded when the transaction was signed, which is the fee in the body the
 * chain confirmed: the lifecycle never submits different bytes for the same operation.
 *
 * @param operation - The confirmed operation.
 * @param operationId - Its id.
 */
async function settleConfirmedFee(
  operation: ICardanoStakingOperation,
  operationId: Types.ObjectId
): Promise<void> {
  const paid = operation.networkFeeLovelace === null ? NaN : Number(operation.networkFeeLovelace);
  if (!Number.isSafeInteger(paid) || paid < 0) {
    Logger.error(
      'reconcileStakingOperation',
      `Cardano staking operation ${operationId.toHexString()} confirmed without a usable network fee (${operation.networkFeeLovelace}); its fee reservation stays as reserved`
    );
    return;
  }
  await settleOperationStakingFee(operation.chainId, operationId, paid, operation.txId);
}

/** Statuses whose transaction may be on chain and which a lookup can settle. */
export const RECONCILABLE_STATUSES: readonly CardanoStakingOperationStatus[] = [
  'signed',
  'submitted',
  'unknown_submit'
];

/** Longest wait between lookups for an operation whose provider keeps failing. */
const MAX_RECONCILE_BACKOFF_MS = 30 * 60 * 1000;

/** What {@link reconcileWhenDue} did. */
export interface DueReconciliation {
  /** Whether this call made the lookup. `false` when another caller did so recently. */
  checked: boolean;
  /** What the lookup established, when one was made. */
  outcome: StakingReconciliationOutcome | null;
}

/**
 * Reconciles one operation if nobody has looked at it within its interval.
 *
 * The one entry point the sweep and the dashboard share, so both apply the same policy
 * ({@link reconcileStakingOperation}) and neither can be laxer than the other. The spacing is claimed
 * in Mongo before the provider is asked: the conditional update matches only while `nextCheckAt` is
 * due, and moves it forward in the same write, so of any number of concurrent callers — tabs,
 * instances, a sweep — exactly one makes the lookup.
 *
 * A provider failure (the tip or the lookup) never settles anything. It pushes the next lookup out
 * with an exponential backoff and leaves the operation live, as `reconcileStakingOperation` does.
 * The absence rule is untouched: each lookup is one reading, and absence still needs its readings
 * spread over the policy's slots, which more frequent lookups cannot shorten because the spread is
 * measured in chain slots from the provider's own tip.
 *
 * @param operationId - The operation.
 * @param provider - Where to read. The tip and the lookup come from the same provider.
 * @param intervalMs - Minimum spacing between lookups for this operation.
 * @param now - The clock.
 * @param policy - How sure to be before settling.
 * @param tipSlot - A tip already read from the same provider in this pass, so a caller settling
 *   several operations reads it once. Read here when absent.
 * @returns Whether a lookup was made, and what it established.
 */
export async function reconcileWhenDue(
  operationId: Types.ObjectId,
  provider: Pick<CardanoProvider, 'statusOf' | 'tip'>,
  intervalMs: number,
  now: Date = new Date(),
  policy: StakingReconciliationPolicy = DEFAULT_RECONCILIATION_POLICY,
  tipSlot?: number
): Promise<DueReconciliation> {
  const claimed = await CardanoStakingOperation.findOneAndUpdate(
    {
      _id: operationId,
      status: { $in: RECONCILABLE_STATUSES },
      $or: [
        { nextCheckAt: null },
        { nextCheckAt: { $exists: false } },
        { nextCheckAt: { $lte: now } }
      ]
    },
    {
      $set: {
        nextCheckAt: new Date(now.getTime() + intervalMs),
        lastReconcileAttemptAt: now
      }
    },
    { new: true }
  ).exec();
  if (claimed === null) return { checked: false, outcome: null };

  let outcome: StakingReconciliationOutcome;
  try {
    const slot = tipSlot ?? (await provider.tip()).slot;
    outcome = await reconcileStakingOperation(claimed, provider, slot, policy);
  } catch (error) {
    // The tip could not be read. Nothing was learnt about the transaction, so nothing moves except
    // the next lookup, which waits longer.
    Logger.warn(
      'reconcileWhenDue',
      `Cardano staking operation ${operationId.toHexString()} could not be checked: ${
        error instanceof CardanoProviderError ? error.failure : 'tip_failed'
      }`
    );
    outcome = 'undetermined';
  }

  const failures = outcome === 'undetermined' ? (claimed.reconcileFailures ?? 0) + 1 : 0;
  const delay =
    failures === 0 ? intervalMs : Math.min(intervalMs * 2 ** failures, MAX_RECONCILE_BACKOFF_MS);
  await CardanoStakingOperation.updateOne(
    { _id: operationId },
    {
      $set: {
        reconcileFailures: failures,
        nextCheckAt: new Date(now.getTime() + Math.max(delay, intervalMs))
      }
    }
  );

  return { checked: true, outcome };
}

/**
 * The claim keys a built transaction holds, for a caller that has to release them by hand.
 *
 * @param built - The built transaction.
 * @returns The outpoints.
 */
export { claimKeysOf };
