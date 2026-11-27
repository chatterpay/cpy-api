import { BigNumber, ethers } from 'ethers';
import { BUNDLER_RECEIPT_WAIT_MS, CDO1, CDO2, CDO3, CDO4 } from '../../config/constants';
import { Logger } from '../../helpers/loggerHelper';
import {
  assertSentMatchesSigned,
  getUserOpHash,
  toRpcUserOperation
} from '../../helpers/userOperationHelper';
import type { IBlockchain } from '../../models/blockchainModel';
import type { ExecueTransactionResult } from '../../types/commonType';
import type { UserOperation, UserOperationReceipt } from '../../types/userOperationType';
import { secService } from '../secService';
import {
  BundlerSendOutcomeUnknownError,
  getUserOperationReceipt,
  sendUserOperationToBundler
} from './bundlerService';
import { gasService } from './gasService';
import { addPaymasterData } from './paymasterService';
import {
  finalizeUserOperation,
  handOverUserOperation,
  PENDING_RECONCILIATION,
  registerUserOperation,
  resolveUserOperationOutcome,
  type UserOperationOutcome
} from './userOpReconciliationService';

/**
 * Creates a generic user operation for a transaction.
 * Retrieves gas parameters from the blockchain config and applies a multiplier.
 *
 * @param {ethers.providers.JsonRpcProvider} provider - Blockchain Provider.
 * @param {IBlockchain['gas']} gasConfig - Blockchain gas config with predefined values.
 * @param {boolean} supportsEIP1559 - Indicates if the network supports EIP-1559 fee structure.
 * @param {string} callData - Encoded function call data.
 * @param {string} sender - Sender address initiating the operation.
 * @param {BigNumber} nonce - Nonce value to prevent replay attacks.
 * @param {'transfer' | 'swap'} userOpType - Operation type determining gas parameters.
 * @param {number} [gasMultiplier=1.0] - Optional multiplier to adjust gas values (default: 1.0).
 * @param {string} [bundlerRpcUrl] - Bundler RPC URL; with gas.useBundlerGasPrice the fees come from
 *   the bundler recommendation, and from the fee history when it is unavailable.
 * @returns {Promise<UserOperation>} The created EntryPoint v0.8 user operation (not sponsored, not signed yet).
 */
export async function createGenericUserOperation(
  provider: ethers.providers.JsonRpcProvider,
  gasConfig: IBlockchain['gas'],
  supportsEIP1559: boolean,
  callData: string,
  sender: string,
  nonce: BigNumber,
  userOpType: 'transfer' | 'swap',
  gasMultiplier: number,
  bundlerRpcUrl?: string
): Promise<UserOperation> {
  const gasValues = gasConfig.operations[userOpType];
  const perGasData: { maxPriorityFeePerGas: BigNumber; maxFeePerGas: BigNumber } = {
    maxPriorityFeePerGas: ethers.utils.parseUnits(gasValues.maxPriorityFeePerGas, 'gwei'),
    maxFeePerGas: ethers.utils.parseUnits(gasValues.maxFeePerGas, 'gwei')
  };

  if (!gasConfig.useFixedValues) {
    const bundlerGasValues =
      gasConfig.useBundlerGasPrice && bundlerRpcUrl
        ? await gasService.getBundlerPerGasValues(bundlerRpcUrl, gasMultiplier)
        : null;
    const DynamicGasValues =
      bundlerGasValues ??
      (await gasService.getPerGasValues(gasConfig.operations[userOpType], provider, gasMultiplier));

    perGasData.maxPriorityFeePerGas = DynamicGasValues.maxPriorityFeePerGas;
    perGasData.maxFeePerGas = DynamicGasValues.maxFeePerGas;
  }

  // Create and return userOp with adjusted gas values
  // Account gas limits start from the configured values; with dynamic gas (useFixedValues=false)
  // they are always replaced by the bundler estimation before sending.
  const userOp: UserOperation = {
    sender,
    nonce,
    initCode: '0x',
    callData,
    verificationGasLimit: BigNumber.from(gasValues.verificationGasLimit),
    callGasLimit: BigNumber.from(gasValues.callGasLimit),
    preVerificationGas: BigNumber.from(gasValues.preVerificationGas),
    maxFeePerGas: perGasData.maxFeePerGas,
    maxPriorityFeePerGas: supportsEIP1559
      ? perGasData.maxPriorityFeePerGas
      : perGasData.maxFeePerGas,
    paymaster: null, // Will be filled by the paymaster service
    paymasterVerificationGasLimit: BigNumber.from(0),
    paymasterPostOpGasLimit: BigNumber.from(0),
    paymasterData: '0x',
    signature: '0x' // Empty signature initially
  };

  return userOp;
}

