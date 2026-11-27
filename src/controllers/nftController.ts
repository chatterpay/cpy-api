import { ethers } from 'ethers';

import type { FastifyReply, FastifyRequest } from 'fastify';
import mongoose, { type ObjectId } from 'mongoose';
import {
  CHATIZALO_PHONE_NUMBER,
  DEFAULT_CHAIN_ID,
  defaultNftImage,
  WHATSAPP_API_URL
} from '../config/constants';
import { Logger } from '../helpers/loggerHelper';
import {
  returnErrorResponse,
  returnErrorResponse500,
  returnSuccessResponse
} from '../helpers/requestHelper';
import { delaySeconds } from '../helpers/timeHelper';
import { checkImageUrl, isValidPhoneNumber, isValidUrl } from '../helpers/validationHelper';
import type { IBlockchain } from '../models/blockchainModel';
import NFTModel, { type INFT, type INFTMetadata, MINTED_NFT_FILTER } from '../models/nftModel';
import { NotificationEnum } from '../models/templateModel';
import type { IUser, IUserWallet } from '../models/userModel';
import { userReachedOperationLimit } from '../services/blockchainService';
import { cacheService } from '../services/cache/cacheService';
import { downloadAndProcessImage } from '../services/imageService';
import { ipfsService } from '../services/ipfs/ipfsService';
import { mongoBlockchainService } from '../services/mongo/mongoBlockchainService';
import { mongoUserService } from '../services/mongo/mongoUserService';
import {
  getNotificationTemplate,
  persistNotification,
  sendInternalErrorNotification,
  sendMintNotification
} from '../services/notificationService';
import { secService } from '../services/secService';
import {
  closeOperation,
  getOrCreateUser,
  getUser,
  getUserWallet,
  getUserWalletByChainId,
  hasPhoneAnyOperationInProgress,
  openOperation
} from '../services/userService';
import { getChatterPayNFTABI } from '../services/web3/abiService';
import { gasService } from '../services/web3/gasService';
import { CacheNames, ConcurrentOperationsEnum } from '../types/commonType';

export interface NFTInfo {
  description: string;
  url: string;
}

interface NFTMintData {
  contractAddress: string;
  receipt: ethers.ContractReceipt;
  tokenId: ethers.BigNumber;
}

const defaultMetadata: INFTMetadata = {
  image_url: {
    gcp: '',
    ipfs: ''
  },
  description: '',
  geolocation: {
    latitude: '',
    longitude: ''
  }
};

type generateNftOriginalInputs = {
  channel_user_id: string;
  url: string;
  description: string;
  latitude: string;
  longitude: string;
};

type generateNftCopyInputs = {
  channel_user_id: string;
  id: string;
};

const ERC721_TRANSFER_TOPIC = ethers.utils.id('Transfer(address,address,uint256)');

/** A mint that did not complete. `outcome` tells whether the token can still appear on-chain. */
export class NftMintError extends Error {
  constructor(
    message: string,
    public readonly outcome: 'failed' | 'unknown',
    public readonly txHash?: string
  ) {
    super(message);
    this.name = 'NftMintError';
  }
}

/**
 * Classifies a mint error. Nothing was minted when the transaction was never sent or it reverted
 * (`failed`); a sent transaction whose result could not be read may still mint (`unknown`).
 */
export function classifyMintError(error: unknown, txHash?: string): NftMintError {
  const message = error instanceof Error ? error.message : String(error);
  if (!txHash) return new NftMintError(message, 'failed');
  const e = error as {
    code?: string;
    receipt?: { status?: number };
    cancelled?: boolean;
    replacement?: { hash?: string };
  };
  if (e.code === 'CALL_EXCEPTION' && e.receipt?.status === 0) {
    return new NftMintError(message, 'failed', txHash);
  }
  if (e.code === 'TRANSACTION_REPLACED') {
    return e.cancelled
      ? new NftMintError(message, 'failed', txHash)
      : new NftMintError(message, 'unknown', e.replacement?.hash ?? txHash);
  }
  return new NftMintError(message, 'unknown', txHash);
}

/** A copy that was not minted gives back the slots it reserved in the copied NFT and its original. */
async function releaseCopyCounters(nft: Pick<INFT, 'copy_of' | 'copy_of_original' | 'chain_id'>) {
  if (!nft.copy_of) return;
  await NFTModel.updateOne(
    { id: nft.copy_of, chain_id: nft.chain_id, ...MINTED_NFT_FILTER },
    { $inc: { total_of_this: -1 } }
  );
  if (nft.copy_of_original && nft.copy_of_original !== nft.copy_of) {
    await NFTModel.updateOne(
      { id: nft.copy_of_original, chain_id: nft.chain_id, ...MINTED_NFT_FILTER },
      { $inc: { total_of_this: -1 } }
    );
  }
}

/** Records a mint that did not complete; a definitive failure releases what a copy reserved. */
async function recordMintFailure(nft: INFT, failure: NftMintError) {
  await NFTModel.updateOne(
    { _id: nft._id },
    {
      $set: {
        mint_status: failure.outcome,
        mint_error: failure.message.slice(0, 500),
        ...(failure.txHash && { trxId: failure.txHash })
      }
    }
  );
  if (failure.outcome === 'failed' && !nft.original) await releaseCopyCounters(nft);
}

