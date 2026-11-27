import { BigNumber, ethers } from 'ethers';
import { Logger } from '../helpers/loggerHelper';
import UserOperationReconciliation, {
  type IUserOperationReconciliation,
  type UserOperationFinisher
} from '../models/userOperationReconciliationModel';
import { ConcurrentOperationsEnum } from '../types/commonType';
import { getChatterpayTokenFee } from './commonService';
import { mongoBlockchainService } from './mongo/mongoBlockchainService';
import { mongoTransactionService } from './mongo/mongoTransactionService';
import { mongoUserService } from './mongo/mongoUserService';
import {
  sendInternalErrorNotification,
  sendOutgoingTransferNotification,
  sendReceivedTransferNotification,
  sendSwapNotification
} from './notificationService';
import { closeOperation } from './userService';
import {
  finalizeUserOperation,
  resolveUserOperationOutcome,
  type UserOperationOutcome
} from './web3/userOpReconciliationService';

const ERC20_TRANSFER_TOPIC = ethers.utils.id('Transfer(address,address,uint256)');
/** A reconciler run owns a claimed userOp for this long. */
const RECONCILE_CLAIM_MS = 5 * 60 * 1000;
/** UserOps handled per run, so one run stays short. */
const RECONCILE_BATCH = 25;

type FinalOutcome = Exclude<UserOperationOutcome, { status: 'pending' }>;
type TxLog = { address: string; topics: string[]; data: string };

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const topicAddress = (topic: string) =>
  ethers.utils.getAddress(ethers.utils.hexDataSlice(topic, 12));

/** Sum of the ERC20 `token` transfers in `logs` sent from and/or received by the given addresses. */
export function sumTransfers(logs: TxLog[], token: string, from?: string, to?: string): BigNumber {
  return logs
    .filter(
      (log) =>
        sameAddress(log.address, token) &&
        log.topics[0] === ERC20_TRANSFER_TOPIC &&
        log.topics.length === 3 &&
        (!from || sameAddress(topicAddress(log.topics[1]), from)) &&
        (!to || sameAddress(topicAddress(log.topics[2]), to))
    )
    .reduce((total, log) => total.add(BigNumber.from(log.data)), BigNumber.from(0));
}

/**
 * Completes a transfer whose userOp was resolved after the request stopped waiting.
 * Executed only when the token left the wallet in that transaction: a resolved approval (cross-chain)
 * moved nothing, so the transfer did not happen.
 */
async function finishTransfer(
  finisher: Extract<UserOperationFinisher, { kind: 'transfer' }>,
  outcome: FinalOutcome,
  provider: ethers.providers.JsonRpcProvider
): Promise<void> {
  const txHash = outcome.status === 'included' && outcome.success ? outcome.transactionHash : null;
  const receipt = txHash ? await provider.getTransactionReceipt(txHash) : null;
  const moved = receipt
    ? sumTransfers(receipt.logs, finisher.token_address, finisher.wallet_from)
    : BigNumber.from(0);

  if (!txHash || !receipt || moved.isZero()) {
    await closeOperation(finisher.phone, ConcurrentOperationsEnum.Transfer);
    await sendInternalErrorNotification(finisher.phone);
    return;
  }

  const fee = await getChatterpayTokenFee(finisher.wallet_from, provider, finisher.token_address);
  await mongoTransactionService.saveTransaction({
    tx: txHash,
    walletFrom: finisher.wallet_from,
    walletTo: finisher.to_address,
    amount: parseFloat(finisher.amount),
    fee,
    token: finisher.token_symbol,
    type: 'transfer',
    status: 'completed',
    chain_id: finisher.chain_id,
    user_notes: finisher.user_notes
  });
  await mongoUserService.updateUserOperationCounter(finisher.phone, 'transfer');
  await closeOperation(finisher.phone, ConcurrentOperationsEnum.Transfer);

  const amount = Number(finisher.amount);
  await sendOutgoingTransferNotification(
    finisher.phone,
    finisher.to_phone ?? finisher.to_address,
    finisher.to_name ?? '',
    amount.toFixed(finisher.display_decimals),
    finisher.display_symbol,
    finisher.user_notes,
    txHash,
    null
  );
  if (finisher.to_phone) {
    await sendReceivedTransferNotification(
      finisher.phone,
      finisher.from_name,
      finisher.to_phone,
      (amount - fee).toFixed(finisher.display_decimals),
      finisher.display_symbol,
      finisher.user_notes
    );
  }
}

/**
 * Completes a swap whose userOp was resolved after the request stopped waiting. Amounts come from
 * the transfers of that transaction; a resolved approval received nothing, so no swap happened.
 */
