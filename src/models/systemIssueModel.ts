import { type Document, model, Schema, type Types } from 'mongoose';

/**
 * A persistent inconsistency one of the backend's modules detected and could not repair, or repaired
 * and recorded the evidence for.
 *
 * Module-agnostic: nothing here names a network, a product or a domain type. A module identifies its
 * own problems through `module` and `code` and names the affected record through `entityType` and
 * `entityId`.
 *
 * At most one open issue exists per `fingerprint`, enforced by a unique index restricted to open
 * issues. A resolved issue stays as history, and a later recurrence of the same problem opens a new
 * one.
 */

/** Collection name, fixed so the index procedure and the model cannot disagree. */
export const SYSTEM_ISSUE_COLLECTION = 'system_issues';

export type SystemIssueSeverity = 'low' | 'medium' | 'high' | 'critical';

export type SystemIssueStatus = 'open' | 'resolved';

/** A value a context or evidence entry may hold. Scalars only, so nothing nested can carry a secret. */
export type SystemIssueContextValue = string | number | boolean | null;

/** Technical detail attached to an issue or to its resolution. */
export type SystemIssueContext = Record<string, SystemIssueContextValue>;

/** How an issue was closed. */
export type SystemIssueResolutionKind =
  /** A later check of the same entity no longer found the problem. */
  | 'condition_cleared'
  /** The module repaired the record itself. */
  | 'auto_repaired';

export interface SystemIssueResolution {
  kind: SystemIssueResolutionKind;
  /** What closed it, in one sentence. */
  detail: string;
  /** What the decision rested on. */
  evidence: SystemIssueContext;
  /** The job execution that closed it, when a job did. */
  runId: string | null;
}

export interface ISystemIssue extends Document {
  module: string;
  code: string;
  severity: SystemIssueSeverity;
  status: SystemIssueStatus;
  /** `<module>:<code>:<entityType>:<entityId>`. The identity of the problem, never a timestamp. */
  fingerprint: string;
  entityType: string;
  entityId: string;
  chainId: number | null;
  userId: Types.ObjectId | null;
  description: string;
  context: SystemIssueContext;
  firstDetectedAt: Date;
  lastDetectedAt: Date;
  /** Detections counted once per job execution, so a redelivered execution does not inflate it. */
  occurrences: number;
  /** The job execution that last detected it, when a job did. */
  lastRunId: string | null;
  resolvedAt: Date | null;
  resolution: SystemIssueResolution | null;
}

const resolutionSchema = new Schema<SystemIssueResolution>(
  {
    kind: { type: String, enum: ['condition_cleared', 'auto_repaired'], required: true },
    detail: { type: String, required: true },
    evidence: { type: Schema.Types.Mixed, required: true, default: () => ({}) },
    runId: { type: String, required: false, default: null }
  },
  { _id: false }
);

const systemIssueSchema = new Schema<ISystemIssue>(
  {
    module: { type: String, required: true },
    code: { type: String, required: true },
    severity: { type: String, enum: ['low', 'medium', 'high', 'critical'], required: true },
    status: { type: String, enum: ['open', 'resolved'], required: true },
    fingerprint: { type: String, required: true },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    chainId: { type: Number, required: false, default: null },
    userId: { type: Schema.Types.ObjectId, required: false, default: null },
    description: { type: String, required: true },
    context: { type: Schema.Types.Mixed, required: true, default: () => ({}) },
    firstDetectedAt: { type: Date, required: true },
    lastDetectedAt: { type: Date, required: true },
    occurrences: { type: Number, required: true, default: 1 },
    lastRunId: { type: String, required: false, default: null },
    resolvedAt: { type: Date, required: false, default: null },
    resolution: { type: resolutionSchema, required: false, default: null }
  },
  // Created by hand with the procedure that accompanies this model, like the staking collections:
  // importing the model must not bring the collection or an unreviewed index into existence.
  { autoCreate: false, autoIndex: false, timestamps: true, minimize: false }
);

// One open issue per problem. Resolved issues are outside the filter, so they accumulate as history
// and a recurrence can open a new one.
systemIssueSchema.index(
  { fingerprint: 1 },
  { unique: true, name: 'open_fingerprint_unique', partialFilterExpression: { status: 'open' } }
);

// Lookups by module, entity and status, and the open issues of a module.
systemIssueSchema.index(
  { module: 1, entityType: 1, entityId: 1, status: 1 },
  { name: 'module_entity_status' }
);

const SystemIssue = model<ISystemIssue>('SystemIssue', systemIssueSchema, SYSTEM_ISSUE_COLLECTION);

export default SystemIssue;