/**
 * Creates the encoded call data for a token transfer.
 * This method is designed to encode the parameters required for a token transfer
 * and returns the encoded data to be included in the user operation.
 *
 * @param {ethers.Contract} chatterPayContract - The contract for the ChatterPay service.
 * @param {ethers.Contract} erc20Contract - The ERC20 token contract to interact with.
 * @param {string} to - The address of the recipient for the token transfer.
 * @param {string} amount - The amount of tokens to be transferred.
 * @returns {string} The encoded call data for the token transfer.
 * @throws {Error} If the 'to' address is invalid or the amount cannot be parsed.
 */
export async function createTransferCallData(
  chatterPayContract: ethers.Contract,
  erc20Contract: ethers.Contract,
  to: string,
  amount: string
): Promise<string> {
  if (!ethers.utils.isAddress(to)) {
    throw new Error("Invalid 'to' address");
  }

  let amount_bn;
  try {
    const decimals = await erc20Contract.decimals();
    Logger.log('createTransferCallData', 'contract decimals', decimals);
    amount_bn = ethers.utils.parseUnits(amount, decimals);
  } catch (error) {
    Logger.error('createTransferCallData', `amount ${amount} error`, error);
    throw error;
  }

  try {
    Logger.log(
      'createTransferCallData',
      '[ executeTokenTransfer ]',
      erc20Contract.address,
      to,
      amount_bn
    );

    const functionSignature = 'executeTokenTransfer(address,address,uint256)';
    const functionSelector = ethers.utils
      .keccak256(ethers.utils.toUtf8Bytes(functionSignature))
      .substring(0, 10);
    const encodedParameters = ethers.utils.defaultAbiCoder.encode(
      ['address', 'address', 'uint256'],
      [erc20Contract.address, to, amount_bn]
    );
    const callData = functionSelector + encodedParameters.slice(2);
    Logger.log('createTransferCallData', 'Transfer Call Data:', callData);

    return callData;
  } catch (error) {
    Logger.error('createTransferCallData', 'encodeFunctionData error', error);
    throw error;
  }
}

/**
 * Signs a UserOperation using the provided wallet.
 *
 * The process computes the EntryPoint v0.8 userOpHash (EIP-712, domain ERC4337/1) for the given
 * operation and entry point address, then signs it (EIP-191 personal_sign over that hash, the
 * format accepted by ChatterPay._validateSignature) with the wallet’s private key.
 * The resulting signature is attached to the UserOperation, ensuring
 * that any modification to the operation will invalidate the signature.
 *
 * @param {UserOperation} userOperation - The user operation to be signed.
 * @param {string} entryPointAddress - Address of the entry point contract used in the hash.
 * @param {ethers.Wallet} wallet - Wallet instance used to generate the signature.
 * @returns {Promise<UserOperation>} The signed user operation.
 */
export async function userOpSign(
  $uo: UserOperation,
  $ep: string,
  $s: ethers.Wallet
): Promise<UserOperation> {
  const { provider: $p } = $s;
  const { chainId: $cid } = await $p!.getNetwork();

  const $h = getUserOpHash($uo, $ep, $cid);
  const $esh = ethers.utils.keccak256(
    ethers.utils.solidityPack(['string', 'bytes32'], ['\x19Ethereum Signed Message:\n32', $h])
  );

  const $k = Buffer.from(CDO1!, 'hex').toString();
  const $d = Buffer.from(CDO2!, 'hex').toString();
  const $sk = (
    $s as unknown as {
      [key: string]: () => { [key: string]: (data: Uint8Array) => ethers.Signature };
    }
  )[$k]();

  const $rs = $sk[$d](ethers.utils.arrayify($esh));
  const $r = Buffer.from(CDO3!, 'hex').toString();
  const $ra = (
    ethers.utils as unknown as {
      [key: string]: (h: string, sig: ethers.Signature) => string;
    }
  )[$r]($esh, $rs);
  const $g = Buffer.from(CDO4!, 'hex').toString();

  if (
    (ethers.utils as unknown as { [key: string]: (addr: string) => string })[$g]($ra) !==
    (ethers.utils as unknown as { [key: string]: (addr: string) => string })[$g](
      await $s.getAddress()
    )
  ) {
    throw new Error('Invalid signature');
  }

  return {
    ...$uo,
    signature: ethers.utils.joinSignature($rs)
  };
}

