import { type Document, model, Schema } from 'mongoose';

/**
 * Last computed balance of a user, shared by every backend instance.
 *
 * Kept in Mongo rather than in process memory because Cloud Run runs several instances: an
 * operation handled by one of them has to drop the entry every other instance would serve.
 *
 * `wallets` holds every address of the user in lowercase. An operation names the addresses it
 * touched, and the entries listing any of them are removed. `expiresAt` bounds what no operation
 * reports, such as price moves of Polymarket positions or deposits the backend never sees.
 */
export interface IBalanceCache extends Document<string> {
  /** `<chainId>:<phone|wallet>:<id>`; one entry per balance variant of a user. */
  _id: string;
  wallets: string[];
  data: unknown;
  expiresAt: Date;
}

const balanceCacheSchema = new Schema<IBalanceCache>(
  {
    _id: { type: String, required: true },
    wallets: { type: [String], required: true, default: [] },
    data: { type: Schema.Types.Mixed, required: true },
    expiresAt: { type: Date, required: true }
  },
  { _id: false, versionKey: false, minimize: false }
);

// `expireAfterSeconds: 0` expires each entry at the date stored in the field. The TTL monitor runs
// about once a minute, so readers also compare `expiresAt` themselves.
balanceCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
balanceCacheSchema.index({ wallets: 1 });

const BalanceCache = model<IBalanceCache>('BalanceCache', balanceCacheSchema, 'balance_cache');

export default BalanceCache;
