import { ethers } from 'ethers';

import { POLYMARKET_CHAIN_ID, POLYMARKET_POLYGON_RPC_URL } from '../../config/constants';

/** Longest a single Polygon RPC request may take before it fails. */
export const POLYMARKET_POLYGON_RPC_TIMEOUT_MS = 10_000;

/**
 * Provider for the Polygon RPC used by Polymarket.
 *
 * The network is fixed to POLYMARKET_CHAIN_ID, so ethers never runs network detection; and every
 * request carries a timeout. With the defaults of ethers v5 (detection on first use and 120 s per
 * request), an RPC that accepts connections but never answers kept a balance read waiting for
 * minutes, one 120 s wait per round of calls.
 *
 * @param timeoutMs - Per-request timeout; best-effort reads pass a shorter one.
 */
export function getPolymarketPolygonProvider(
  timeoutMs: number = POLYMARKET_POLYGON_RPC_TIMEOUT_MS
): ethers.providers.StaticJsonRpcProvider {
  return new ethers.providers.StaticJsonRpcProvider(
    { url: POLYMARKET_POLYGON_RPC_URL, timeout: timeoutMs },
    POLYMARKET_CHAIN_ID
  );
}