/**
 * Resolves the user's mints whose result was unknown, from their receipt.
 *
 * @returns false while one is still unresolved: a new mint must not start, it could duplicate it.
 */
export async function resolveUnknownMints(channelUserId: string, rpc: string): Promise<boolean> {
  const unknown = await NFTModel.find({ channel_user_id: channelUserId, mint_status: 'unknown' });
  if (unknown.length === 0) return true;
  const provider = new ethers.providers.JsonRpcProvider(rpc);
  let resolved = true;
  for (const nft of unknown) {
    const receipt = await provider.getTransactionReceipt(nft.trxId).catch(() => null);
    if (!receipt) {
      resolved = false;
      continue;
    }
    const transfer =
      receipt.status === 1
        ? receipt.logs.find((l) => l.topics[0] === ERC721_TRANSFER_TOPIC && l.topics.length === 4)
        : undefined;
    if (transfer) {
      await NFTModel.updateOne(
        { _id: nft._id, mint_status: 'unknown' },
        {
          $set: {
            mint_status: 'minted',
            id: ethers.BigNumber.from(transfer.topics[3]).toString(),
            minted_contract_address: transfer.address
          }
        }
      );
    } else {
      await recordMintFailure(
        nft,
        new NftMintError(
          receipt.status === 1 ? 'No Transfer event in the mint transaction' : 'Mint reverted',
          'failed',
          nft.trxId
        )
      );
    }
  }
  return resolved;
}

/**
 * Mints an NFT on the Ethereum network.
 * @param {string} recipientAddress - The address to receive the minted NFT.
 * @param {string} name - The name of the NFT.
 * @param {string} description - The description of the NFT.
 * @param {string} image - The URL of the image associated with the NFT.
 * @returns {Promise<{ receipt: ethers.ContractReceipt, tokenId: ethers.BigNumber }>} An object containing
 * the transaction receipt and the minted token ID.
 * @throws {Error} If minting fails.
 */
const mintNftOriginal = async (
  recipientAddress: string,
  bddIdToUseAsUri: string
): Promise<NFTMintData> => {
  let txHash: string | undefined;
  try {
    const networkConfig = await mongoBlockchainService.getNetworkConfig(DEFAULT_CHAIN_ID);
    const provider = new ethers.providers.JsonRpcProvider(networkConfig.rpc);
    const bs = secService.get_bs(provider);
    const contractABI: ethers.ContractInterface = await getChatterPayNFTABI();
    const nftContract = new ethers.Contract(
      networkConfig.contracts.chatterNFTAddress,
      contractABI,
      bs
    );

    Logger.log(
      'mintNftOriginal',
      recipientAddress,
      networkConfig.contracts.chatterNFTAddress,
      networkConfig.rpc,
      bs.address
    );

    const gasLimit = await gasService.getDynamicGas(nftContract, 'mintOriginal', [
      recipientAddress,
      bddIdToUseAsUri
    ]);

    // 20% buffer over the current gas price: on EIP-1559 networks the base fee can tick up
    // between estimation and broadcast, causing "max fee per gas less than block base fee".
    const gasPrice = (await provider.getGasPrice()).mul(120).div(100);
    const tx = await nftContract.mintOriginal(recipientAddress, bddIdToUseAsUri, {
      gasLimit,
      gasPrice
    });
    txHash = tx.hash;

    Logger.log('mintNftOriginal', 'Transaction sent: ', tx.hash);
    await NFTModel.updateOne({ _id: bddIdToUseAsUri }, { $set: { trxId: tx.hash } });

    const receipt = await tx.wait();
    Logger.log('mintNftOriginal', 'Transaction confirmed: ', receipt.transactionHash);

    const event = receipt.events?.find((e: { event: string }) => e.event === 'Transfer');

    if (!event) {
      throw new Error('Minted event not found in transaction receipt');
    }

    const tokenId = event.args?.tokenId;
    Logger.log('mintNftOriginal', 'Token ID minted: ', tokenId.toString());

    return { receipt, tokenId, contractAddress: networkConfig.contracts.chatterNFTAddress };
  } catch (error) {
    Logger.error('mintNftOriginal', error);
    throw classifyMintError(error, txHash);
  }
};

