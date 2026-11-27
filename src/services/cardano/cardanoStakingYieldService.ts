/**
 * An approximate past yield of a stake pool, shown to users as a reference for what delegating to it
 * has earned.
 *
 * The figure is the pool's return on stake over its last completed epochs, annualised. It describes
 * the past of the pool and promises nothing about a wallet's future rewards: the rewards of an epoch
 * depend on the blocks the pool makes in it, which vary from one epoch to the next, and on parameters
 * the protocol can change.
 */

import type {
  CardanoPoolEpochReturn,
  CardanoStakingProvider
} from './cardanoStakingProviderService';

/** How many completed epochs the reference covers: about 90 days at five days an epoch. */
export const YIELD_REFERENCE_EPOCHS = 18;

/**
 * Epochs between an epoch and the first one in which its rewards are known.
 *
 * The rewards of epoch `e` are calculated during `e + 1` and paid at the start of `e + 2`; until
 * then a provider reports them as zero.
 */
const REWARD_CALCULATION_LAG_EPOCHS = 2;

/** Epochs in a year at five days an epoch, the length on Mainnet and Preprod. */
const EPOCHS_PER_YEAR = 73;

/** The approximate past yield of one pool. */
export interface StakingYieldReference {
  poolId: string;
  /** Annualised return on stake, in percent, rounded to two decimals. */
  annualPercent: number;
  /** First and last epoch the figure covers. */
  fromEpoch: number;
  toEpoch: number;
  /** How many epochs with stake delegated the figure covers, at most {@link YIELD_REFERENCE_EPOCHS}. */
  epochs: number;
}

/**
 * The annualised return on stake of a pool over its latest completed epochs.
 *
 * Weighted by stake: the rewards of the window over the stake of the window, so an epoch with little
 * stake delegated weighs little. The per-epoch rate is compounded over a year, because rewards left in
 * the reward account count as stake from the epoch after they are paid. Epochs whose rewards are not
 * known yet and epochs with no stake delegated are left out; an epoch with stake and no rewards stays
 * in, since it is a pool that made no blocks.
 *
 * @param poolId - The pool the epochs belong to.
 * @param rows - The pool's epochs, in any order.
 * @param currentEpoch - The epoch the chain is in.
 * @returns The reference, or `null` when no completed epoch had stake delegated.
 */
export function yieldReferenceFrom(
  poolId: string,
  rows: readonly CardanoPoolEpochReturn[],
  currentEpoch: number
): StakingYieldReference | null {
  const completed = rows
    .filter(
      (row) =>
        row.epoch <= currentEpoch - REWARD_CALCULATION_LAG_EPOCHS && row.activeStakeLovelace > 0n
    )
    .sort((a, b) => b.epoch - a.epoch)
    .slice(0, YIELD_REFERENCE_EPOCHS);
  if (completed.length === 0) return null;

  const rewards = completed.reduce((sum, row) => sum + row.delegatorRewardsLovelace, 0n);
  const stake = completed.reduce((sum, row) => sum + row.activeStakeLovelace, 0n);
  // A ratio of two lovelace sums. Converting each sum to a number loses digits beyond 2^53, which
  // moves the ratio far less than the two decimals the figure is rounded to.
  const perEpoch = Number(rewards) / Number(stake);
  const annual = ((1 + perEpoch) ** EPOCHS_PER_YEAR - 1) * 100;

  return {
    poolId,
    annualPercent: Math.round(annual * 100) / 100,
    fromEpoch: completed[completed.length - 1].epoch,
    toEpoch: completed[0].epoch,
    epochs: completed.length
  };
}

/**
 * Reads a pool's latest epochs and the current epoch, and returns the pool's yield reference.
 *
 * Two provider calls. The epochs requested cover the window plus the ones whose rewards are not known
 * yet, so a full window is still available after those are left out.
 *
 * @param provider - The staking provider.
 * @param poolId - Bech32 `pool1…`.
 * @returns The reference, or `null` when the pool has no completed epoch with stake delegated.
 * @throws CardanoProviderError On any provider failure.
 */
export async function readYieldReference(
  provider: Pick<CardanoStakingProvider, 'currentEpoch' | 'poolEpochReturns'>,
  poolId: string
): Promise<StakingYieldReference | null> {
  const [currentEpoch, rows] = await Promise.all([
    provider.currentEpoch(),
    provider.poolEpochReturns(poolId, YIELD_REFERENCE_EPOCHS + REWARD_CALCULATION_LAG_EPOCHS + 1)
  ]);
  return yieldReferenceFrom(poolId, rows, currentEpoch);
}