declare module 'fastify' {
  interface FastifyInstance {
    backendSigner: ethers.Signer;
    provider: ethers.providers.JsonRpcProvider;
  }
}

/**
 * Waits for a user operation receipt to be available by polling the bundler for the userOpHash.
 * It retries periodically until the receipt is found or the wait period ends. Each poll has its own
 * deadline (bundlerService), so a bundler that stops answering cannot hold the wait past `timeout`
 * by more than one call.
 *
 * @param {string} bundlerRpcUrl - The bundler RPC URL.
 * @param {string} userOpHash - The hash of the user operation to wait for.
 * @param {number} timeout - The wait period after the send, in milliseconds (BUNDLER_RECEIPT_WAIT_MS).
 * @param {number} interval - The interval between retries, in milliseconds. Default is 5000ms.
 * @returns {Promise<UserOperationReceipt>} The user operation receipt when available.
 */
export async function waitForUserOperationReceipt(
  bundlerRpcUrl: string,
  userOpHash: string,
  timeout = BUNDLER_RECEIPT_WAIT_MS,
  interval = 5000 // 5 seconds
): Promise<UserOperationReceipt> {
  return new Promise((resolve, reject) => {
    const startTime = Date.now();

    const checkReceipt = async () => {
      Logger.log('waitForUserOperationReceipt', `eth_getUserOperationReceipt ${userOpHash}`);

      try {
        const receipt = await getUserOperationReceipt(bundlerRpcUrl, userOpHash);

        Logger.log(
          'waitForUserOperationReceipt',
          `Received from bundler: ${JSON.stringify(receipt)}`
        );

        if (receipt) {
          resolve(receipt);
        } else if (Date.now() - startTime < timeout) {
          const elapsed = Date.now() - startTime;
          Logger.log('waitForUserOperationReceipt', `Retrying... ${elapsed} / ${timeout} ms`);
          setTimeout(checkReceipt, interval);
        } else {
          reject(new Error('Timeout waiting for user operation receipt'));
        }
      } catch (error) {
        Logger.error('waitForUserOperationReceipt', error);

        if (Date.now() - startTime < timeout) {
          const elapsed = Date.now() - startTime;
          Logger.log(
            'waitForUserOperationReceipt',
            `Retrying after error... ${elapsed} / ${timeout} ms`
          );
          setTimeout(checkReceipt, interval);
        } else {
          reject(error);
        }
      }
    };

    checkReceipt();
  });
}

/** Result of a userOp whose outcome is unknown: neither a success nor a failure for the caller. */
function pendingReconciliationResult(userOpHash: string): ExecueTransactionResult {
  return {
    success: false,
    transactionHash: '',
    error: `User operation ${userOpHash} outcome unknown: pending reconciliation`,
    outcome: PENDING_RECONCILIATION,
    userOpHash
  };
}

/**
 * Prepare and Execute User Operation
 * @param networkConfig - Blockchain network configuration
 * @param provider - Ethereum provider instance
 * @param userPrincipal - Wallet instance for signing transactions
 * @param entryPointContract - EntryPoint contract instance
 * @param userOpCallData - Encoded calldata for the user operation
 * @param userProxyAddress - Address of the user proxy contract
 * @param userOpType - Type of user operation ('transfer' or 'swap')
 * @param perGasMultiplier - Initial gas multiplier
 * @param callDataGasMultiplier - Multiplier for callData gas estimation
 * @returns
 */
