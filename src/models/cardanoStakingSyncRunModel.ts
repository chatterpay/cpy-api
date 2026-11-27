import { type Document, model, Schema } from 'mongoose';

/** How far through its sequence a run got. */
export type CardanoStakingSyncPhase =
  | 'reconciling'
  | 'completing_authorised'
  | 'handling_retired_pools'
  | 'discovering'
  | 'refreshing'
  | 'done';

/** Whether a run finished its universe, part of it, or failed. */
export type CardanoStakingSyncStatus = 'running' | 'partial' | 'completed' | 'failed';

/**
 * What started a run.
 *
 * `scheduled` runs are identified by their tick, so every redelivery of that tick resolves to the
 * same run. `manual` runs get an identity of their own and are never merged with a tick, which is
 * what keeps a Cloud Scheduler "Force run" from completing the next scheduled tick ahead of time.
 */
export type CardanoStakingSyncTrigger = 'scheduled' | 'manual';

/** Why a run stopped before reaching the end of what was due. */
export type CardanoStakingSyncStopReason =
  /** The batch limit was reached. */
  | 'batch_limit'
  /** The run's own provider-request ceiling was reached. */
  | 'run_request_limit'
  /** The shared daily provider quota refused the request, or the provider answered 429. */
  | 'rate_limited'
  /** The run used the working time it was given. */
  | 'time_budget';

/**
 * Milliseconds each pass of a run took, on a monotonic clock. A pass the run did not reach is
 * absent.
 */
export interface CardanoStakingSyncPhaseDurations {
  reconcile?: number;
  discovery?: number;
  consistency?: number;
  refresh?: number;
}

/** Lease held by whichever instance is running this. */
export interface CardanoStakingSyncLease {
  owner: string;
  expiresAt: Date;
}

/**
 * One scheduler run.
 *
 * `_id` is derived from network, job name and the *scheduled* time rather than generated, so a
 * Cloud Scheduler retry — which delivers the same scheduled time — resumes the existing run instead
 * of starting a parallel one. Duplicate delivery is a documented Scheduler behaviour, not an edge
 * case.
 */
export interface ICardanoStakingSyncRun extends Document<string> {
  /** `<network>:<schedulerJobName>:<scheduledTime>`. */
  _id: string;
  chainId: number;
  scheduledTime: Date;
  /** Absent on runs written before the field existed, which were all treated as scheduled. */
  trigger: CardanoStakingSyncTrigger;
  /** Why the trigger was classified as it was, e.g. `schedule_time_in_future`. */
  triggerReason: string | null;
  /** Why the run stopped short, when it did. */
  stopReason: CardanoStakingSyncStopReason | null;
  startedAt: Date;
  finishedAt: Date | null;
  lease: CardanoStakingSyncLease | null;
  phase: CardanoStakingSyncPhase;
  status: CardanoStakingSyncStatus;
  /**
   * Where the refresh pass stopped inside this run.
   *
   * Paired with the per-network cursor below: without one that survives between runs, a backlog
   * means every day starts again at the same first accounts and the tail is never reached.
   */
  userCursor: string | null;
  operationCursor: string | null;
  /**
   * The last user the discovery pass of this run examined, from which the next run continues; `null`
   * when this run reached the end of the order. Absent on runs that did not reach discovery, which
   * the next run skips when it looks for a cursor.
   */
  discoveryCursor?: string | null;
  accountsScanned: number;
  /** Staking accounts the discovery pass created for wallets that had none. */
  accountsCreated: number;
  operationsReconciled: number;
  registrationsCreated: number;
  providerRequests: number;
  /** Accounts known to still need work when the run stopped. */
  backlogCount: number;
  /** Age of the oldest unprocessed account, so a growing tail is visible and not just its size. */
  backlogOldestAt: Date | null;
  lastError: string | null;
  /** What the consistency checks did. Absent on runs written before the checks existed. */
  consistency: CardanoStakingSyncConsistency | null;
  /**
   * Milliseconds from the call to the end of the run's last pass, on a monotonic clock. Absent on
   * runs written before the field existed.
   */
  durationMs?: number | null;
  /** How long each pass took. Absent on runs written before the field existed. */
  phaseDurationsMs?: CardanoStakingSyncPhaseDurations | null;
}

