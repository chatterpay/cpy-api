import { AsyncLocalStorage } from 'node:async_hooks';
import { BigNumber, ethers } from 'ethers';
import { BUNDLER_RECEIPT_WAIT_MS, BUNDLER_SEND_TIMEOUT_MS } from '../../config/constants';
import { Logger } from '../../helpers/loggerHelper';
import { getPaymasterDataExpiration } from '../../helpers/paymasterHelper';
import { toRpcUserOperation } from '../../helpers/userOperationHelper';
import UserOperationReconciliation, {
  type IUserOperationReconciliation,
  type UserOperationFinisher
} from '../../models/userOperationReconciliationModel';
import type { UserOperationPendingOutcome } from '../../types/commonType';
import type { UserOperation } from '../../types/userOperationType';
import { mongoBlockchainService } from '../mongo/mongoBlockchainService';
import { getUserOperationByHash, getUserOperationReceipt } from './bundlerService';

/**
 * Outcome of a userOp whose send or receipt wait ended without an answer.
 *
 * The bundler may have received it, so it is never reported as failed and never sent again with a
 * new nonce. It is resolved by userOpHash from what is definitive: its receipt or UserOperationEvent,
 * its nonce used by another userOp, or its sponsorship expiring before it was included.
 */
export const PENDING_RECONCILIATION: UserOperationPendingOutcome = 'pending_reconciliation';

export type UserOperationOutcome =
  | { status: 'included'; success: boolean; transactionHash: string }
  | { status: 'not_executed'; reason: string }
  | { status: 'pending'; seenByBundler: boolean | null };

type OutcomeKeys = Pick<
  IUserOperationReconciliation,
  'user_op_hash' | 'chain_id' | 'entry_point' | 'sender' | 'nonce' | 'valid_until' | 'from_block'
>;

const USER_OPERATION_EVENT_TOPIC = ethers.utils.id(
  'UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)'
);
const ENTRY_POINT_NONCE_ABI = [
  'function getNonce(address sender, uint192 key) view returns (uint256)'
];
const LOG_SEARCH_CHUNK_BLOCKS = 2000;
/** Seconds past the sponsorship expiration required before calling a userOp not executed. */
const EXPIRY_MARGIN_SECONDS = 60;
/** Slack on top of the send deadline and the receipt wait for the request that owns a userOp. */
const REQUEST_LEASE_MARGIN_MS = 30000;

/** Thrown through flows with several userOps so none continues after one whose outcome is unknown. */
export class UserOperationPendingReconciliationError extends Error {
  constructor(public readonly userOpHash: string) {
    super(`User operation ${userOpHash} outcome unknown: pending reconciliation`);
    this.name = 'UserOperationPendingReconciliationError';
  }
}

const finisherStorage = new AsyncLocalStorage<UserOperationFinisher>();

/**
 * Runs `fn` so that every userOp it sends records `finisher`: what the request still has to do if
 * the outcome becomes known only after the request stopped waiting, or after a restart.
 */
export function runWithUserOperationFinisher<T>(
  finisher: UserOperationFinisher,
  fn: () => Promise<T>
): Promise<T> {
  return finisherStorage.run(finisher, fn);
}

/**
 * Records a signed userOp right before it is transmitted.
 *
 * @returns The record, or null when the wallet already has a userOp in flight or awaiting
 * reconciliation on this network (or this exact userOp is already recorded): it must not be sent.
 */