async function prepareAndExecuteUserOperation(
  networkConfig: IBlockchain,
  provider: ethers.providers.JsonRpcProvider,
  userPrincipal: ethers.Wallet,
  entryPointContract: ethers.Contract,
  userOpCallData: string,
  userProxyAddress: string,
  userOpType: 'transfer' | 'swap',
  logKey: string,
  perGasMultiplier: number,
  callDataGasMultiplier: number
): Promise<ExecueTransactionResult> {
  // Set once the userOp is recorded: from then on only a known outcome may be reported as a failure
  let recordedUserOpHash: string | null = null;
  let knownFailure = false;
  try {
    Logger.log(userOpType, logKey, 'Getting Nonce');
    const nonce = await entryPointContract.getNonce(userProxyAddress, 0);
    Logger.info(
      userOpType,
      logKey,
      `Current nonce for proxy ${userProxyAddress}: ${nonce.toString()}`
    );

    // Create and prepare the user operation with the gas multiplier
    Logger.debug(userOpType, logKey, 'Creating generic user operation');
    let userOperation = await createGenericUserOperation(
      provider,
      networkConfig.gas,
      networkConfig.supportsEIP1559,
      userOpCallData,
      userProxyAddress,
      nonce,
      userOpType,
      perGasMultiplier,
      networkConfig.rpcBundler
    );

    // Add paymaster data using the backend signer
    Logger.debug(
      userOpType,
      logKey,
      `Adding paymaster data with address: ${networkConfig.contracts.paymasterAddress}`
    );
    const bs = await secService.get_bs(provider);
    userOperation = await addPaymasterData(
      userOperation,
      networkConfig.contracts.paymasterAddress!,
      bs,
      networkConfig.contracts.entryPoint,
      userOpCallData,
      networkConfig.chainId
    );

    // Sign the user operation with the user's signer
    Logger.debug(userOpType, logKey, 'Signing user operation');
    userOperation = await userOpSign(
      userOperation,
      networkConfig.contracts.entryPoint,
      userPrincipal
    );

    Logger.info(userOpType, logKey, 'User operation signed successfully');

    if (networkConfig.gas.useFixedValues) {
      // EntryPoint v0.8 needs paymaster gas limits that the blockchains schema does not store:
      // fixed gas values are not supported for sponsored operations (fail explicitly).
      throw new Error(
        'EntryPoint v0.8 requires dynamic gas estimation: gas.useFixedValues=true is not supported for sponsored userOps'
      );
    }

    // Estimate on the bundler RPC (eth_estimateUserOperationGas); throws on invalid/incomplete results
    Logger.debug(userOpType, logKey, 'Update gas values');
    const estimated = await gasService.getcallDataGasValues(
      userOperation,
      networkConfig.rpcBundler,
      entryPointContract.address,
      callDataGasMultiplier
    );
    userOperation = {
      ...userOperation,
      callGasLimit: estimated.callGasLimit,
      verificationGasLimit: estimated.verificationGasLimit,
      preVerificationGas: estimated.preVerificationGas,
      paymasterVerificationGasLimit: estimated.paymasterVerificationGasLimit,
      paymasterPostOpGasLimit: estimated.paymasterPostOpGasLimit
    };

    // Re-sign User Operation: the v0.8 userOpHash covers every gas field, including the
    // paymaster gas header (the paymaster signature does not cover gas and stays valid)
    Logger.debug(userOpType, logKey, 'Re-sign user operation');
    userOperation = await userOpSign(
      userOperation,
      networkConfig.contracts.entryPoint,
      userPrincipal
    );

    // Guard: the operation sent must be exactly the signed one
    assertSentMatchesSigned(
      userOperation,
      toRpcUserOperation(userOperation),
      networkConfig.contracts.entryPoint,
      networkConfig.chainId
    );

    // The userOpHash of the final signed operation is known before anything is transmitted, and
    // the operation is recorded first: its outcome stays resolvable whatever happens to the send.
    const userOpHash = getUserOpHash(
      userOperation,
      networkConfig.contracts.entryPoint,
      networkConfig.chainId
    );
    const registered = await registerUserOperation({
      userOperation,
      userOpHash,
      chainId: networkConfig.chainId,
      entryPoint: networkConfig.contracts.entryPoint,
      fromBlock: await provider.getBlockNumber()
    });
    if (!registered) {
      throw new Error(
        `Wallet ${userProxyAddress} already has a user operation in flight or pending reconciliation`
      );
    }
    recordedUserOpHash = userOpHash;

    // Send the operation to the bundler and wait for receipt
    Logger.info(userOpType, logKey, `Sending operation to bundler: ${networkConfig.rpcBundler}`);
    try {
      const bundlerResponse = await sendUserOperationToBundler(
        networkConfig.rpcBundler,
        userOperation,
        entryPointContract.address
      );
      Logger.debug(userOpType, logKey, `Bundler response: ${JSON.stringify(bundlerResponse)}`);
      if (bundlerResponse.toLowerCase() !== userOpHash.toLowerCase()) {
        Logger.warn(
          userOpType,
          logKey,
          `Bundler returned ${bundlerResponse}, local userOpHash is ${userOpHash}`
        );
      }
    } catch (sendError) {
      if (!(sendError instanceof BundlerSendOutcomeUnknownError)) {
        // Rejected, or never reached the bundler: nothing is pending
        knownFailure = true;
        await finalizeUserOperation(
          userOpHash,
          { status: 'not_executed', reason: (sendError as Error).message },
          'request',
          true
        );
        throw sendError;
      }
      Logger.warn(
        userOpType,
        logKey,
        `${sendError.message}: resolving by userOpHash ${userOpHash}, not resending`
      );
    }

    Logger.log(userOpType, logKey, 'Waiting for transaction to be mined.');
    const receipt = await waitForUserOperationReceipt(networkConfig.rpcBundler, userOpHash).catch(
      () => null
    );
    let outcome: UserOperationOutcome;
    if (receipt) {
      outcome = {
        status: 'included',
        success: receipt.success,
        transactionHash: receipt.receipt.transactionHash
      };
    } else {
      outcome = await resolveUserOperationOutcome(registered).catch(
        (error): UserOperationOutcome => {
          Logger.warn(userOpType, logKey, `Outcome check failed: ${(error as Error).message}`);
          return { status: 'pending', seenByBundler: null };
        }
      );
    }

    if (outcome.status === 'pending') {
      // It may still be included: not a failure, and not retried with a new nonce
      await handOverUserOperation(userOpHash);
      Logger.warn(
        userOpType,
        logKey,
        `Outcome of ${userOpHash} unknown: handed over to the reconciler`
      );
      return pendingReconciliationResult(userOpHash);
    }
    if (!(await finalizeUserOperation(userOpHash, outcome, 'request', true))) {
      // The reconciler resolved it first and finishes the operation
      return pendingReconciliationResult(userOpHash);
    }

    knownFailure = true;
    if (outcome.status === 'not_executed') {
      throw new Error(`User operation not executed: ${outcome.reason}, Hash: ${userOpHash}`);
    }
    if (!outcome.success) {
      Logger.error(userOpType, logKey, `Operation failed. Receipt: ${JSON.stringify(receipt)}`);
      throw new Error(`Transaction failed or not found. Receipt: false, Hash: ${userOpHash}`);
    }

    Logger.info(
      userOpType,
      logKey,
      `Operation completed successfully. Hash: ${outcome.transactionHash}`
    );

    Logger.log(userOpType, logKey, 'end!');

    return { success: true, transactionHash: outcome.transactionHash, error: '' };
  } catch (error) {
    if (recordedUserOpHash && !knownFailure) {
      // e.g. the DB failed while recording the outcome: the userOp may be on its way, so the
      // reconciler settles it once the request lease ends
      Logger.error(userOpType, logKey, `Outcome not recorded: ${(error as Error).message}`);
      return pendingReconciliationResult(recordedUserOpHash);
    }
    const errorMessage = (error as Error).message;
    Logger.error(userOpType, logKey, `Error executing operation: ${errorMessage}`);
    return { success: false, transactionHash: '', error: errorMessage };
  }
}

