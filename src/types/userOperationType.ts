import type { BigNumber } from 'ethers';

/**
 * Off-chain ERC-4337 UserOperation for EntryPoint v0.8 (unpacked fields).
 *
 * This is the shape the backend builds, signs and sends through the bundler JSON-RPC
 * (eth_estimateUserOperationGas / eth_sendUserOperation). It is NOT the Solidity struct:
 * use `packUserOperation` (userOperationHelper) to obtain the on-chain `PackedUserOperation`.
 *
 * sender: The account initiating the operation.
 * nonce: Anti-replay parameter (EntryPoint key 0).
 * initCode: Factory address + factory calldata, or '0x' when the account is already deployed.
 * callData: Encoded data passed to the account during execution.
 * callGasLimit / verificationGasLimit: Account gas limits (packed into accountGasLimits on-chain).
 * preVerificationGas: Gas paid to compensate the bundler for pre-verification and calldata.
 * maxFeePerGas / maxPriorityFeePerGas: EIP-1559 fees (packed into gasFees on-chain).
 * paymaster: Paymaster address, or null for self-sponsored operations.
 * paymasterVerificationGasLimit / paymasterPostOpGasLimit: Paymaster gas limits (paymasterAndData header).
 * paymasterData: Paymaster-specific data appended after the 52-byte header.
 * signature: Owner signature over the EntryPoint v0.8 userOpHash.
 */
export interface UserOperation {
  sender: string;
  nonce: BigNumber;
  initCode: string;
  callData: string;
  callGasLimit: BigNumber;
  verificationGasLimit: BigNumber;
  preVerificationGas: BigNumber;
  maxFeePerGas: BigNumber;
  maxPriorityFeePerGas: BigNumber;
  paymaster: string | null;
  paymasterVerificationGasLimit: BigNumber;
  paymasterPostOpGasLimit: BigNumber;
  paymasterData: string;
  signature: string;
}

/**
 * On-chain `PackedUserOperation` struct of EntryPoint v0.8 (eth-infinitism v0.8.0).
 *
 * accountGasLimits: bytes32 = verificationGasLimit (uint128) || callGasLimit (uint128).
 * gasFees: bytes32 = maxPriorityFeePerGas (uint128) || maxFeePerGas (uint128).
 * paymasterAndData: paymaster (20) || paymasterVerificationGasLimit (16) || paymasterPostOpGasLimit (16) || paymasterData.
 */
export interface PackedUserOperation {
  sender: string;
  nonce: BigNumber;
  initCode: string;
  callData: string;
  accountGasLimits: string;
  preVerificationGas: BigNumber;
  gasFees: string;
  paymasterAndData: string;
  signature: string;
}

/**
 * JSON-RPC representation of an EntryPoint v0.8 UserOperation (hex quantities).
 * Optional factory and paymaster fields are omitted when not used.
 */
export type RpcUserOperation = {
  sender: string;
  nonce: string;
  factory?: string;
  factoryData?: string;
  callData: string;
  callGasLimit: string;
  verificationGasLimit: string;
  preVerificationGas: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  paymaster?: string;
  paymasterVerificationGasLimit?: string;
  paymasterPostOpGasLimit?: string;
  paymasterData?: string;
  signature: string;
};

export interface UserOperationReceiptData {
  transactionHash: string;
  transactionIndex: string;
  blockHash: string;
  blockNumber: string;
  from: string;
  to: string;
  cumulativeGasUsed: string;
  gasUsed: string;
  contractAddress: string | null;
  logs: Array<{
    address: string;
    topics: string[];
    data: string;
  }>;
  logsBloom: string;
  status: string;
}

export interface UserOperationReceipt {
  userOpHash: string;
  entryPoint: string;
  sender: string;
  nonce: string;
  paymaster: string;
  actualGasCost: string;
  actualGasUsed: string;
  success: boolean;
  reason: string;
  logs: Array<{
    address: string;
    topics: string[];
    data: string;
  }>;
  receipt: UserOperationReceiptData;
}