const mintNftCopy = async (
  recipientAddress: string,
  originalTOkenId: string,
  bddIdToUseAsUri: string
): Promise<NFTMintData> => {
  let txHash: string | undefined;
  try {
    const networkConfig = await mongoBlockchainService.getNetworkConfig(DEFAULT_CHAIN_ID);
    const provider = new ethers.providers.JsonRpcProvider(networkConfig.rpc);
    const bs = secService.get_bs(provider);
    const contractABI: ethers.ContractInterface = await getChatterPayNFTABI();
    const nftContract = new ethers.Contract(
      networkConfig.contracts.chatterNFTAddress,
      contractABI,
      bs
    );

    Logger.log(
      'mintNftCopy',
      recipientAddress,
      networkConfig.contracts.chatterNFTAddress,
      networkConfig.rpc,
      bs.address
    );

    const gasLimit = await gasService.getDynamicGas(nftContract, 'mintCopy', [
      recipientAddress,
      parseInt(originalTOkenId, 10),
      bddIdToUseAsUri
    ]);

    // 20% buffer over the current gas price: on EIP-1559 networks the base fee can tick up
    // between estimation and broadcast, causing "max fee per gas less than block base fee".
    const gasPrice = (await provider.getGasPrice()).mul(120).div(100);
    const tx = await nftContract.mintCopy(
      recipientAddress,
      parseInt(originalTOkenId, 10),
      bddIdToUseAsUri,
      { gasLimit, gasPrice }
    );

    txHash = tx.hash;
    Logger.log('mintNftCopy', 'Transaction sent: ', tx.hash);
    await NFTModel.updateOne({ _id: bddIdToUseAsUri }, { $set: { trxId: tx.hash } });

    const receipt = await tx.wait();
    Logger.log('mintNftCopy', 'Transaction confirmed: ', receipt.transactionHash);

    const event = receipt.events?.find((e: { event: string }) => e.event === 'Transfer');
    if (!event) {
      throw new Error('Minted event not found in transaction receipt');
    }

    const tokenId = event.args?.tokenId;
    Logger.log('mintNftCopy', 'NFT Copy ID minted: ', tokenId.toString());

    return { receipt, tokenId, contractAddress: networkConfig.contracts.chatterNFTAddress };
  } catch (error) {
    Logger.error('mintNftCopy', error);
    throw classifyMintError(error, txHash);
  }
};

/**
 * Handles the minting of a new NFT.
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object.
 * @returns {Promise<boolean>} True if minting was successful.
 */