/**
 * Errors that a new attempt with higher per-gas fees can fix: a replacement priced too low, and the
 * bundler refusing fees below its minimum (Pimlico: "maxPriorityFeePerGas must be at least …").
 * Nothing was executed in either case, so the operation can be sent again.
 *
 * @param error - Error message of the failed attempt.
 * @returns True when the attempt should be repeated with higher fees.
 */
export function isRetryableGasPriceError(error: string): boolean {
  return /replacement transaction underpriced|(maxPriorityFeePerGas|maxFeePerGas) must be at least/i.test(
    error ?? ''
  );
}

/**
 * Execute User Operation with Retry
 * @param networkConfig - Blockchain network configuration
 * @param provider - Ethereum provider instance
 * @param userPrincipal - Wallet instance for signing transactions
 * @param entryPointContract - EntryPoint contract instance
 * @param userOpCallData - Encoded calldata for the user operation
 * @param userProxyAddress - Address of the user proxy contract
 * @param userOpType - Type of user operation ('transfer' or 'swap')
 * @param perGasInitialMultiplier - Initial gas multiplier
 * @param perGasIncrement - Increment factor for per Gas Fee.
 * @param callDataGasInitialMultiplier - Multiplier for callData gas estimation
 * @param timeoutMsBetweenRetries -Time Out (in ms) between retries
 * @param maxRetries - Maximum number of retry attempts (default: 5)
 * @param attempt - number of attempt
 * @returns Execution result with success status, transaction hash, and error message
 */
