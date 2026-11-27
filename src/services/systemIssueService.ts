/**
 * Recording, resolving and reading `system_issues`.
 *
 * Used by any module that checks its own records. A module supplies its own `module` and `code`
 * values; nothing here knows what they mean.
 *
 * Every write is a single atomic operation. Deduplication rests on the unique index restricted to
 * open issues: two processes reporting the same problem at once either match the same open document
 * or collide on the index, and the one that collides retries against the document the other wrote.
 *
 * A failed write throws. The caller decides what a missing record means for its own flow; this
 * service never reports a write that did not happen as one that did.
 */

import type { Types } from 'mongoose';

import SystemIssue, {
  type ISystemIssue,
  type SystemIssueContext,
  type SystemIssueContextValue,
  type SystemIssueResolution,
  type SystemIssueResolutionKind,
  type SystemIssueSeverity,
  type SystemIssueStatus
} from '../models/systemIssueModel';

/** Most context entries kept per issue. */
const CONTEXT_MAX_ENTRIES = 20;

/** Longest context string kept, in characters. */
const CONTEXT_MAX_STRING = 500;

/** Most issues one read returns. */
const FIND_MAX_LIMIT = 500;

/** Thrown by a write while the collection or one of its declared indexes is missing. */
export const SYSTEM_ISSUE_STORE_NOT_READY = 'SYSTEM_ISSUE_STORE_NOT_READY';

/**
 * Whether the collection and its indexes have been verified in this process. A success is kept for
 * the life of the process.
 */
let storeVerified = false;

/**
 * How long a failed verification is reused before the store is checked again. Short, so creating the
 * collection while the process runs takes effect within a minute, and long enough that a run over
 * many accounts does not list the indexes once per account while the store is missing.
 */
const NOT_READY_RECHECK_MS = 60 * 1000;

/** The last failed verification and until when it is reused. */
let notReady: { message: string; until: number } | null = null;

/** A problem as a module reports it. */
export interface SystemIssueReport {
  module: string;
  code: string;
  severity: SystemIssueSeverity;
  entityType: string;
  entityId: string;
  chainId?: number | null;
  userId?: Types.ObjectId | null;
  description: string;
  /** Technical detail. Scalars only, and never a secret, key, PIN or grant. */
  context?: SystemIssueContext;
}

/** Where and when a write happens. */
export interface SystemIssueWriteOptions {
  /** The job execution writing it. A second report from the same execution is not a new occurrence. */
  runId?: string | null;
  now?: Date;
}

/** How a resolution is described by the caller. */
export interface SystemIssueResolutionInput {
  kind: SystemIssueResolutionKind;
  detail: string;
  evidence?: SystemIssueContext;
}

/** What a report did. */
export interface SystemIssueReportOutcome {
  /** `true` when this call opened the issue, `false` when it updated an open one. */
  opened: boolean;
  fingerprint: string;
}

/** What recording a repair did. */
export type SystemIssueRepairOutcome =
  /** An open issue for the same problem existed and was resolved as repaired. */
  | 'resolved_open'
  /** No issue was open, and a resolved record of the repair was written. */
  | 'recorded';

/** What a read selects. */
export interface SystemIssueQuery {
  module: string;
  entityType?: string;
  /** One entity, or several. */
  entityId?: string | readonly string[];
  status?: SystemIssueStatus;
  code?: string;
  limit?: number;
}

/**
 * The declared indexes of `system_issues` that the database does not have.
 *
 * The collection is created by hand. A write against a collection that does not exist would create it
 * implicitly and without the unique index deduplication rests on, so writes are refused until this
 * answers empty.
 *
 * @returns The missing index names; every declared name when the collection does not exist.
 */
export async function missingSystemIssueIndexes(): Promise<string[]> {
  const declared = SystemIssue.schema
    .indexes()
    .map(([, options]) => (options as { name?: string }).name)
    .filter((name): name is string => typeof name === 'string');
  let present: string[];
  try {
    present = (await SystemIssue.collection.listIndexes().toArray()).map((index) => index.name);
  } catch (error) {
    // NamespaceNotFound: the collection was never created.
    if ((error as { code?: unknown }).code === 26) return declared;
    throw error;
  }
  return declared.filter((name) => !present.includes(name));
}

/** Forgets every verification, successful or not. For tests. */
export function resetSystemIssueStoreVerification(): void {
  storeVerified = false;
  notReady = null;
}

/**
 * Refuses a write while the store is not installed.
 *
 * @throws Error {@link SYSTEM_ISSUE_STORE_NOT_READY} naming what is missing.
 */