/** Counters of the consistency checks of one run. Each counts something that happened. */
export interface CardanoStakingSyncConsistency {
  /** `incomplete` when a check could not run or a finding could not be recorded. */
  status: 'not_run' | 'verified' | 'incomplete';
  inconsistenciesDetected: number;
  repairsApplied: number;
  issuesReported: number;
  issuesResolved: number;
  consistencyFailures: number;
}

const consistencySchema = new Schema<CardanoStakingSyncConsistency>(
  {
    status: {
      type: String,
      enum: ['not_run', 'verified', 'incomplete'],
      required: true,
      default: 'not_run'
    },
    inconsistenciesDetected: { type: Number, required: true, default: 0 },
    repairsApplied: { type: Number, required: true, default: 0 },
    issuesReported: { type: Number, required: true, default: 0 },
    issuesResolved: { type: Number, required: true, default: 0 },
    consistencyFailures: { type: Number, required: true, default: 0 }
  },
  { _id: false }
);

const phaseDurationsSchema = new Schema<CardanoStakingSyncPhaseDurations>(
  {
    reconcile: { type: Number, required: false },
    discovery: { type: Number, required: false },
    consistency: { type: Number, required: false },
    refresh: { type: Number, required: false }
  },
  { _id: false }
);

const leaseSchema = new Schema<CardanoStakingSyncLease>(
  {
    owner: { type: String, required: true },
    expiresAt: { type: Date, required: true }
  },
  { _id: false }
);

const cardanoStakingSyncRunSchema = new Schema<ICardanoStakingSyncRun>(
  {
    _id: { type: String, required: true },
    chainId: { type: Number, required: true },
    scheduledTime: { type: Date, required: true },
    trigger: {
      type: String,
      enum: ['scheduled', 'manual'],
      required: true,
      default: 'scheduled'
    },
    triggerReason: { type: String, required: false, default: null },
    stopReason: {
      type: String,
      enum: ['batch_limit', 'run_request_limit', 'rate_limited', 'time_budget', null],
      required: false,
      default: null
    },
    startedAt: { type: Date, required: true, default: Date.now },
    finishedAt: { type: Date, required: false, default: null },
    lease: { type: leaseSchema, required: false, default: null },
    phase: {
      type: String,
      enum: [
        'reconciling',
        'completing_authorised',
        'handling_retired_pools',
        'discovering',
        'refreshing',
        'done'
      ],
      required: true,
      default: 'reconciling'
    },
    status: {
      type: String,
      enum: ['running', 'partial', 'completed', 'failed'],
      required: true,
      default: 'running'
    },
    userCursor: { type: String, required: false, default: null },
    operationCursor: { type: String, required: false, default: null },
    // No default: a run that never reached discovery must not record a cursor that resets the order.
    discoveryCursor: { type: String, required: false },
    accountsScanned: { type: Number, required: true, default: 0 },
    accountsCreated: { type: Number, required: true, default: 0 },
    operationsReconciled: { type: Number, required: true, default: 0 },
    registrationsCreated: { type: Number, required: true, default: 0 },
    providerRequests: { type: Number, required: true, default: 0 },
    backlogCount: { type: Number, required: true, default: 0 },
    backlogOldestAt: { type: Date, required: false, default: null },
    lastError: { type: String, required: false, default: null },
    consistency: { type: consistencySchema, required: false, default: null },
    durationMs: { type: Number, required: false, default: null },
    phaseDurationsMs: { type: phaseDurationsSchema, required: false, default: null }
  },
  // Collections and indexes in this database are administered by hand, so the model must not bring
  // either into existence. Mongoose otherwise creates the collection and builds its indexes in the
  // background when the model is compiled, which is at import time: importing this file from a
  // read-only process would create the collection, and an index built that way is one nobody
  // reviewed.
  { autoCreate: false, autoIndex: false, _id: false, timestamps: true }
);

cardanoStakingSyncRunSchema.index({ chainId: 1, startedAt: -1 }, { name: 'recent_runs' });
// Finding a run whose owner died and whose lease has lapsed.
cardanoStakingSyncRunSchema.index({ 'lease.expiresAt': 1 }, { name: 'lease_expiry' });

const CardanoStakingSyncRun = model<ICardanoStakingSyncRun>(
  'CardanoStakingSyncRun',
  cardanoStakingSyncRunSchema,
  'cardano_staking_sync_runs'
);

export default CardanoStakingSyncRun;
