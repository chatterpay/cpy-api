/**
 * Polymarket Client Service
 *
 * Manages CLOB client instances, API credential lifecycle, and encryption.
 * Each user gets their own authenticated CLOB client derived from their EOA wallet.
 *
 * @see https://docs.polymarket.com/api-reference/authentication
 */

import { type ApiKeyCreds, ClobClient, SignatureTypeV2 } from '@polymarket/clob-client-v2';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { Wallet } from 'ethers';

import {
  $S,
  POLYMARKET_CHAIN_ID,
  POLYMARKET_CLOB_API_URL,
  POLYMARKET_CREDENTIALS_SALT
} from '../../config/constants';
import { Logger } from '../../helpers/loggerHelper';
import { deriveLabeledKey } from '../../helpers/secretKeyHelper';
import type { IUser } from '../../models/userModel';
import { UserModel } from '../../models/userModel';
import { deriveSafeAddress } from './polymarketRelayerService';

const LOG_PREFIX = 'polymarketClientService';

/**
 * The stored Polymarket account belongs to an EOA the user no longer signs with.
 *
 * The CLOB binds an API key to the signer that derived it and only accepts the deposit wallet that
 * is canonical for that signer, so every call fails with 401 once the EOA changes. Recovering means
 * rebuilding the account for the new signer, which is not automatic: the old deposit wallet may
 * still hold funds, so a human has to move them first.
 */
export class PolymarketAccountMismatchError extends Error {
  constructor(
    readonly storedSigner: string,
    readonly currentSigner: string,
    readonly funderAddress: string
  ) {
    super(
      `Polymarket account belongs to signer ${storedSigner} but the user now signs with ${currentSigner} ` +
        `(deposit wallet ${funderAddress}). Credentials and deposit wallet must be rebuilt for the new signer.`
    );
    this.name = 'PolymarketAccountMismatchError';
  }
}

// ============================================================================
// Encryption Helpers (AES-256-GCM)
// ============================================================================

/**
 * Credentials are encrypted with a key derived from `POLYMARKET_CREDENTIALS_SALT` under this
 * label and stored as `v2:iv:authTag:ciphertext`. The secret is held by the backend only, so a
 * compromise of another service with database access does not open them.
 *
 * The prefix identifies the key. Changing the secret or the label makes every `v2` value
 * unreadable, so a rotation adds a new prefix for the new key and keeps the previous one as a
 * read-only key re-encrypted on use, as the legacy format is handled below.
 */
const CREDENTIALS_KEY_LABEL = 'polymarket-api-credentials';
const CURRENT_FORMAT_PREFIX = 'v2';
const GCM_AUTH_TAG_LENGTH = 16;

function currentEncryptionKey(): Buffer {
  return deriveLabeledKey(
    'POLYMARKET_CREDENTIALS_SALT',
    POLYMARKET_CREDENTIALS_SALT,
    CREDENTIALS_KEY_LABEL
  );
}

/**
 * Throws when the key for new credentials cannot be derived. Called at startup so a deployment
 * without the secret stops there instead of failing account creation after the relayer calls.
 */
export function assertPolymarketCredentialsKeyConfigured(): void {
  currentEncryptionKey();
}

/**
 * Key of the `iv:authTag:ciphertext` format: sha256 of SEED_INTERNAL_SALT_EVM, the wallet derivation
 * salt. Only read, never written; those values are re-encrypted with the current key on use.
 */
function legacyEncryptionKey(): Buffer {
  if (!$S) {
    throw new Error('SEED_INTERNAL_SALT_EVM is not configured');
  }
  return createHash('sha256').update($S).digest();
}

/** Whether the value uses the legacy format and has to be re-encrypted with the current key. */
export function isLegacyEncryptedCredentials(encryptedData: string): boolean {
  return !encryptedData.startsWith(`${CURRENT_FORMAT_PREFIX}:`);
}

/** Encrypt API credentials for storage in MongoDB */
export function encryptApiCredentials(credentials: ApiKeyCreds): string {
  const key = currentEncryptionKey();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, iv);

  const plaintext = JSON.stringify(credentials);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');

  return `${CURRENT_FORMAT_PREFIX}:${iv.toString('hex')}:${authTag}:${encrypted}`;
}