async function assertStoreReady(): Promise<void> {
  if (storeVerified) return;
  if (notReady !== null && Date.now() < notReady.until) throw new Error(notReady.message);

  const missing = await missingSystemIssueIndexes();
  if (missing.length > 0) {
    const message = `${SYSTEM_ISSUE_STORE_NOT_READY}: missing ${missing.join(', ')}`;
    notReady = { message, until: Date.now() + NOT_READY_RECHECK_MS };
    throw new Error(message);
  }
  storeVerified = true;
  notReady = null;
}

/**
 * The identity of a problem.
 *
 * @param module - The module that detects it.
 * @param code - The problem.
 * @param entityType - The kind of record affected.
 * @param entityId - The record affected.
 * @returns The fingerprint.
 */
export function systemIssueFingerprint(
  module: string,
  code: string,
  entityType: string,
  entityId: string
): string {
  return `${module}:${code}:${entityType}:${entityId}`;
}

/**
 * Opens an issue, or records one more detection of the open issue for the same problem.
 *
 * Description, severity and context are replaced by the latest report; first detection, the
 * occurrence count and the identity are kept.
 *
 * @param report - The problem.
 * @param options - The job execution and the clock.
 * @returns Whether it was opened or updated.
 * @throws When the write fails, including a second index collision after the retry.
 */
export async function reportSystemIssue(
  report: SystemIssueReport,
  options: SystemIssueWriteOptions = {}
): Promise<SystemIssueReportOutcome> {
  await assertStoreReady();
  const fingerprint = systemIssueFingerprint(
    report.module,
    report.code,
    report.entityType,
    report.entityId
  );
  try {
    return await upsertOpenIssue(report, fingerprint, options);
  } catch (error) {
    // Another process inserted the open issue between this call's match and its insert. Its
    // document now exists, so the retry matches it instead of inserting.
    if (!isDuplicateKey(error)) throw error;
    return upsertOpenIssue(report, fingerprint, options);
  }
}

/**
 * Resolves the open issue for a problem, when there is one.
 *
 * @param fingerprint - The problem.
 * @param resolution - Why it is closed.
 * @param options - The job execution and the clock.
 * @returns `true` when an open issue was resolved by this call.
 * @throws When the write fails.
 */
export async function resolveSystemIssue(
  fingerprint: string,
  resolution: SystemIssueResolutionInput,
  options: SystemIssueWriteOptions = {}
): Promise<boolean> {
  await assertStoreReady();
  const now = options.now ?? new Date();
  const resolved = await SystemIssue.updateOne(
    { fingerprint, status: 'open' },
    { $set: { status: 'resolved', resolvedAt: now, resolution: resolutionOf(resolution, options) } }
  );
  return resolved.modifiedCount === 1;
}

/**
 * Records a repair a module made, as the resolution of the open issue for the same problem or, when
 * none is open, as an issue written already resolved.
 *
 * Called after the repair landed, so the record never claims a repair that did not happen.
 *
 * @param report - The problem that was repaired.
 * @param resolution - How it was repaired and on what evidence.
 * @param options - The job execution and the clock.
 * @returns Which of the two records was written.
 * @throws When the write fails.
 */
export async function recordSystemRepair(
  report: SystemIssueReport,
  resolution: Omit<SystemIssueResolutionInput, 'kind'>,
  options: SystemIssueWriteOptions = {}
): Promise<SystemIssueRepairOutcome> {
  const fingerprint = systemIssueFingerprint(
    report.module,
    report.code,
    report.entityType,
    report.entityId
  );
  const input: SystemIssueResolutionInput = { ...resolution, kind: 'auto_repaired' };
  if (await resolveSystemIssue(fingerprint, input, options)) return 'resolved_open';

  const now = options.now ?? new Date();
  await SystemIssue.create({
    ...identityOf(report, fingerprint),
    severity: report.severity,
    status: 'resolved',
    description: report.description,
    context: sanitizeContext(report.context),
    firstDetectedAt: now,
    lastDetectedAt: now,
    occurrences: 1,
    lastRunId: options.runId ?? null,
    resolvedAt: now,
    resolution: resolutionOf(input, options)
  });
  return 'recorded';
}

/**
 * Reads issues of one module.
 *
 * @param query - What to select.
 * @returns The issues, most recently detected first.
 */