export const generateNftOriginal = async (
  request: FastifyRequest<{
    Body: generateNftOriginalInputs;
    Querystring?: { lastBotMsgDelaySeconds?: number };
  }>,
  reply: FastifyReply
  // eslint-disable-next-line consistent-return
) => {
  let logKey = `[op:mintNft:${''}]`;
  if (!request.body) {
    return returnErrorResponse(
      'generateNftOriginal',
      logKey,
      reply,
      400,
      'You have to send a body with this request'
    );
  }

  const { channel_user_id, url, description, latitude, longitude } = request.body;
  const lastBotMsgDelaySeconds = request.query?.lastBotMsgDelaySeconds || 0;

  if (!channel_user_id || !url || !description) {
    return returnErrorResponse(
      'generateNftOriginal',
      logKey,
      reply,
      400,
      'Missing parameters in body. You have to send: channel_user_id, url, description, latitude, longitude'
    );
  }

  if (!isValidPhoneNumber(channel_user_id)) {
    return returnErrorResponse(
      'generateNftOriginal',
      logKey,
      reply,
      400,
      `'${channel_user_id}' is invalid. 'channel_user_id' parameter must be a phone number (without spaces or symbols)`
    );
  }

  logKey = `[op:mintNft:${channel_user_id}]`;
  if (!isValidUrl(url)) {
    return returnErrorResponse(
      'generateNftOriginal',
      logKey,
      reply,
      400,
      'The provided URL is not valid.'
    );
  }

  const urlRejection = await checkImageUrl(url);
  if (urlRejection) {
    // must return 200, so the bot displays the message instead of an error!
    return returnSuccessResponse(
      reply,
      urlRejection === 'short_url'
        ? 'Short Url not allowed'
        : 'The image could not be downloaded from the provided URL'
    );
  }

  const fromUser: IUser | null = await getUser(channel_user_id);
  const userWalletByChainId: IUserWallet | null = await getUserWallet(
    channel_user_id,
    DEFAULT_CHAIN_ID
  );
  if (!fromUser || !userWalletByChainId) {
    const { message: walletNotCreatedMessage } = await getNotificationTemplate(
      channel_user_id,
      NotificationEnum.wallet_not_created
    );
    Logger.info('generateNftOriginal', logKey, walletNotCreatedMessage);
    // must return 200, so the bot displays the message instead of an error!
    return returnSuccessResponse(reply, walletNotCreatedMessage);
  }

  const userOperations = await hasPhoneAnyOperationInProgress(channel_user_id);
  if (userOperations) {
    const { message } = await getNotificationTemplate(
      channel_user_id,
      NotificationEnum.concurrent_operation
    );
    await persistNotification(channel_user_id, message, NotificationEnum.concurrent_operation);

    const validationError = `Concurrent mint original NFT for wallet ${userWalletByChainId.wallet_proxy}, phone: ${channel_user_id}.`;
    Logger.log('generateNftOriginal', logKey, `generateNftOriginal: ${validationError}`);

    // must return 200, so the bot displays the message instead of an error!
    return returnSuccessResponse(reply, message);
  }

  // A previous mint whose result is unknown could still appear on-chain: no new one until resolved
  if (!(await resolveUnknownMints(channel_user_id, request.server.networkConfig.rpc))) {
    const { message } = await getNotificationTemplate(
      channel_user_id,
      NotificationEnum.concurrent_operation
    );
    Logger.warn('generateNftOriginal', logKey, 'A previous mint is still unresolved');
    // must return 200, so the bot displays the message instead of an error!
    return returnSuccessResponse(reply, message);
  }

  const userReachedOpLimit = await userReachedOperationLimit(
    request.server.networkConfig,
    channel_user_id,
    'mint_nft'
  );
  if (userReachedOpLimit) {
    const { message } = await getNotificationTemplate(
      channel_user_id,
      NotificationEnum.daily_limit_reached
    );
    Logger.info('generateNftOriginal', logKey, `${message}`);

    await persistNotification(channel_user_id, message, NotificationEnum.daily_limit_reached);

    // must return 200, so the bot displays the message instead of an error!
    return returnSuccessResponse(reply, message);
  }

  await openOperation(channel_user_id, ConcurrentOperationsEnum.MintNft);

  // optimistic response
  Logger.log('generateNftOriginal', logKey, 'sending notification: operation in progress');
  const { message: operationInProgressMessage } = await getNotificationTemplate(
    channel_user_id,
    NotificationEnum.operation_in_progress
  );
  await returnSuccessResponse(reply, operationInProgressMessage);

  let processedImage;
  try {
    Logger.info('generateNftOriginal', logKey, 'Fetching NFT image');
    processedImage = await downloadAndProcessImage(url);
  } catch (error) {
    await closeOperation(channel_user_id, ConcurrentOperationsEnum.MintNft);
    Logger.error(
      'generateNftOriginal',
      logKey,
      'Error downloading the NFT image:',
      (error as Error).message
    );
    await sendInternalErrorNotification(channel_user_id, lastBotMsgDelaySeconds);
    return Promise.resolve();
  }

  // Save the initial NFT details in the database.
  let mongoData;
  try {
    Logger.info('generateNftOriginal', logKey, 'Saving NFT Data into MongoDB');
    mongoData = await NFTModel.create({
      channel_user_id,
      wallet: userWalletByChainId.wallet_proxy,
      id: '0', // tbc later nftData.tokenId.toString(),
      trxId: '0', // tbc later nftData.receipt.transactionHash,
      timestamp: new Date(),
      original: true,
      total_of_this: 1,
      copy_of: null,
      copy_of_original: null,
      copy_order: 1,
      copy_order_original: 1,
      minted_contract_address: '0x', // tbc later nftData.contractAddress,
      mint_status: 'pending',
      metadata: {
        image_url: {
          gcp: url || '',
          ipfs: ''
        },
        description: description || '',
        geolocation: {
          latitude: latitude || '',
          longitude: longitude || ''
        }
      },
      chain_id: request.server.networkConfig.chainId
    });
  } catch (error) {
    await closeOperation(channel_user_id, ConcurrentOperationsEnum.MintNft);
    Logger.error(
      'generateNftOriginal',
      logKey,
      'Error saving NFT data into DB.',
      (error as Error).message
    );
    return Promise.resolve(); // If the initial creation fails, it makes no sense to continue.
  }

  let nftMintData: NFTMintData;
  try {
    nftMintData = await mintNftOriginal(
      userWalletByChainId.wallet_proxy,
      // @ts-expect-error
      (mongoData._id as ObjectId).toString()
    );
  } catch (error) {
    const failure = error instanceof NftMintError ? error : classifyMintError(error);
    await recordMintFailure(mongoData, failure);
    await closeOperation(channel_user_id, ConcurrentOperationsEnum.MintNft);
    Logger.error('generateNftOriginal', logKey, `Error minting NFT (${failure.outcome})`, error);
    // An unknown result may still mint: only a definitive failure is reported to the user
    if (failure.outcome === 'failed') {
      await sendInternalErrorNotification(channel_user_id, lastBotMsgDelaySeconds);
    }
    return Promise.resolve();
  }
  const nftMintedId = nftMintData.tokenId.toString();

  // Update in bdd trxId and tokenId
  try {
    Logger.info('generateNftOriginal', logKey, 'Updating tokenId and trxId in the database');
    await NFTModel.updateOne(
      { _id: mongoData._id },
      {
        $set: {
          id: nftMintedId,
          trxId: nftMintData.receipt.transactionHash || '',
          minted_contract_address: nftMintData.contractAddress,
          mint_status: 'minted'
        }
      }
    );
  } catch (error) {
    Logger.error(
      'generateNftOriginal',
      logKey,
      'Error updating NFT in bdd',
      (error as Error).message
    );
  }

  const fileName = `${channel_user_id.toString()}_${Date.now()}.jpg`;
  let ipfsImageUrl = '';

  try {
    ipfsImageUrl = await ipfsService.uploadToIpfs(processedImage, fileName);
  } catch (error) {
    Logger.warn(
      'generateNftOriginal',
      logKey,
      'Error uploading the image to IPFS:',
      (error as Error).message
    );
    // No error is thrown here to continue with the process
  }

  // Update IPFS URL in bdd
  try {
    Logger.info('generateNftOriginal', logKey, 'Updating IPFS URL in the database');
    await NFTModel.updateOne(
      { _id: mongoData._id },
      {
        $set: {
          'metadata.image_url.ipfs': ipfsImageUrl || ''
        }
      }
    );
  } catch (error) {
    Logger.error(
      'generateNftOriginal',
      logKey,
      'Error updating NFT in bdd',
      (error as Error).message
    );
  }

  await mongoUserService.updateUserOperationCounter(channel_user_id, 'mint_nft');

  await closeOperation(channel_user_id, ConcurrentOperationsEnum.MintNft);

  if (lastBotMsgDelaySeconds > 0) {
    Logger.log(
      'generateNftOriginal',
      logKey,
      `Delaying bot notification ${lastBotMsgDelaySeconds} seconds.`
    );
    await delaySeconds(lastBotMsgDelaySeconds);
  }
  await sendMintNotification(userWalletByChainId.wallet_proxy, channel_user_id, nftMintedId);
  Logger.log('generateNftOriginal', logKey, 'NFT minting end.');
};