/** Decrypt API credentials from MongoDB storage, in the current or the legacy format */
export function decryptApiCredentials(encryptedData: string): ApiKeyCreds {
  const legacy = isLegacyEncryptedCredentials(encryptedData);
  const parts = (
    legacy ? encryptedData : encryptedData.slice(CURRENT_FORMAT_PREFIX.length + 1)
  ).split(':');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error(
      'Corrupted Polymarket credentials: expected format "v2:iv:authTag:ciphertext" or ' +
        `"iv:authTag:ciphertext" but got ${parts.length} segment(s)`
    );
  }

  const [ivHex, authTagHex, ciphertext] = parts;
  const key = legacy ? legacyEncryptionKey() : currentEncryptionKey();
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  // Pinning the tag length rejects truncated tags, which GCM would otherwise accept.
  const decipher = createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: GCM_AUTH_TAG_LENGTH
  });
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  const parsed = JSON.parse(decrypted);
  if (!parsed || !parsed.key || !parsed.secret || !parsed.passphrase) {
    throw new Error(
      'Decrypted Polymarket credentials missing required fields (key, secret, passphrase)'
    );
  }

  return parsed as ApiKeyCreds;
}

// ============================================================================
// CLOB Client Management
// ============================================================================

/**
 * Create a basic (unauthenticated) CLOB client for public endpoints.
 * Used for market data queries that don't require API credentials.
 */
export function createPublicClobClient(): ClobClient {
  return new ClobClient({ host: POLYMARKET_CLOB_API_URL, chain: POLYMARKET_CHAIN_ID });
}

/**
 * Create an authenticated CLOB client for a user.
 *
 * @param privateKey - User's EOA private key
 * @param credentials - Decrypted API credentials
 * @param funderAddress - Safe or deposit wallet address (omit for EOA)
 * @param walletType - 'deposit' → POLY_1271; 'safe'/undefined → POLY_GNOSIS_SAFE
 */
export function createAuthenticatedClobClient(
  privateKey: string,
  credentials: ApiKeyCreds,
  funderAddress?: string,
  walletType?: 'safe' | 'deposit'
): ClobClient {
  const signer = new Wallet(privateKey);
  let signatureType: SignatureTypeV2;
  if (!funderAddress) {
    signatureType = SignatureTypeV2.EOA;
  } else if (walletType === 'deposit') {
    signatureType = SignatureTypeV2.POLY_1271;
  } else {
    signatureType = SignatureTypeV2.POLY_GNOSIS_SAFE;
  }

  return new ClobClient({
    host: POLYMARKET_CLOB_API_URL,
    chain: POLYMARKET_CHAIN_ID,
    signer,
    creds: credentials,
    signatureType,
    funderAddress,
    // Buffer (in %) added on top of the SDK's fee estimate when capping a BUY
    // to the user's balance (userUSDCBalance). Guards against the CLOB's own
    // fee estimate rounding up past ours, which rejects the order with
    // "not enough balance / allowance ... fee estimate".
    feeSlippage: 10
  });
}

/**
 * Create or derive API credentials for a user's wallet.
 * Uses the CLOB SDK's createOrDeriveApiKey method.
 *
 * @param privateKey - User's EOA private key
 * @returns API credentials (apiKey, secret, passphrase)
 */
export async function getOrCreateApiCredentials(
  privateKey: string,
  funderAddress?: string,
  walletType?: 'safe' | 'deposit'
): Promise<ApiKeyCreds> {
  const logKey = `[${LOG_PREFIX}:getOrCreateApiCredentials]`;

  try {
    const signer = new Wallet(privateKey);
    let signatureType: SignatureTypeV2;
    if (!funderAddress) {
      signatureType = SignatureTypeV2.EOA;
    } else if (walletType === 'deposit') {
      signatureType = SignatureTypeV2.POLY_1271;
    } else {
      signatureType = SignatureTypeV2.POLY_GNOSIS_SAFE;
    }
    const client = new ClobClient({
      host: POLYMARKET_CLOB_API_URL,
      chain: POLYMARKET_CHAIN_ID,
      signer,
      signatureType,
      funderAddress
    });

    Logger.log(
      'info',
      logKey,
      `Creating/deriving API credentials${funderAddress ? ` for ${funderAddress}` : ' (EOA)'}`
    );
    const credentials = await client.createOrDeriveApiKey();

    return credentials;
  } catch (error) {
    Logger.log('error', logKey, `Failed to create API credentials: ${String(error)}`);
    throw new Error(`Polymarket API credential creation failed: ${String(error)}`);
  }
}

/**
 * Decrypt the user's stored credentials and, when they are in the legacy format, store them again
 * encrypted with the current key. A failed write is logged and does not block the request: the
 * legacy value stays readable and the next use retries.
 */