export async function findSystemIssues(query: SystemIssueQuery): Promise<ISystemIssue[]> {
  const filter: Record<string, unknown> = { module: query.module };
  if (query.entityType !== undefined) filter.entityType = query.entityType;
  if (query.entityId !== undefined) {
    filter.entityId = typeof query.entityId === 'string' ? query.entityId : { $in: query.entityId };
  }
  if (query.status !== undefined) filter.status = query.status;
  if (query.code !== undefined) filter.code = query.code;

  const limit = Math.min(Math.max(query.limit ?? 100, 1), FIND_MAX_LIMIT);
  return SystemIssue.find(filter).sort({ lastDetectedAt: -1 }).limit(limit).exec();
}

/**
 * One atomic upsert of the open issue for a fingerprint.
 *
 * A pipeline update, so the occurrence count can depend on the stored `lastRunId` in the same write.
 * Every caller-supplied value goes in through `$literal`, so a string that starts with `$` is stored
 * as text and never read as a field path.
 *
 * @param report - The problem.
 * @param fingerprint - Its identity.
 * @param options - The job execution and the clock.
 * @returns Whether the document was inserted.
 */
async function upsertOpenIssue(
  report: SystemIssueReport,
  fingerprint: string,
  options: SystemIssueWriteOptions
): Promise<SystemIssueReportOutcome> {
  const now = options.now ?? new Date();
  const runId = options.runId ?? null;
  const increment = { $add: [{ $ifNull: ['$occurrences', 0] }, 1] };
  const occurrences =
    runId === null
      ? increment
      : { $cond: [{ $eq: ['$lastRunId', { $literal: runId }] }, '$occurrences', increment] };

  const written = await SystemIssue.collection.findOneAndUpdate(
    { fingerprint, status: 'open' },
    [
      {
        $set: {
          ...literalFields({
            ...identityOf(report, fingerprint),
            status: 'open',
            severity: report.severity,
            description: report.description,
            context: sanitizeContext(report.context),
            resolvedAt: null,
            resolution: null,
            updatedAt: now
          }),
          firstDetectedAt: { $ifNull: ['$firstDetectedAt', { $literal: now }] },
          createdAt: { $ifNull: ['$createdAt', { $literal: now }] },
          lastDetectedAt: { $literal: now },
          occurrences,
          lastRunId: { $literal: runId }
        }
      }
    ],
    { upsert: true, returnDocument: 'after', includeResultMetadata: true }
  );

  return { opened: written.lastErrorObject?.updatedExisting === false, fingerprint };
}

/**
 * The fields that identify an issue.
 *
 * @param report - The problem.
 * @param fingerprint - Its identity.
 * @returns The fields.
 */
function identityOf(report: SystemIssueReport, fingerprint: string) {
  return {
    module: report.module,
    code: report.code,
    fingerprint,
    entityType: report.entityType,
    entityId: report.entityId,
    chainId: report.chainId ?? null,
    userId: report.userId ?? null
  };
}

/**
 * The stored form of a resolution.
 *
 * @param resolution - As the caller described it.
 * @param options - The job execution.
 * @returns The resolution.
 */
function resolutionOf(
  resolution: SystemIssueResolutionInput,
  options: SystemIssueWriteOptions
): SystemIssueResolution {
  return {
    kind: resolution.kind,
    detail: resolution.detail,
    evidence: sanitizeContext(resolution.evidence),
    runId: options.runId ?? null
  };
}

/**
 * Wraps each value in `$literal` for a pipeline `$set`.
 *
 * @param fields - The values.
 * @returns The wrapped values.
 */
function literalFields(fields: Record<string, unknown>): Record<string, { $literal: unknown }> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, { $literal: value }])
  );
}

/**
 * Bounds a context to scalar values, a fixed number of entries and a fixed string length.
 *
 * @param context - As supplied.
 * @returns The context as stored.
 */
function sanitizeContext(context: SystemIssueContext | undefined): SystemIssueContext {
  if (context === undefined) return {};
  const entries = Object.entries(context)
    .slice(0, CONTEXT_MAX_ENTRIES)
    .map(([key, value]): [string, SystemIssueContextValue] => [key, boundedValue(value)]);
  return Object.fromEntries(entries);
}

/**
 * A context value within the bounds.
 *
 * @param value - As supplied.
 * @returns The value as stored.
 */
function boundedValue(value: SystemIssueContextValue): SystemIssueContextValue {
  if (typeof value === 'string') return value.slice(0, CONTEXT_MAX_STRING);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return value;
}

/**
 * Whether a database error is a unique-index collision.
 *
 * @param error - What was thrown.
 * @returns `true` for code 11000.
 */
function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000
  );
}