/**
 * Mints an existing NFT for a user.
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object.
 * @returns {Promise<boolean>} True if minting was successful.
 */
export const generateNftCopy = async (
  request: FastifyRequest<{
    Body: generateNftCopyInputs;
    Querystring?: { lastBotMsgDelaySeconds?: number };
  }>,
  reply: FastifyReply
  // eslint-disable-next-line consistent-return
) => {
  let logKey = `[op:mintNftCopy:${''}]`;
  try {
    if (!request.body) {
      return await returnErrorResponse(
        'generateNftCopy',
        logKey,
        reply,
        400,
        'You have to send a body with this request'
      );
    }

    const { channel_user_id, id } = request.body;
    const lastBotMsgDelaySeconds = request.query?.lastBotMsgDelaySeconds || 0;

    if (!channel_user_id) {
      return await returnErrorResponse(
        'generateNftCopy',
        logKey,
        reply,
        400,
        'Missing parameters in body. You have to send: channel_user_id'
      );
    }

    if (!isValidPhoneNumber(channel_user_id)) {
      return await returnErrorResponse(
        'generateNftCopy',
        logKey,
        reply,
        400,
        `'${channel_user_id}' is invalid. 'channel_user_id' parameter must be a phone number (without spaces or symbols)`
      );
    }

    logKey = `[op:mintNftCopy:${channel_user_id}]`;

    // Verify that the NFT to copy exists
    const nfts: INFT[] = await NFTModel.find({
      id,
      chain_id: request.server.networkConfig.chainId,
      ...MINTED_NFT_FILTER
    });
    if (!nfts || nfts.length === 0) {
      const msgError = `NFT with id ${id} not found`;
      Logger.info('generateNftCopy', logKey, `${msgError}`);
      // must return 200, so the bot displays the message instead of an error!
      return await returnSuccessResponse(reply, msgError);
    }
    const nftCopyOf = nfts[0];

    const userOperations = await hasPhoneAnyOperationInProgress(channel_user_id);
    if (userOperations) {
      const { message } = await getNotificationTemplate(
        channel_user_id,
        NotificationEnum.concurrent_operation
      );
      await persistNotification(channel_user_id, message, NotificationEnum.concurrent_operation);

      const validationError = `Concurrent mint copy NFT for phone: ${channel_user_id}.`;
      Logger.info('generateNftCopy', logKey, `${validationError}`);
      // must return 200, so the bot displays the message instead of an error!
      return await returnSuccessResponse(reply, message);
    }

    // A previous mint whose result is unknown could still appear on-chain: no new one until resolved
    if (!(await resolveUnknownMints(channel_user_id, request.server.networkConfig.rpc))) {
      const { message } = await getNotificationTemplate(
        channel_user_id,
        NotificationEnum.concurrent_operation
      );
      Logger.warn('generateNftCopy', logKey, 'A previous mint is still unresolved');
      // must return 200, so the bot displays the message instead of an error!
      return await returnSuccessResponse(reply, message);
    }

    const userReachedOpLimit = await userReachedOperationLimit(
      request.server.networkConfig,
      channel_user_id,
      'mint_nft_copy'
    );
    if (userReachedOpLimit) {
      const { message } = await getNotificationTemplate(
        channel_user_id,
        NotificationEnum.daily_limit_reached
      );

      await persistNotification(channel_user_id, message, NotificationEnum.daily_limit_reached);

      Logger.info('generateNftOriginal', logKey, `${message}`);
      // must return 200, so the bot displays the message instead of an error!
      return await returnSuccessResponse(reply, message);
    }

    // optimistic response
    Logger.log('generateNftOriginal', logKey, 'sending notification: operation in progress');
    const { message: operationInProgressMessage } = await getNotificationTemplate(
      channel_user_id,
      NotificationEnum.operation_in_progress
    );
    await returnSuccessResponse(reply, operationInProgressMessage);

    await openOperation(channel_user_id, ConcurrentOperationsEnum.MintNftCopy);

    // search by NFT original
    let copy_of_original = nftCopyOf.id;
    let copy_order_original = nftCopyOf.total_of_this + 1;

    if (!nftCopyOf.original) {
      // If it is being copied from a copy, then the original is sought.
      Logger.log('generateNftCopy', logKey, 'Searching by nft original.');
      const nftOriginal: INFT | null = await NFTModel.findOne({
        id: nftCopyOf.copy_of_original,
        chain_id: request.server.networkConfig.chainId,
        ...MINTED_NFT_FILTER
      });
      if (nftOriginal) {
        copy_of_original = nftOriginal.id;
        copy_order_original = nftOriginal.total_of_this + 1;

        // update total_of_this in the ORIGINAL NFT
        Logger.log('generateNftCopy', logKey, 'Updating original NFT total_of_this field.');
        await NFTModel.updateOne({ _id: nftOriginal._id }, { $inc: { total_of_this: 1 } });
      }
    }

    Logger.log('generateNftCopy', logKey, 'Saving NFT copy in database');
    const fastify = request.server;
    const chatterpayProxyAddress: string = fastify.networkConfig.contracts.chatterPayAddress;
    const { factoryAddress } = fastify.networkConfig.contracts;
    const user: IUser = await getOrCreateUser(
      channel_user_id,
      chatterpayProxyAddress,
      factoryAddress
    );
    const userWallet: IUserWallet | null = getUserWalletByChainId(user.wallets, DEFAULT_CHAIN_ID);
    if (!userWallet) {
      await closeOperation(channel_user_id, ConcurrentOperationsEnum.MintNftCopy);
      return await returnErrorResponse(
        'generateNftCopy',
        logKey,
        reply,
        400,
        'Wallet User doesnt exists.'
      );
    }

    const mongoData = await NFTModel.create({
      id: '0', // update later nftData.tokenId,
      trxId: '0', // update later nftData.receipt.transactionHash,
      channel_user_id,
      timestamp: new Date(),
      original: false,
      total_of_this: 1,
      copy_of: nftCopyOf.id,
      copy_order: nftCopyOf.total_of_this + 1,
      copy_of_original,
      copy_order_original,
      minted_contract_address: '0x',
      mint_status: 'pending',
      wallet: userWallet.wallet_proxy,
      metadata: nftCopyOf.metadata ? nftCopyOf.metadata : defaultMetadata,
      chain_id: fastify.networkConfig.chainId
    });

    // update total_of_this in the copied NFT
    Logger.log('generateNftCopy', logKey, 'Updating copied NFT total_of_this field.');
    await NFTModel.updateOne({ _id: nftCopyOf._id }, { $inc: { total_of_this: 1 } });

    // mint
    let nftMintData: NFTMintData;
    try {
      nftMintData = await mintNftCopy(
        userWallet.wallet_proxy,
        nftCopyOf.id,
        // @ts-expect-error
        (mongoData._id as ObjectId).toString()
      );
    } catch (error) {
      const failure = error instanceof NftMintError ? error : classifyMintError(error);
      await recordMintFailure(mongoData, failure);
      await closeOperation(channel_user_id, ConcurrentOperationsEnum.MintNftCopy);
      Logger.error('generateNftCopy', logKey, `Error minting NFT copy (${failure.outcome})`, error);
      // An unknown result may still mint: only a definitive failure is reported to the user
      if (failure.outcome === 'failed') {
        await sendInternalErrorNotification(channel_user_id, lastBotMsgDelaySeconds);
      }
      return await Promise.resolve();
    }

    // update in bdd trxId and tokenId
    await NFTModel.updateOne(
      { _id: mongoData._id },
      {
        $set: {
          id: nftMintData.tokenId.toString(),
          trxId: nftMintData.receipt.transactionHash || '',
          minted_contract_address: nftMintData.contractAddress,
          mint_status: 'minted'
        }
      }
    );

    await mongoUserService.updateUserOperationCounter(channel_user_id, 'mint_nft_copy');

    await closeOperation(channel_user_id, ConcurrentOperationsEnum.MintNftCopy);

    if (lastBotMsgDelaySeconds > 0) {
      Logger.log(
        'generateNftCopy',
        logKey,
        `Delaying bot notification ${lastBotMsgDelaySeconds} seconds.`
      );
      await delaySeconds(lastBotMsgDelaySeconds);
    }
    await sendMintNotification(
      userWallet.wallet_proxy,
      channel_user_id,
      nftMintData.tokenId.toString()
    );

    Logger.log('generateNftCopy', logKey, 'NFT copy end.');
  } catch (error) {
    Logger.error('generateNftCopy', logKey, (error as Error).message);
  }
};