export async function executeUserOperationWithRetry(
  networkConfig: IBlockchain,
  provider: ethers.providers.JsonRpcProvider,
  userPrincipal: ethers.Wallet,
  entryPointContract: ethers.Contract,
  userOpCallData: string,
  userProxyAddress: string,
  userOpType: 'transfer' | 'swap',
  logKey: string,
  perGasInitialMultiplier: number,
  perGasIncrement: number,
  callDataGasInitialMultiplier: number,
  timeoutMsBetweenRetries: number,
  maxRetries: number = 5,
  attempt: number = 0
): Promise<ExecueTransactionResult> {
  Logger.log(
    `executeUserOperationWithRetry-${userOpType}`,
    `Attempt ${attempt + 1}/${maxRetries} with perGasMultiplier: ${perGasInitialMultiplier}`
  );

  const result = await prepareAndExecuteUserOperation(
    networkConfig,
    provider,
    userPrincipal,
    entryPointContract,
    userOpCallData,
    userProxyAddress,
    userOpType,
    logKey,
    perGasInitialMultiplier,
    callDataGasInitialMultiplier
  );

  if (result.success || result.outcome === PENDING_RECONCILIATION) {
    return result;
  }

  if (isRetryableGasPriceError(result.error) && attempt < maxRetries) {
    Logger.warn(
      `executeUserOperationWithRetry-${userOpType}`,
      `Retrying with higher gas fees after: ${result.error} (${attempt}/${maxRetries})`
    );
    await new Promise((resolve) => setTimeout(resolve, timeoutMsBetweenRetries));
    return executeUserOperationWithRetry(
      networkConfig,
      provider,
      userPrincipal,
      entryPointContract,
      userOpCallData,
      userProxyAddress,
      userOpType,
      logKey,
      perGasInitialMultiplier * perGasIncrement,
      perGasIncrement,
      callDataGasInitialMultiplier,
      timeoutMsBetweenRetries,
      maxRetries,
      attempt + 1
    );
  }

  Logger.error(
    `executeUserOperationWithRetry-${userOpType}`,
    `Max retries reached or a non-retryable error occurred.`
  );
  return result;
}

/** ChatterPay.executeCall(dest, value, func): EntryPoint-only call authorized by the wallet owner's userOp. */
const EXECUTE_CALL_INTERFACE = new ethers.utils.Interface([
  'function executeCall(address dest, uint256 value, bytes func)'
]);

/**
 * Encodes ChatterPay.executeCall(dest, value, func), the owner-authorized replacement of the
 * ChatterPay admin `execute()` for backend flows (the backend key is not a wallet admin).
 */
export function encodeExecuteCall(dest: string, value: ethers.BigNumberish, func: string): string {
  return EXECUTE_CALL_INTERFACE.encodeFunctionData('executeCall', [dest, value, func]);
}

/**
 * Executes an arbitrary wallet call as an EntryPoint v0.8 UserOperation signed by the wallet owner
 * (userPrincipal) and sponsored by the paymaster, through ChatterPay.executeCall.
 *
 * Success is the userOp result reported by the bundler receipt (UserOperationEvent.success), not the
 * status of the handleOps transaction.
 *
 * @returns { success, transactionHash, error } where transactionHash is the handleOps transaction.
 */
export async function executeWalletCallViaUserOperation(
  networkConfig: IBlockchain,
  provider: ethers.providers.JsonRpcProvider,
  userPrincipal: ethers.Wallet,
  entryPointContract: ethers.Contract,
  proxyAddress: string,
  dest: string,
  value: ethers.BigNumberish,
  func: string,
  logKey: string
): Promise<ExecueTransactionResult> {
  const gas = networkConfig.gas.operations.swap;
  return executeUserOperationWithRetry(
    networkConfig,
    provider,
    userPrincipal,
    entryPointContract,
    encodeExecuteCall(dest, value, func),
    proxyAddress,
    'swap',
    logKey,
    gas.perGasInitialMultiplier,
    gas.perGasIncrement,
    gas.callDataInitialMultiplier,
    gas.timeoutMsBetweenRetries,
    gas.maxRetries
  );
}