export async function registerUserOperation(params: {
  userOperation: UserOperation;
  userOpHash: string;
  chainId: number;
  entryPoint: string;
  fromBlock: number;
}): Promise<IUserOperationReconciliation | null> {
  const { userOperation, userOpHash, chainId, entryPoint, fromBlock } = params;
  try {
    return await UserOperationReconciliation.create({
      user_op_hash: userOpHash.toLowerCase(),
      chain_id: chainId,
      entry_point: entryPoint,
      sender: userOperation.sender.toLowerCase(),
      nonce: BigNumber.from(userOperation.nonce).toString(),
      valid_until: getPaymasterDataExpiration(userOperation.paymasterData),
      from_block: fromBlock,
      user_operation: toRpcUserOperation(userOperation) as unknown as Record<string, unknown>,
      status: 'pending',
      lease_until: new Date(
        Date.now() + BUNDLER_SEND_TIMEOUT_MS + BUNDLER_RECEIPT_WAIT_MS + REQUEST_LEASE_MARGIN_MS
      ),
      finisher: finisherStorage.getStore(),
      finished: true
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      Logger.warn(
        'registerUserOperation',
        `Wallet ${userOperation.sender} on chain ${chainId} already has a userOp in flight or pending reconciliation`
      );
      return null;
    }
    throw error;
  }
}

/**
 * Records a final outcome, only if the userOp is still pending.
 *
 * @returns Whether this call resolved it (false: someone else already did).
 */
export async function finalizeUserOperation(
  userOpHash: string,
  outcome: Exclude<UserOperationOutcome, { status: 'pending' }>,
  resolvedBy: 'request' | 'reconciler',
  finished: boolean
): Promise<boolean> {
  const result = await UserOperationReconciliation.updateOne(
    { user_op_hash: userOpHash.toLowerCase(), status: 'pending' },
    {
      $set: {
        status: outcome.status,
        ...(outcome.status === 'included'
          ? { success: outcome.success, transaction_hash: outcome.transactionHash }
          : { reason: outcome.reason }),
        resolved_by: resolvedBy,
        finished,
        lease_until: new Date()
      }
    }
  );
  return result.modifiedCount === 1;
}

/** The request stops waiting: the reconciler takes the userOp from now on. */
export async function handOverUserOperation(userOpHash: string): Promise<void> {
  await UserOperationReconciliation.updateOne(
    { user_op_hash: userOpHash.toLowerCase(), status: 'pending' },
    { $set: { lease_until: new Date() } }
  );
}

/** UserOperationEvent of `userOpHash` between two blocks, searched in chunks. */
async function findUserOperationEvent(
  provider: ethers.providers.JsonRpcProvider,
  entryPoint: string,
  userOpHash: string,
  fromBlock: number,
  toBlock: number
): Promise<{ success: boolean; transactionHash: string } | null> {
  for (let start = fromBlock; start <= toBlock; start += LOG_SEARCH_CHUNK_BLOCKS) {
    const logs = await provider.getLogs({
      address: entryPoint,
      topics: [USER_OPERATION_EVENT_TOPIC, userOpHash],
      fromBlock: start,
      toBlock: Math.min(start + LOG_SEARCH_CHUNK_BLOCKS - 1, toBlock)
    });
    if (logs.length > 0) {
      const [, success] = ethers.utils.defaultAbiCoder.decode(
        ['uint256', 'bool', 'uint256', 'uint256'],
        logs[0].data
      );
      return { success: Boolean(success), transactionHash: logs[0].transactionHash };
    }
  }
  return null;
}

/**
 * Determines the outcome of a sent userOp from the bundler and the chain. A missing receipt or a
 * null lookup never counts as "not received": only these do, in this order —
 * 1. its receipt (bundler) or its UserOperationEvent (chain): included, with its real success;
 * 2. the wallet nonce already past it with no event for this hash: another userOp used the nonce;
 * 3. the latest block past the sponsorship expiration: it can no longer be included.
 * Otherwise it is still pending.
 *
 * @throws Error when the chain cannot be read (the outcome stays unknown and is retried later).
 */
export async function resolveUserOperationOutcome(
  record: OutcomeKeys
): Promise<UserOperationOutcome> {
  const network = await mongoBlockchainService.getNetworkConfig(record.chain_id);
  const provider = new ethers.providers.JsonRpcProvider(network.rpc, {
    name: network.name,
    chainId: network.chainId
  });
  const entryPoint = new ethers.Contract(record.entry_point, ENTRY_POINT_NONCE_ABI, provider);

  // Chain state is read before the event search: if this userOp used the nonce, its event is there.
  const [latest, currentNonce] = await Promise.all([
    provider.getBlock('latest'),
    entryPoint.getNonce(record.sender, 0) as Promise<BigNumber>
  ]);

  const receipt = await getUserOperationReceipt(network.rpcBundler, record.user_op_hash).catch(
    (error) => {
      Logger.warn('resolveUserOperationOutcome', `receipt lookup failed: ${error.message}`);
      return null;
    }
  );
  if (receipt) {
    return {
      status: 'included',
      success: receipt.success,
      transactionHash: receipt.receipt.transactionHash
    };
  }

  const event = await findUserOperationEvent(
    provider,
    record.entry_point,
    record.user_op_hash,
    Math.max(record.from_block - 1, 0),
    latest.number
  );
  if (event) return { status: 'included', ...event };

  // v0.8 nonce for key 0 is the sequence itself
  const userOpNonce = BigNumber.from(record.nonce);
  if (currentNonce.gt(userOpNonce)) {
    return { status: 'not_executed', reason: 'nonce used by another user operation' };
  }
  if (latest.timestamp > record.valid_until + EXPIRY_MARGIN_SECONDS) {
    return { status: 'not_executed', reason: 'sponsorship expired before inclusion' };
  }

  const known = await getUserOperationByHash(network.rpcBundler, record.user_op_hash).then(
    (result) => result !== null,
    () => null
  );
  return { status: 'pending', seenByBundler: known };
}