/**
 * Retrieves an NFT by its ID.
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object.
 */
export const getNftById = async (
  request: FastifyRequest<{
    Params: {
      id: number;
    };
  }>,
  reply: FastifyReply
  // eslint-disable-next-line consistent-return
): Promise<void> => {
  try {
    const { id } = request.params;

    const nft = (
      await NFTModel.find({
        id,
        chain_id: request.server.networkConfig.chainId,
        ...MINTED_NFT_FILTER
      })
    )?.[0];

    if (nft) {
      return await returnSuccessResponse(reply, 'NFT found', {
        image: nft.metadata.image_url,
        description: nft.metadata.description
      });
    }
    return await returnErrorResponse('getNftById', '', reply, 404, 'NFT not found');
  } catch (error) {
    Logger.error('getNftById', error);
    return returnErrorResponse500('getNftById', '', reply);
  }
};

/**
 * Retrieves the last NFT for a user and redirects to a WhatsApp link.
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object.
 */
export const getLastNFT = async (
  request: FastifyRequest<{
    Querystring: {
      channel_user_id: string;
    };
  }>,
  reply: FastifyReply
  // eslint-disable-next-line consistent-return
): Promise<void> => {
  try {
    const { channel_user_id } = request.query;

    if (!channel_user_id) {
      return await returnErrorResponse(
        'getLastNFT',
        '',
        reply,
        400,
        'Missing parameters in body. You have to send: channel_user_id'
      );
    }

    if (!isValidPhoneNumber(channel_user_id)) {
      return await returnErrorResponse(
        'getLastNFT',
        '',
        reply,
        400,
        `'channel_user_id' parameter must be a phone number (without spaces or symbols)`
      );
    }

    const nft = await NFTModel.findOne({
      channel_user_id,
      chain_id: request.server.networkConfig.chainId,
      ...MINTED_NFT_FILTER
    }).sort({ timestamp: -1 });

    if (!nft) {
      return await returnErrorResponse('getLastNFT', '', reply, 404, 'NFT not found');
    }

    // Check postman requests
    const isPostman = request.headers['user-agent']?.includes('Postman');

    const returnUrl = `${WHATSAPP_API_URL}/send/?phone=${CHATIZALO_PHONE_NUMBER}&text=Me%20gustar%C3%ADa%20mintear%20el%20NFT%20${nft.id}`;

    if (isPostman) {
      return await returnSuccessResponse(reply, 'URL para compartir el NFT', { url: returnUrl });
    }

    reply.redirect(returnUrl);
  } catch (error) {
    Logger.error('getLastNFT', error);
    return returnErrorResponse500('getLastNFT', '', reply);
  }
};

