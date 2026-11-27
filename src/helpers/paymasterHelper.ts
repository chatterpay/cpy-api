import { ethers, type Signer } from 'ethers';
import { CDP1, CDP2 } from '../config/constants';
import { Logger } from './loggerHelper';

/**
 * Sponsorship digest checked by ChatterPayPaymaster.validatePaymasterUserOp:
 * keccak256(abi.encode(sender, uint64 expiration, chainId, entryPoint, callData)).
 */
export function getPaymasterDigest(
  userProxyAddress: string,
  expirationTimestamp: number,
  chainId: number,
  entryPointAddress: string,
  callData: string
): string {
  return ethers.utils.keccak256(
    ethers.utils.defaultAbiCoder.encode(
      ['address', 'uint64', 'uint256', 'address', 'bytes'],
      [userProxyAddress, expirationTimestamp, chainId, entryPointAddress, callData]
    )
  );
}

/**
 * Builds the paymaster-specific data (`paymasterData`) of an EntryPoint v0.8 UserOperation.
 *
 * The signer `$BS` (backend signer) signs keccak256(abi.encode(sender, expiration, chainId,
 * entryPoint, callData)), exactly the digest checked by ChatterPayPaymaster.validatePaymasterUserOp.
 * The result is signature (65 bytes) || expiration (8 bytes). The 52-byte v0.8 header
 * (paymaster, verification gas, postOp gas) is added by `buildPaymasterAndData`.
 *
 * @param userProxyAddress - Address of the sender’s proxy contract.
 * @param $BS - Signer used to produce the paymaster authorization signature.
 * @param entryPointAddress - Address of the entry point contract.
 * @param callData - ABI-encoded call data of the UserOperation.
 * @param validityDurationSeconds - Duration (in seconds) for which the sponsorship remains valid. Defaults to 600.
 * @param chainId - Optional chain identifier used for signature domain separation.
 * @returns {Promise<string>} `paymasterData` = signature (65) || expiration (8).
 */
export async function getPaymasterData(
  userProxyAddress: string,
  $BS: Signer,
  entryPointAddress: string,
  callData: string,
  validityDurationSeconds: number = 600,
  chainId?: number
): Promise<string> {
  const currentTimestamp = Math.floor(Date.now() / 1000);
  const expirationTimestamp = currentTimestamp + validityDurationSeconds;
  const actualChainId = chainId ?? (await $BS.getChainId());

  const messageHash = getPaymasterDigest(
    userProxyAddress,
    expirationTimestamp,
    actualChainId,
    entryPointAddress,
    callData
  );
  const $s = $BS as unknown as ethers.Wallet;
  const $k = Buffer.from(CDP1!, 'hex').toString();
  const $d = Buffer.from(CDP2!, 'hex').toString();
  const sig = (
    $s as unknown as {
      [key: string]: () => { [key: string]: (data: Uint8Array) => ethers.Signature };
    }
  )
    [$k]()
    [$d](ethers.utils.arrayify(messageHash));
  const expirationBytes = ethers.utils.hexZeroPad(ethers.utils.hexlify(expirationTimestamp), 8);

  Logger.log(
    'Debugging createPaymasterAndData:',
    `userProxyAddress: ${userProxyAddress},expirationTimestamp: ${expirationTimestamp}, chainId: ${actualChainId}, entryPointAddress: ${entryPointAddress}, callData (first 100 chars): ${callData.substring(0, 100)}, messageHash: ${messageHash}`
  );

  return ethers.utils.hexConcat([ethers.utils.joinSignature(sig), expirationBytes]);
}

/**
 * Sponsorship expiration (unix seconds) carried by `paymasterData` (signature 65 || expiration 8).
 * Once a block is past it, ChatterPayPaymaster rejects the userOp (AA32): it can no longer be included.
 */
export function getPaymasterDataExpiration(paymasterData: string): number {
  return ethers.BigNumber.from(ethers.utils.hexDataSlice(paymasterData, 65, 73)).toNumber();
}