async function finishSwap(
  finisher: Extract<UserOperationFinisher, { kind: 'swap' }>,
  outcome: FinalOutcome,
  provider: ethers.providers.JsonRpcProvider
): Promise<void> {
  const txHash = outcome.status === 'included' && outcome.success ? outcome.transactionHash : null;
  const receipt = txHash ? await provider.getTransactionReceipt(txHash) : null;
  const received = receipt
    ? sumTransfers(receipt.logs, finisher.token_out.address, undefined, finisher.wallet)
    : BigNumber.from(0);

  if (!txHash || !receipt || received.isZero()) {
    await closeOperation(finisher.phone, ConcurrentOperationsEnum.Swap);
    await sendInternalErrorNotification(finisher.phone);
    return;
  }

  const sent = sumTransfers(receipt.logs, finisher.token_in.address, finisher.wallet);
  const sentDisplay = parseFloat(
    ethers.utils.formatUnits(sent, finisher.token_in.decimals)
  ).toFixed(finisher.token_in.display_decimals);
  const receivedDisplay = parseFloat(
    ethers.utils.formatUnits(received, finisher.token_out.decimals)
  ).toFixed(finisher.token_out.display_decimals);
  const fee = await getChatterpayTokenFee(finisher.wallet, provider, finisher.token_in.address);

  await mongoTransactionService.saveTransaction({
    tx: txHash,
    walletFrom: finisher.wallet,
    walletTo: finisher.router,
    amount: parseFloat(sentDisplay),
    fee,
    token: finisher.token_in.symbol,
    type: 'swap',
    status: 'completed',
    chain_id: finisher.chain_id
  });
  await mongoTransactionService.saveTransaction({
    tx: txHash,
    walletFrom: finisher.router,
    walletTo: finisher.wallet,
    amount: parseFloat(receivedDisplay),
    fee: 0,
    token: finisher.token_out.symbol,
    type: 'swap',
    status: 'completed',
    chain_id: finisher.chain_id
  });
  await mongoUserService.updateUserOperationCounter(finisher.phone, 'swap');
  await closeOperation(finisher.phone, ConcurrentOperationsEnum.Swap);
  await sendSwapNotification(
    finisher.phone,
    finisher.token_in.symbol,
    sentDisplay,
    receivedDisplay,
    finisher.token_out.symbol,
    txHash,
    null
  );
}

/** The final outcome stored in a resolved record. */
function storedOutcome(record: IUserOperationReconciliation): FinalOutcome {
  return record.status === 'included'
    ? {
        status: 'included',
        success: Boolean(record.success),
        transactionHash: record.transaction_hash ?? ''
      }
    : { status: 'not_executed', reason: record.reason ?? '' };
}

/**
 * Resolves one claimed userOp and, when its request is gone, runs what the request left to do.
 */
async function reconcileOne(record: IUserOperationReconciliation): Promise<void> {
  let outcome: FinalOutcome;
  if (record.status === 'pending') {
    const resolved = await resolveUserOperationOutcome(record);
    if (resolved.status === 'pending') {
      await UserOperationReconciliation.updateOne(
        { _id: record._id, status: 'pending' },
        {
          $set: {
            lease_until: new Date(),
            ...(resolved.seenByBundler !== null && { seen_by_bundler: resolved.seenByBundler })
          }
        }
      );
      return;
    }
    if (
      !(await finalizeUserOperation(record.user_op_hash, resolved, 'reconciler', !record.finisher))
    ) {
      return;
    }
    Logger.info(
      'reconcilePendingUserOperations',
      `${record.user_op_hash} resolved: ${JSON.stringify(resolved)}`
    );
    outcome = resolved;
  } else {
    outcome = storedOutcome(record);
  }

  if (!record.finisher) return;
  const network = await mongoBlockchainService.getNetworkConfig(record.chain_id);
  const provider = new ethers.providers.JsonRpcProvider(network.rpc, {
    name: network.name,
    chainId: network.chainId
  });
  if (record.finisher.kind === 'transfer') {
    await finishTransfer(record.finisher, outcome, provider);
  } else {
    await finishSwap(record.finisher, outcome, provider);
  }
  await UserOperationReconciliation.updateOne({ _id: record._id }, { $set: { finished: true } });
}

/**
 * Reconciles the userOps whose outcome is unknown and no request is waiting for: those handed over
 * after a timeout, and those left by a restart (their request lease expired). Each one is claimed
 * atomically, so several backend instances can run this at once.
 *
 * @returns How many userOps were examined.
 */
export async function reconcilePendingUserOperations(): Promise<number> {
  // A userOp left pending in this run gets a lease after runStart, so it waits for the next run
  const runStart = new Date();
  let examined = 0;
  while (examined < RECONCILE_BATCH) {
    const record = await UserOperationReconciliation.findOneAndUpdate(
      { lease_until: { $lte: runStart }, $or: [{ status: 'pending' }, { finished: false }] },
      {
        $set: { lease_until: new Date(Date.now() + RECONCILE_CLAIM_MS) },
        $inc: { attempts: 1 }
      },
      { new: true, sort: { lease_until: 1 } }
    );
    if (!record) break;
    examined += 1;
    try {
      await reconcileOne(record);
    } catch (error) {
      Logger.error('reconcilePendingUserOperations', record.user_op_hash, error);
      await UserOperationReconciliation.updateOne(
        { _id: record._id },
        { $set: { last_error: (error as Error).message, lease_until: new Date() } }
      );
    }
  }
  return examined;
}