/**
 * Retrieves all NFTs for a given phone number.
 * @param {string} phone_number - The phone number to retrieve NFTs for.
 * @returns {Promise<{count: number, nfts: NFTInfo[]}>} The count and list of NFTs.
 * @throws {Error} If there's an error retrieving the NFTs.
 */
export const getPhoneNFTs = async (
  phone_number: string
): Promise<{ count: number; nfts: NFTInfo[] }> => {
  try {
    const nfts = await NFTModel.find({ channel_user_id: phone_number, ...MINTED_NFT_FILTER });

    // A user may hold NFTs minted on more than one network, and a token id only
    // identifies an NFT within its own. Resolve the marketplace of each NFT from
    // the chain it was minted on, not from the network the app runs on now.
    const chainIds = [...new Set(nfts.map((nft: INFT) => nft.chain_id ?? DEFAULT_CHAIN_ID))];
    const networkConfigs = new Map<number, IBlockchain>();
    await Promise.all(
      chainIds.map(async (chainId) => {
        try {
          networkConfigs.set(chainId, await mongoBlockchainService.getNetworkConfig(chainId));
        } catch (error) {
          Logger.warn(
            'getPhoneNFTs',
            `No network configuration for chain ${chainId}, its NFTs will have no marketplace url`,
            (error as Error).message
          );
        }
      })
    );

    return {
      count: nfts.length,
      nfts: nfts.map((nft: INFT) => {
        const networkConfig = networkConfigs.get(nft.chain_id ?? DEFAULT_CHAIN_ID);
        const contractAddress =
          nft.minted_contract_address || networkConfig?.contracts.chatterNFTAddress || '';

        return {
          description: nft.metadata.description,
          url: networkConfig
            ? `${networkConfig.marketplaceOpenseaUrl}/${contractAddress}/${nft.id}`
            : ''
        };
      })
    };
  } catch (error) {
    Logger.error('getPhoneNFTs', error);
    throw new Error('Internal Server Error');
  }
};

/**
 * Retrieves all NFTs for a given user.
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object.
 * @returns {Promise<{count: number, nfts: NFTInfo[]}>} The count and list of NFTs.
 */
export const getAllNFTs = async (
  request: FastifyRequest<{ Querystring: { channel_user_id: string } }>,
  reply: FastifyReply
): Promise<{ count: number; nfts: NFTInfo[] }> => {
  const { channel_user_id: phone_number } = request.query;

  if (!isValidPhoneNumber(phone_number)) {
    return returnErrorResponse(
      'getAllNFTs',
      '',
      reply,
      400,
      `'channel_user_id' parameter must be a phone number (without spaces or symbols)`
    );
  }

  const result = await getPhoneNFTs(phone_number);

  return returnSuccessResponse(reply, 'NFTs fetched successfully', result);
};

/** Fields of an NFT document that `GET /nft_info/:tokenId` answers with. */
export interface NftInfoView {
  id: string;
  chain_id: number;
  minted_contract_address: string;
  original: boolean;
  total_of_this: number;
  copy_of: string | null;
  copy_order: number;
  copy_of_original: string | null;
  copy_order_original: number;
  description: string;
  timestamp: Date;
}

/**
 * Builds the view of an NFT that `GET /nft_info/:tokenId` returns.
 *
 * An allowlist rather than a projection that removes fields: the holder's phone
 * (`channel_user_id`), wallet, transaction hash, geolocation, image URLs and any field added to the
 * document later stay on the server unless they are named here.
 *
 * @param nft - The NFT document.
 * @returns The fields the endpoint publishes.
 */
export const toNftInfoView = (nft: INFT): NftInfoView => ({
  id: nft.id,
  chain_id: nft.chain_id,
  minted_contract_address: nft.minted_contract_address,
  original: nft.original,
  total_of_this: nft.total_of_this,
  copy_of: nft.copy_of ?? null,
  copy_order: nft.copy_order,
  copy_of_original: nft.copy_of_original ?? null,
  copy_order_original: nft.copy_order_original,
  description: nft.metadata.description,
  timestamp: nft.timestamp
});

/**
 * Retrieves the NFT information by its token ID.
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object.
 * @returns {Promise<void>} The original NFT with its copies, or the copy with its original, each
 *   reduced to {@link NftInfoView}.
 */
