import { BigNumber, ethers } from 'ethers';

import type {
  PackedUserOperation,
  RpcUserOperation,
  UserOperation
} from '../types/userOperationType';

/** EntryPoint v0.8 EIP-712 domain (eth-infinitism v0.8.0, core/EntryPoint.sol). */
const ENTRYPOINT_DOMAIN_NAME = 'ERC4337';
const ENTRYPOINT_DOMAIN_VERSION = '1';

/** keccak256 of the EntryPoint v0.8 PackedUserOperation type (UserOperationLib.PACKED_USEROP_TYPEHASH). */
export const PACKED_USEROP_TYPEHASH = ethers.utils.keccak256(
  ethers.utils.toUtf8Bytes(
    'PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)'
  )
);

const EIP712_DOMAIN_TYPEHASH = ethers.utils.keccak256(
  ethers.utils.toUtf8Bytes(
    'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'
  )
);

const MAX_UINT128 = BigNumber.from(2).pow(128).sub(1);

function assertUint128(value: BigNumber, field: string): void {
  if (value.lt(0) || value.gt(MAX_UINT128)) {
    throw new Error(`UserOperation field ${field} does not fit in uint128: ${value.toString()}`);
  }
}

/**
 * Packs two uint128 values into a bytes32 (high || low), as EntryPoint v0.8 does for
 * accountGasLimits (verificationGasLimit || callGasLimit) and gasFees (maxPriorityFeePerGas || maxFeePerGas).
 */
export function packUint128Pair(high: BigNumber, low: BigNumber, field: string): string {
  assertUint128(high, `${field}.high`);
  assertUint128(low, `${field}.low`);
  return ethers.utils.hexZeroPad(high.shl(128).or(low).toHexString(), 32);
}

/**
 * Builds the EntryPoint v0.8 `paymasterAndData` field:
 * paymaster (20) || paymasterVerificationGasLimit (16) || paymasterPostOpGasLimit (16) || paymasterData.
 */
export function buildPaymasterAndData(userOp: UserOperation): string {
  if (!userOp.paymaster) return '0x';
  assertUint128(userOp.paymasterVerificationGasLimit, 'paymasterVerificationGasLimit');
  assertUint128(userOp.paymasterPostOpGasLimit, 'paymasterPostOpGasLimit');
  return ethers.utils.hexConcat([
    userOp.paymaster,
    ethers.utils.hexZeroPad(userOp.paymasterVerificationGasLimit.toHexString(), 16),
    ethers.utils.hexZeroPad(userOp.paymasterPostOpGasLimit.toHexString(), 16),
    userOp.paymasterData
  ]);
}

/**
 * Converts the off-chain UserOperation into the on-chain EntryPoint v0.8 `PackedUserOperation`.
 */
export function packUserOperation(userOp: UserOperation): PackedUserOperation {
  return {
    sender: userOp.sender,
    nonce: userOp.nonce,
    initCode: userOp.initCode,
    callData: userOp.callData,
    accountGasLimits: packUint128Pair(
      userOp.verificationGasLimit,
      userOp.callGasLimit,
      'accountGasLimits'
    ),
    preVerificationGas: userOp.preVerificationGas,
    gasFees: packUint128Pair(userOp.maxPriorityFeePerGas, userOp.maxFeePerGas, 'gasFees'),
    paymasterAndData: buildPaymasterAndData(userOp),
    signature: userOp.signature
  };
}

/**
 * Computes the EntryPoint v0.8 userOpHash: EIP-712 typed-data hash with domain
 * { name: 'ERC4337', version: '1', chainId, verifyingContract: entryPoint }.
 * Equivalent to `EntryPoint.getUserOpHash(PackedUserOperation)` for non-EIP-7702 operations.
 *
 * @param userOp - Off-chain UserOperation (packed internally).
 * @param entryPointAddress - EntryPoint v0.8 address (domain verifyingContract).
 * @param chainId - Chain id (domain chainId).
 * @returns The userOpHash as a hex string.
 */