async function readStoredCredentials(
  user: IUser,
  encryptedData: string,
  logKey: string
): Promise<ApiKeyCreds> {
  const credentials = decryptApiCredentials(encryptedData);
  if (!isLegacyEncryptedCredentials(encryptedData)) return credentials;

  try {
    const reEncrypted = encryptApiCredentials(credentials);
    await UserModel.updateOne(
      { _id: user._id, 'polymarket_account.api_credentials_encrypted': encryptedData },
      { $set: { 'polymarket_account.api_credentials_encrypted': reEncrypted } }
    );
    if (user.polymarket_account) user.polymarket_account.api_credentials_encrypted = reEncrypted;
  } catch (error) {
    Logger.log(
      'warn',
      logKey,
      `Could not re-encrypt legacy Polymarket credentials of user ${String(user._id)}: ${String(error)}`
    );
  }
  return credentials;
}

/**
 * Get a fully authenticated CLOB client for a user.
 * Decrypts stored credentials and initializes the client.
 *
 * @param user - User document with polymarket_account
 * @param privateKey - User's EOA private key
 * @returns Authenticated ClobClient
 */
export async function getAuthenticatedClientForUser(
  user: IUser,
  privateKey: string
): Promise<ClobClient> {
  const logKey = `[${LOG_PREFIX}:getAuthenticatedClientForUser]`;

  if (!user.polymarket_account) {
    throw new Error('User does not have a Polymarket account');
  }

  const walletType = user.polymarket_account.wallet_type ?? 'safe';

  try {
    if (walletType === 'deposit') {
      // Deposit wallet flow: funder = stored deposit wallet address, sigType = POLY_1271
      const depositWalletAddress = user.polymarket_account.polygon_address;
      const storedSigner = user.polymarket_account.signer_address;
      const currentSigner = new Wallet(privateKey).address;

      // Replaying credentials under a different EOA earns a 401 on every call and the deposit
      // wallet stops being canonical, so refuse here instead of letting the CLOB reject it as an
      // unexplained failure. Accounts predating signer_address skip the check and keep working.
      if (storedSigner && storedSigner.toLowerCase() !== currentSigner.toLowerCase()) {
        throw new PolymarketAccountMismatchError(storedSigner, currentSigner, depositWalletAddress);
      }

      const credentials = await readStoredCredentials(
        user,
        user.polymarket_account.api_credentials_encrypted,
        logKey
      );
      return createAuthenticatedClobClient(
        privateKey,
        credentials,
        depositWalletAddress,
        'deposit'
      );
    }

    // Safe flow (legacy accounts): derive Safe address, migrate if needed
    const wallet = new Wallet(privateKey);
    const safeAddress = deriveSafeAddress(wallet.address);

    let credentialsEncrypted = user.polymarket_account.api_credentials_encrypted;

    // MIGRATION: re-derive API credentials for the Safe address if stored address differs.
    if (user.polymarket_account.polygon_address.toLowerCase() !== safeAddress.toLowerCase()) {
      Logger.log(
        'info',
        logKey,
        `Migrating user ${user.phone_number} to Safe-linked API credentials at ${safeAddress}`
      );

      const newCredentials = await getOrCreateApiCredentials(privateKey, safeAddress);
      credentialsEncrypted = encryptApiCredentials(newCredentials);

      await UserModel.findByIdAndUpdate(user._id, {
        $set: {
          'polymarket_account.polygon_address': safeAddress,
          'polymarket_account.api_credentials_encrypted': credentialsEncrypted
        }
      });

      user.polymarket_account.polygon_address = safeAddress;
      user.polymarket_account.api_credentials_encrypted = credentialsEncrypted;
    }

    const credentials = await readStoredCredentials(user, credentialsEncrypted, logKey);
    return createAuthenticatedClobClient(privateKey, credentials, safeAddress, 'safe');
  } catch (error) {
    Logger.log('error', logKey, `Failed to get authenticated client: ${String(error)}`);
    // Keep the mismatch typed: callers turn it into an actionable message, and wrapping it in a
    // generic Error is exactly what hid this failure behind "Failed to fetch open orders".
    if (error instanceof PolymarketAccountMismatchError) throw error;
    throw new Error(`Failed to initialize Polymarket client: ${String(error)}`);
  }
}

/**
 * Derive the Polygon address from a private key.
 * Used when creating a Polymarket account to record the user's Polygon address.
 */
export function derivePolygonAddress(privateKey: string): string {
  const wallet = new Wallet(privateKey);
  return wallet.address;
}