export const getNftList = async (
  request: FastifyRequest<{
    Params: {
      tokenId: number;
    };
  }>,
  reply: FastifyReply
): Promise<void> => {
  const { tokenId } = request.params;
  try {
    const chain_id = request.server.networkConfig.chainId;
    const nfts = await NFTModel.find({ id: tokenId, chain_id, ...MINTED_NFT_FILTER });

    if (nfts.length === 0) {
      return await returnErrorResponse('getNftList', '', reply, 400, 'NFT not found');
    }

    const nft = nfts[0];
    if (nft.original) {
      const copies = await NFTModel.find({
        copy_of: tokenId.toString(),
        chain_id,
        ...MINTED_NFT_FILTER
      });
      return await returnSuccessResponse(reply, 'Original NFT found', {
        original: toNftInfoView(nft),
        copies: copies.map(toNftInfoView)
      });
    }

    const originalNft = (
      await NFTModel.find({ id: nft.copy_of, chain_id, ...MINTED_NFT_FILTER })
    )?.[0];
    return await returnSuccessResponse(reply, 'Original NFT found', {
      original: originalNft ? toNftInfoView(originalNft) : null,
      copy: toNftInfoView(nft)
    });
  } catch (error) {
    Logger.error('getNftList', error);
    return returnErrorResponse500('getNftList', '', reply);
  }
};

/**
 * Retrieves the NFT metadata required by the smart contract to be displayed on OpenSea.
 *
 * Public: it is the target of the token's `tokenURI`. It carries no geolocation and no storage
 * URLs among its attributes; copies share the original's metadata, so a location there would be
 * published on every copy held by other users. Only minted NFTs are answered.
 *
 * @param {FastifyRequest} request - The Fastify request object.
 * @param {FastifyReply} reply - The Fastify reply object.
 * @returns {Promise<void>} The NFT metadata required by openSea.
 */
export const getNftMetadataRequiredByOpenSea = async (
  request: FastifyRequest<{
    Params: {
      id: string; // the bdd _id!
    };
  }>,
  reply: FastifyReply
): Promise<void> => {
  // Here, it should search by the _id, as the NFT is minted with that data!
  // mintNftOriginal(address_of_user!, (mongoData._id as ObjectId).toString())
  const { id: bddId } = request.params;

  const cachedData = cacheService.get<string>(CacheNames.OPENSEA, `metadata-opensea-${bddId}`);

  if (cachedData) {
    return reply.status(200).send(cachedData);
  }

  const emptyResponse = {
    id: bddId,
    name: 'Chatterpay',
    description: '',
    image: defaultNftImage,
    attributes: [
      {
        trait_type: 'opensea TokenId',
        value: bddId
      },
      {
        trait_type: 'First Owner',
        value: ''
      },
      {
        trait_type: 'Original',
        value: ''
      },
      {
        trait_type: 'Copy of ID',
        value: ''
      },
      {
        trait_type: 'Order from Copy',
        value: ''
      },
      {
        trait_type: 'Copy of Original ID',
        value: ''
      },
      {
        trait_type: 'Order from Original',
        value: ''
      },
      {
        display_type: 'date',
        trait_type: 'Creation Date',
        value: ''
      }
    ]
  };

  try {
    if (!mongoose.Types.ObjectId.isValid(bddId)) {
      // Use standard reply.status in place of the returnSuccessResponse function, as it is called from
      // OpenSea which requires this format.
      return await reply.status(200).send(emptyResponse);
    }

    const objectId = new mongoose.Types.ObjectId(bddId);
    // A document whose mint is pending, failed or unresolved answers the empty metadata, like an
    // unknown id: its description and image were never published.
    const nfts: INFT[] = await NFTModel.find({ _id: objectId, ...MINTED_NFT_FILTER });

    if (nfts.length === 0) {
      // Use standard reply.status in place of the returnSuccessResponse function, as it is called from
      // OpenSea which requires this format.
      return await reply.status(200).send(emptyResponse);
    }

    const nft: INFT = nfts[0];

    const response = {
      id: nft._id,
      name: 'Chatterpay',
      description: nft.metadata.description,
      image: nft.metadata.image_url.gcp ?? defaultNftImage,
      attributes: [
        {
          trait_type: 'opensea TokenId',
          value: nft.id
        },
        {
          trait_type: 'First Owner',
          value: nft.wallet
        },
        {
          trait_type: 'Original',
          value: nft.original
        },
        {
          trait_type: 'Copy of ID',
          value: nft.copy_of ?? ''
        },
        {
          trait_type: 'Order from Copy',
          value: nft.copy_order.toString()
        },
        {
          trait_type: 'Copy of Original ID',
          value: nft.copy_of_original ?? ''
        },
        {
          trait_type: 'Order from Original',
          value: nft.copy_order_original.toString()
        },
        {
          display_type: 'date',
          trait_type: 'Creation Date',
          value: nft.timestamp
        }
      ]
    };

    cacheService.set(CacheNames.OPENSEA, `metadata-opensea-${bddId}`, response);

    // Use standard reply.status in place of the returnSuccessResponse function, as it is called from
    // OpenSea which requires this format.
    return await reply.status(200).send(response);
  } catch (error) {
    Logger.error('getNftMetadataRequiredByOpenSea', error);
    // Use standard reply.status in place of the returnSuccessResponse function, as it is called from
    // OpenSea which requires this format.
    // avoid opensea receive error!
    return reply.status(200).send(emptyResponse);
  }
};