export function getUserOpHash(
  userOp: UserOperation,
  entryPointAddress: string,
  chainId: number
): string {
  const packed = packUserOperation(userOp);
  const structHash = ethers.utils.keccak256(
    ethers.utils.defaultAbiCoder.encode(
      [
        'bytes32',
        'address',
        'uint256',
        'bytes32',
        'bytes32',
        'bytes32',
        'uint256',
        'bytes32',
        'bytes32'
      ],
      [
        PACKED_USEROP_TYPEHASH,
        packed.sender,
        packed.nonce,
        ethers.utils.keccak256(packed.initCode),
        ethers.utils.keccak256(packed.callData),
        packed.accountGasLimits,
        packed.preVerificationGas,
        packed.gasFees,
        ethers.utils.keccak256(packed.paymasterAndData)
      ]
    )
  );
  const domainSeparator = ethers.utils.keccak256(
    ethers.utils.defaultAbiCoder.encode(
      ['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
      [
        EIP712_DOMAIN_TYPEHASH,
        ethers.utils.keccak256(ethers.utils.toUtf8Bytes(ENTRYPOINT_DOMAIN_NAME)),
        ethers.utils.keccak256(ethers.utils.toUtf8Bytes(ENTRYPOINT_DOMAIN_VERSION)),
        chainId,
        entryPointAddress
      ]
    )
  );
  return ethers.utils.keccak256(
    ethers.utils.solidityPack(
      ['bytes2', 'bytes32', 'bytes32'],
      ['0x1901', domainSeparator, structHash]
    )
  );
}

/**
 * Serializes the UserOperation for the bundler JSON-RPC (EntryPoint v0.8 format).
 * Quantities are canonical hex (no leading zeros). Factory and paymaster fields are only
 * included when used.
 */
export function toRpcUserOperation(userOp: UserOperation): RpcUserOperation {
  const rpc: RpcUserOperation = {
    sender: userOp.sender,
    nonce: ethers.utils.hexValue(userOp.nonce),
    callData: userOp.callData,
    callGasLimit: ethers.utils.hexValue(userOp.callGasLimit),
    verificationGasLimit: ethers.utils.hexValue(userOp.verificationGasLimit),
    preVerificationGas: ethers.utils.hexValue(userOp.preVerificationGas),
    maxFeePerGas: ethers.utils.hexValue(userOp.maxFeePerGas),
    maxPriorityFeePerGas: ethers.utils.hexValue(userOp.maxPriorityFeePerGas),
    signature: userOp.signature
  };
  if (userOp.initCode && userOp.initCode !== '0x') {
    rpc.factory = ethers.utils.hexDataSlice(userOp.initCode, 0, 20);
    rpc.factoryData = ethers.utils.hexDataSlice(userOp.initCode, 20);
  }
  if (userOp.paymaster) {
    rpc.paymaster = userOp.paymaster;
    rpc.paymasterVerificationGasLimit = ethers.utils.hexValue(userOp.paymasterVerificationGasLimit);
    rpc.paymasterPostOpGasLimit = ethers.utils.hexValue(userOp.paymasterPostOpGasLimit);
    rpc.paymasterData = userOp.paymasterData;
  }
  return rpc;
}

/**
 * Rebuilds the off-chain UserOperation from its JSON-RPC form (inverse of toRpcUserOperation).
 * Used to verify that the operation actually sent is the one that was signed.
 */
export function fromRpcUserOperation(rpc: RpcUserOperation): UserOperation {
  return {
    sender: rpc.sender,
    nonce: BigNumber.from(rpc.nonce),
    initCode: rpc.factory ? ethers.utils.hexConcat([rpc.factory, rpc.factoryData ?? '0x']) : '0x',
    callData: rpc.callData,
    callGasLimit: BigNumber.from(rpc.callGasLimit),
    verificationGasLimit: BigNumber.from(rpc.verificationGasLimit),
    preVerificationGas: BigNumber.from(rpc.preVerificationGas),
    maxFeePerGas: BigNumber.from(rpc.maxFeePerGas),
    maxPriorityFeePerGas: BigNumber.from(rpc.maxPriorityFeePerGas),
    paymaster: rpc.paymaster ?? null,
    paymasterVerificationGasLimit: BigNumber.from(rpc.paymasterVerificationGasLimit ?? 0),
    paymasterPostOpGasLimit: BigNumber.from(rpc.paymasterPostOpGasLimit ?? 0),
    paymasterData: rpc.paymasterData ?? '0x',
    signature: rpc.signature
  };
}

/**
 * Throws if the serialized operation does not hash to the same userOpHash as the signed one
 * (guards against sending fields different from the signed fields).
 */
export function assertSentMatchesSigned(
  signed: UserOperation,
  sent: RpcUserOperation,
  entryPointAddress: string,
  chainId: number
): void {
  const signedHash = getUserOpHash(signed, entryPointAddress, chainId);
  const sentHash = getUserOpHash(fromRpcUserOperation(sent), entryPointAddress, chainId);
  if (signedHash !== sentHash || signed.signature !== sent.signature) {
    throw new Error(
      `UserOperation sent differs from the signed one (signed ${signedHash}, sent ${sentHash})`
    );
  }
}
