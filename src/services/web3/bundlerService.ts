import axios, { type AxiosResponse } from 'axios';
import { BUNDLER_RPC_TIMEOUT_MS, BUNDLER_SEND_TIMEOUT_MS } from '../../config/constants';
import { Logger } from '../../helpers/loggerHelper';
import { toRpcUserOperation } from '../../helpers/userOperationHelper';
import { rpcProviders } from '../../types/commonType';
import type {
  RpcUserOperation,
  UserOperation,
  UserOperationReceipt
} from '../../types/userOperationType';
import { wrapRpc } from './rpc/rpcService';

/**
 * eth_sendUserOperation ended without telling whether the bundler received the userOp: a deadline,
 * a dropped connection or a reply that is neither a result nor a JSON-RPC error. The userOp may still
 * be included, so this is not a failure: it is resolved by userOpHash.
 */
export class BundlerSendOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundlerSendOutcomeUnknownError';
  }
}

/** Connection errors raised before the request reached the bundler: nothing was sent. */
const NOT_SENT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/**
 * Posts one JSON-RPC call to the bundler through the bundler queue, with a hard deadline.
 * axios' own `timeout` is a socket inactivity timer; the abort signal bounds the whole call.
 */
async function postToBundler(
  bundlerRpcUrl: string,
  payload: { jsonrpc: string; method: string; params: unknown[]; id: number },
  timeoutMs: number
): Promise<AxiosResponse> {
  return wrapRpc<AxiosResponse>(
    {
      fn: async () =>
        axios.post(bundlerRpcUrl, payload, {
          headers: {
            'Content-Type': 'application/json'
          },
          timeout: timeoutMs,
          signal: AbortSignal.timeout(timeoutMs)
        }),
      name: 'axios.post',
      args: [bundlerRpcUrl, payload.method]
    },
    rpcProviders.PIMLICO
  );
}

/**
 * Sends a user operation to the bundler.
 *
 * @param bundlerRpcUrl - The URL of the rpc.
 * @param userOperation - The EntryPoint v0.8 user operation to send (serialized to the v0.8 JSON-RPC format).
 * @param entryPointAddress - The address of the EntryPoint contract.
 * @returns The bundler's response.
 * @throws Error when the bundler rejects the userOp or the request never reached it (nothing is
 * pending); BundlerSendOutcomeUnknownError when it may have received it.
 */
export async function sendUserOperationToBundler(
  bundlerRpcUrl: string,
  userOperation: UserOperation,
  entryPointAddress: string
): Promise<string> {
  try {
    const serializedUserOp: RpcUserOperation = toRpcUserOperation(userOperation);
    const payload = {
      jsonrpc: '2.0',
      method: 'eth_sendUserOperation',
      params: [serializedUserOp, entryPointAddress],
      id: Date.now()
    };
    Logger.log(
      'sendUserOperationToBundler',
      `payload: ${JSON.stringify(payload)}, bundlerRpcUrl: ${bundlerRpcUrl}`
    );

    let response: AxiosResponse;
    try {
      response = await postToBundler(bundlerRpcUrl, payload, BUNDLER_SEND_TIMEOUT_MS);
    } catch (error) {
      const { code, response: errorResponse } = error as {
        code?: string;
        response?: AxiosResponse;
      };
      // A JSON-RPC error body is the bundler's answer, whatever the HTTP status
      if (errorResponse?.data?.error) {
        response = errorResponse;
      } else if (code && NOT_SENT_ERROR_CODES.has(code)) {
        throw error;
      } else if (errorResponse && errorResponse.status >= 400 && errorResponse.status < 500) {
        // Refused by the endpoint itself (auth, rate limit, bad route): nothing was accepted
        throw new Error(`Bundler Error: HTTP ${errorResponse.status}`);
      } else {
        throw new BundlerSendOutcomeUnknownError(
          `eth_sendUserOperation outcome unknown (${code ?? (error as Error).message})`
        );
      }
    }

    const { data } = response;

    if (data?.error) {
      Logger.error('sendUserOperationToBundler', data.error);
      if (data.error.data) {
        Logger.error('sendUserOperationToBundler', data.error.data);
      }
      throw new Error(`Bundler Error: ${data.error.message}`);
    }

    if (!data?.result) {
      throw new BundlerSendOutcomeUnknownError('Bundler did not return a result');
    }

    return data.result as string;
  } catch (error: unknown) {
    Logger.error(
      'sendUserOperationToBundler',
      error instanceof Error ? error.message : JSON.stringify(error)
    );
    throw error;
  }
}

/**
 * eth_getUserOperationReceipt: the receipt once the userOp is included, otherwise null.
 * A null only means this bundler has no receipt yet, not that the userOp was never received.
 *
 * @throws Error when the call fails or the bundler answers with an error.
 */
export async function getUserOperationReceipt(
  bundlerRpcUrl: string,
  userOpHash: string
): Promise<UserOperationReceipt | null> {
  const { data } = await postToBundler(
    bundlerRpcUrl,
    { jsonrpc: '2.0', method: 'eth_getUserOperationReceipt', params: [userOpHash], id: Date.now() },
    BUNDLER_RPC_TIMEOUT_MS
  );
  if (data?.error) throw new Error(`Bundler Error: ${data.error.message}`);
  return (data?.result as UserOperationReceipt | null) ?? null;
}

/**
 * eth_getUserOperationByHash: whether the bundler knows the userOp (pending or included).
 *
 * @throws Error when the call fails or the bundler answers with an error.
 */
export async function getUserOperationByHash(
  bundlerRpcUrl: string,
  userOpHash: string
): Promise<{ transactionHash?: string | null } | null> {
  const { data } = await postToBundler(
    bundlerRpcUrl,
    { jsonrpc: '2.0', method: 'eth_getUserOperationByHash', params: [userOpHash], id: Date.now() },
    BUNDLER_RPC_TIMEOUT_MS
  );
  if (data?.error) throw new Error(`Bundler Error: ${data.error.message}`);
  return (data?.result as { transactionHash?: string | null } | null) ?? null;
}
