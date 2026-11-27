import { type Document, model, Schema } from 'mongoose';

/**
 * `pending`: sent (or about to be sent) and its outcome is not known yet.
 * `included`: the EntryPoint executed it; `success` is UserOperationEvent.success.
 * `not_executed`: it can never be included (rejected, nonce used by another userOp, or sponsorship
 * expired).
 */
export type UserOperationOutcomeStatus = 'pending' | 'included' | 'not_executed';

/**
 * What the request that sent the userOp still has to do once its outcome is known, when that
 * request is no longer running (it handed the userOp over, or the backend restarted).
 */
export type UserOperationFinisher =
  | {
      kind: 'transfer';
      phone: string;
      from_name: string | null;
      wallet_from: string;
      to_address: string;
      to_phone: string | null;
      to_name: string | null;
      /** Symbol as recorded in transactions. */
      token_symbol: string;
      /** Symbol shown in notifications. */
      display_symbol: string;
      token_address: string;
      display_decimals: number;
      amount: string;
      user_notes: string;
      chain_id: number;
    }
  | {
      kind: 'swap';
      phone: string;
      wallet: string;
      router: string;
      token_in: { symbol: string; address: string; decimals: number; display_decimals: number };
      token_out: { symbol: string; address: string; decimals: number; display_decimals: number };
      chain_id: number;
    };

/**
 * One userOp the backend signed and transmitted, recorded before it is sent. It keeps the outcome
 * of every userOp resolvable by userOpHash across timeouts and restarts.
 */
export interface IUserOperationReconciliation extends Document {
  user_op_hash: string;
  chain_id: number;
  entry_point: string;
  /** Wallet (userOp sender), lowercase. */
  sender: string;
  nonce: string;
  /** Sponsorship expiration (unix seconds): after it the userOp cannot be included. */
  valid_until: number;
  /** Block before the send: where the UserOperationEvent search starts. */
  from_block: number;
  /** The signed userOp as sent (JSON-RPC form). Public data once broadcast. */
  user_operation: Record<string, unknown>;
  status: UserOperationOutcomeStatus;
  success?: boolean;
  transaction_hash?: string;
  reason?: string;
  /** Last eth_getUserOperationByHash answer while pending. */
  seen_by_bundler?: boolean;
  /** The request that sent it owns it until then; afterwards the reconciler may take it. */
  lease_until: Date;
  attempts: number;
  last_error?: string;
  resolved_by?: 'request' | 'reconciler';
  finisher?: UserOperationFinisher;
  /** Whether the finisher still has to run (only for outcomes resolved by the reconciler). */
  finished: boolean;
  created_at: Date;
  updated_at: Date;
}

const userOperationReconciliationSchema = new Schema<IUserOperationReconciliation>(
  {
    user_op_hash: { type: String, required: true, unique: true },
    chain_id: { type: Number, required: true },
    entry_point: { type: String, required: true },
    sender: { type: String, required: true },
    nonce: { type: String, required: true },
    valid_until: { type: Number, required: true },
    from_block: { type: Number, required: true },
    user_operation: { type: Schema.Types.Mixed, required: true },
    status: { type: String, required: true, enum: ['pending', 'included', 'not_executed'] },
    success: { type: Boolean, required: false },
    transaction_hash: { type: String, required: false },
    reason: { type: String, required: false },
    seen_by_bundler: { type: Boolean, required: false },
    lease_until: { type: Date, required: true },
    attempts: { type: Number, required: true, default: 0 },
    last_error: { type: String, required: false },
    resolved_by: { type: String, required: false },
    finisher: { type: Schema.Types.Mixed, required: false },
    finished: { type: Boolean, required: true, default: true }
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } }
);

// One userOp in flight per wallet and network: a second one would race for the same nonce, and while
// an outcome is unknown a new userOp could repeat the same economic action with the next nonce.
userOperationReconciliationSchema.index(
  { chain_id: 1, sender: 1 },
  {
    name: 'one_pending_userop_per_wallet',
    unique: true,
    partialFilterExpression: { status: 'pending' }
  }
);
userOperationReconciliationSchema.index({ lease_until: 1, status: 1, finished: 1 });

const UserOperationReconciliation = model<IUserOperationReconciliation>(
  'UserOperationReconciliation',
  userOperationReconciliationSchema,
  'user_operation_reconciliations'
);

export default UserOperationReconciliation;
