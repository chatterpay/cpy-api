import { type Document, model, Schema } from 'mongoose';

export interface INFTMetadata {
  image_url: {
    gcp?: string;
    ipfs?: string;
  };
  description: string;
  geolocation?: {
    latitude: string;
    longitude: string;
  };
}

/**
 * `pending`: the document exists and the mint was not confirmed yet.
 * `minted`: the token exists on-chain (`id`, `trxId`).
 * `failed`: nothing was minted (the transaction was never sent, or it reverted); `mint_error` says why.
 * `unknown`: the transaction was sent (`trxId`) but its result could not be read; it is resolved from
 * the receipt before the user can mint again.
 * Documents created before this field existed have no `mint_status`.
 */
export type NftMintStatus = 'pending' | 'minted' | 'failed' | 'unknown';

export interface INFT extends Document {
  channel_user_id: string;
  id: string;
  wallet: string;
  trxId: string;
  timestamp: Date;
  original: boolean;
  total_of_this: number;
  copy_of?: string;
  copy_order: number;
  copy_of_original?: string | null;
  copy_order_original: number;
  minted_contract_address: string;
  metadata: INFTMetadata;
  chain_id: number;
  mint_status?: NftMintStatus;
  mint_error?: string;
}

const NFTSchema = new Schema<INFT>({
  channel_user_id: { type: String, required: true },
  id: { type: String, required: true },
  wallet: { type: String, required: true },
  trxId: { type: String, required: true },
  timestamp: { type: Date, required: true },
  original: { type: Boolean, required: true },
  total_of_this: { type: Number, required: true },
  copy_of: { type: String, required: false },
  copy_order: { type: Number, required: true },
  copy_of_original: { type: String, required: false },
  copy_order_original: { type: Number, required: true },
  minted_contract_address: { type: String, required: true },
  metadata: {
    image_url: {
      type: new Schema(
        {
          gcp: { type: String, required: false },
          ipfs: { type: String, required: false }
        },
        { _id: false }
      ),
      required: true
    },
    description: { type: String, required: true },
    geolocation: {
      type: new Schema(
        {
          longitude: { type: String, required: false },
          latitude: { type: String, required: false }
        },
        { _id: false }
      ),
      required: false
    }
  },
  chain_id: { type: Number, required: true },
  mint_status: {
    type: String,
    required: false,
    enum: ['pending', 'minted', 'failed', 'unknown']
  },
  mint_error: { type: String, required: false }
});

/**
 * NFTs that exist on-chain. Documents without `mint_status` predate it: their failed mints kept
 * `trxId: '0'`.
 */
export const MINTED_NFT_FILTER = {
  mint_status: { $nin: ['pending', 'failed', 'unknown'] },
  trxId: { $ne: '0' }
};

const NFTModel = model<INFT>('NFTs', NFTSchema, 'nfts');

export default NFTModel;
