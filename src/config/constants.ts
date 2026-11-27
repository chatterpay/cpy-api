import { gamesLanguage, NotificationLanguage, notificationLanguages } from '../types/commonType';
import { LogLevel, validLogLevels } from '../types/loggerType';

interface ABIs {
  [key: string]: string;
}

interface CHATTERPOINTS {
  [key: string]: string;
}

const {
  BUN_ENV = 'localhost',
  PORT: envPort,
  MONGO_URI: envMongoUri,
  SEED_INTERNAL_SALT_EVM,
  SEED_INTERNAL_SALT_CAR,
  SIGNER_EOA_PRIVATE_KEY,
  SIGNER_EOA_ADDRESS,
  SECURITY_PIN_HMAC_KEY,
  DATABASE_DATA_SALT,
  POLYMARKET_CREDENTIALS_SALT,
  PINATA_JWT,
  INFURA_API_KEY,
  BOT_API_TOKEN,
  BOT_API_URL,
  BOT_NOTIFICATIONS_ENABLED: botNotificationsEnabled = 'true',
  NFT_UPLOAD_IMAGE_IPFS: envNftUploadImageIpfs = 'false',
  GCP_BUCKET_BASE_URL,
  FRONTEND_TOKEN,
  CHATIZALO_TOKEN,
  GCP_CLOUD_TRACE_ENABLED: gcpCloudTraceEnabled = 'false',
  MINOR_LOG_LEVEL: minorLogLevel = 'debug',
  MANTECA_BASE_URL = 'https://sandbox.manteca.dev/crypto/v1',
  MANTECA_API_KEY,
  // onramp.money widget. The app must offer the coin on the network, and the network must be the
  // one the user's wallet lives on (`network` is onramp's chainSymbol).
  ONRAMP_BASE_URL = 'https://onramp.money/main/buy/',
  ONRAMP_APP_ID = '1',
  ONRAMP_COIN_CODE = 'usdc',
  ONRAMP_NETWORK = 'base',
  THE_GRAPH_API_KEY,
  THE_GRAPH_EXTERNAL_DEPOSITS_URL = '',
  CORS_ORIGINS = '*',
  BLACKLIST_IPS = '',
  DEFAULT_CHAIN_ID: defaultChainId = 534351, // Scroll Sepolia
  ALCHEMY_AUTH_TOKEN,
  ALCHEMY_SIGNING_KEY,
  ALCHEMY_VAR_WALLETS_ID,
  ALCHEMY_VAR_WALLETS_TOPIC_ID,
  ALCHEMY_VAR_TOKENS_ID,
  ALCHEMY_WEBHOOK_HEADER_API_KEY,
  ALCHEMY_ERC20_TRANSFER_SIGNATURE = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  ALCHEMY_VALIDATE_WEBHOOK_HEADER_API_KEY: alchemyValidateWebhookHeaderApiKey = 'false',
  EXTERNAL_DEPOSITS_PROVIDER = 'thegraph',
  FASTIFY_REFRESH_NETWORKS_INTERVAL_MS: fastifyRefreshNetworksIntervalMs,
  FASTIFY_REFRESH_TOKENS_INTERVAL_MS: fastifyRefreshTokensIntervalMs,
  ABIS_VERSION = 'v1.0.0',
  CORS_ORIGINS_CHECK_POSTMAN: corsOriginsCheckPostman = 'false',
  SWAP_SLIPPAGE_CONFIG_STABLE: slippage_config_stable,
  SWAP_SLIPPAGE_CONFIG_DEFAULT: slippage_config_default,
  SWAP_SLIPPAGE_CONFIG_EXTRA: slippage_config_extra,
  ABIS_READ_FROM: abisReadFrom = 'local',
  CHATIZALO_PHONE_NUMBER,
  QUEUE_BUNDLER_INTERVAL: queueBundlerInterval = 150,
  QUEUE_GAS_INTERVAL: queueGasInterval = 250,
  QUEUE_CREATE_PROXY_INTERVAL: queueCreateProxyInterval = 150,
  QUEUE_BUNDLER_CONCURRENCY: queueBundlerConcurrency,
  BUNDLER_SEND_TIMEOUT_MS: bundlerSendTimeoutMs,
  BUNDLER_RPC_TIMEOUT_MS: bundlerRpcTimeoutMs,
  BUNDLER_RECEIPT_WAIT_MS: bundlerReceiptWaitMs,
  BUNDLER_RECONCILE_INTERVAL_MS: bundlerReconcileIntervalMs,
  ISSUER_TOKENS_ENABLED: issuerTokensEnabled = 'false',
  MAX_REQUESTS_PER_MINUTE: maxRequestsPerMinute,
  SWAP_ZERO_FEE_MODE: swapZeroFeeMode = 'false',
  SWAP_EXECUTE_SIMPLE: swapExecuteSimple = 'false',
  SWAP_USE_QUOTER: swapUseQuoter = 'false',
  SWAP_QUOTE_VS_PRICES_FEEDS_THRESHOLD_PERCENT: swapQuoteVsPricesFeedsThresholdPercent,
  CHATTERPOINTS_WORDS_SEED = 'default',
  CHATTERPOINTS_WORDS_READ_FROM: chatterpointsWordsReadFrom = 'local',
  CDS1,
  CDS2,
  CDS3,
  CDO1,
  CDO2,
  CDO3,
  CDO4,
  CDP1,
  CDP2,
  CDC1,
  CDC2,
  CDC3,
  CDC4,
  CDC5,
  CDC6,
  NODE_ENV: nodeEnv = '',
  CARDANO_ENABLED: cardanoEnabled = 'false',
  CARDANO_PROVIDER_API_KEY: cardanoProviderApiKey = '',
  CARDANO_PROVIDER_TIMEOUT_MS: cardanoProviderTimeoutMs = '',
  CARDANO_SPONSOR_FEES: cardanoSponsorFees = 'false',
  CARDANO_FEE_SCHEME: cardanoFeeScheme = '',
  CARDANO_TRANSFER_FEE_USD: cardanoTransferFeeUsd = '',
  CARDANO_TRANSFER_FEE_ADA: cardanoTransferFeeAda = '',
  CARDANO_TRANSFER_FEE_ADA_NEW_OUTPUT: cardanoTransferFeeAdaNewOutput = '',
  CARDANO_RECYCLE_DESTINATION_UTXO: cardanoRecycleDestinationUtxo = 'false',
  CARDANO_ROUTE_DUST_TO_SPONSOR: cardanoRouteDustToSponsor = 'false',
  CARDANO_SPONSOR_WALLET_ID: cardanoSponsorWalletId = '',
  CARDANO_DERIVATION_CHECK: cardanoDerivationCheck = '',
  CARDANO_SPONSOR_DERIVATION_CHECK: cardanoSponsorDerivationCheck = '',
  CARDANO_STAKING_FRONTEND_BFF_SECRET: cardanoStakingFrontendBffSecret = '',
  TELEGRAM_BOT_API_KEY,
  SECURITY_PIN_LENGTH: securityPinLength = 6,
  SECURITY_PIN_MAX_FAILED_ATTEMPTS: securityPinMaxFailedAttempts = 3,
  SECURITY_PIN_BLOCK_MINUTES: securityPinBlockMinutes = 60,
  SECURITY_PIN_ENABLED: securityPinEnabled = 'true',
  LIFI_API_BASE_URL: lifiApiBaseUrl = 'https://li.quest/v1',
  LIFI_API_KEY: lifiApiKey = '',
  LIFI_INTEGRATOR_KEY: lifiIntegratorKey = 'ChatterPay',
  LIFI_INTEGRATOR_FEE: lifiIntegratorFee = '0.0025',
  LIFI_DEFAULT_SLIPPAGE: lifiDefaultSlippage = '0.005', // fraction: 0.005 = 0.5%
  USE_LIFI: useLifiEnv = 'true',
  POLYMARKET_ENABLED: polymarketEnabled = 'false',
  POLYMARKET_CLOB_API_URL: polymarketClobApiUrl = 'https://clob.polymarket.com',
  POLYMARKET_GAMMA_API_URL: polymarketGammaApiUrl = 'https://gamma-api.polymarket.com',
  POLYMARKET_DATA_API_URL: polymarketDataApiUrl = 'https://data-api.polymarket.com',
  POLYMARKET_USER_PNL_API_URL: polymarketUserPnlApiUrl = 'https://user-pnl-api.polymarket.com',
  POLYMARKET_RELAYER_URL: polymarketRelayerUrl = 'https://relayer-v2.polymarket.com',
  POLYMARKET_CHAIN_ID: polymarketChainId = 137,
  POLYMARKET_TERMS_VERSION: polymarketTermsVersion = 1,
  POLYMARKET_DEFAULT_SLIPPAGE: polymarketDefaultSlippage = '0.01',
  POLYMARKET_BUILDER_API_KEY: polymarketBuilderApiKey = '',
  POLYMARKET_BUILDER_SECRET: polymarketBuilderSecret = '',
  POLYMARKET_BUILDER_PASSPHRASE: polymarketBuilderPassphrase = '',
  POLYMARKET_POLYGON_RPC_URL: polymarketPolygonRpcUrl = 'https://polygon-rpc.com',
  POLYMARKET_ADAPTER_AUTH_TOKEN: polymarketAdapterAuthToken = '',
  K_REVISION: kRevision = 'local'
} = process.env;

export {
  CDS1,
  CDS2,
  CDS3,
  CDO1,
  CDO2,
  CDO3,
  CDO4,
  CDP1,
  CDP2,
  CDC1,
  CDC2,
  CDC3,
  CDC4,
  CDC5,
  CDC6,
  PINATA_JWT,
  BOT_API_URL,
  CORS_ORIGINS,
  ABIS_VERSION,
  BUN_ENV as $B,
  BLACKLIST_IPS,
  INFURA_API_KEY,
  BOT_API_TOKEN,
  FRONTEND_TOKEN,
  CHATIZALO_TOKEN,
  MANTECA_API_KEY,
  MANTECA_BASE_URL,
  ONRAMP_BASE_URL,
  ONRAMP_APP_ID,
  ONRAMP_COIN_CODE,
  ONRAMP_NETWORK,
  THE_GRAPH_API_KEY,
  SECURITY_PIN_HMAC_KEY,
  DATABASE_DATA_SALT,
  POLYMARKET_CREDENTIALS_SALT,
  SIGNER_EOA_PRIVATE_KEY as $P,
  SIGNER_EOA_ADDRESS,
  ALCHEMY_AUTH_TOKEN,
  ALCHEMY_SIGNING_KEY,
  GCP_BUCKET_BASE_URL,
  TELEGRAM_BOT_API_KEY,
  ALCHEMY_VAR_TOKENS_ID,
  ALCHEMY_VAR_WALLETS_ID,
  CHATIZALO_PHONE_NUMBER,
  CHATTERPOINTS_WORDS_SEED,
  EXTERNAL_DEPOSITS_PROVIDER,
  SEED_INTERNAL_SALT_EVM as $S,
  SEED_INTERNAL_SALT_CAR as $SC,
  ALCHEMY_VAR_WALLETS_TOPIC_ID,
  ALCHEMY_WEBHOOK_HEADER_API_KEY,
  THE_GRAPH_EXTERNAL_DEPOSITS_URL,
  ALCHEMY_ERC20_TRANSFER_SIGNATURE
};

export const IS_DEVELOPMENT =
  BUN_ENV.toLowerCase() === 'development' || BUN_ENV.toLowerCase() === 'testing';
export const PORT = Number(envPort) || 3000;
export const MONGO_URI: string = envMongoUri ?? 'mongodb://localhost:27017/chatterpay';
export const DEFAULT_CHAIN_ID = Number(defaultChainId);

export const GCP_ABIs: ABIs = {
  ChatterPay: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/ChatterPay.sol/ChatterPay.json`,
  ChatterPayWalletProxy: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/ChatterPayWalletProxy.sol/ChatterPayWalletProxy.json`,
  ChatterPayWalletFactory: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/ChatterPayWalletFactory.sol/ChatterPayWalletFactory.json`,
  ChatterPayNFT: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/ChatterPayNFT.sol/ChatterPayNFT.json`,
  EntryPoint: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/EntryPoint.sol/EntryPoint.json`,
  ERC20: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/ERC20.sol/ERC20.json`,
  ChainlinkPriceFeed: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/ChainlinkPriceFeed.sol/ChainlinkPriceFeed.json`,
  UniswapQuoterV2: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/Uniswap.sol/QuoterV2.json`,
  UniswapRouter02: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/Uniswap.sol/Router02.json`,
  Multicall3: `${GCP_BUCKET_BASE_URL}/ABIs/${ABIS_VERSION}/Multicall3.sol/Multicall3.json`
};

export const LOCAL_ABIs: ABIs = {
  ChatterPay: `ChatterPay.sol/ChatterPay.json`,
  ChatterPayWalletProxy: `ChatterPayWalletProxy.sol/ChatterPayWalletProxy.json`,
  ChatterPayWalletFactory: `ChatterPayWalletFactory.sol/ChatterPayWalletFactory.json`,
  ChatterPayNFT: `ChatterPayNFT.sol/ChatterPayNFT.json`,
  EntryPoint: `EntryPoint.sol/EntryPoint.json`,
  ERC20: `ERC20.sol/ERC20.json`,
  ChainlinkPriceFeed: `ChainlinkPriceFeed.sol/ChainlinkPriceFeed.json`,
  UniswapQuoterV2: `Uniswap.sol/QuoterV2.json`,
  UniswapRouter02: `Uniswap.sol/Router02.json`,
  Multicall3: `Multicall3.sol/Multicall3.json`
};

export const GCP_CHATTERPOINTS: CHATTERPOINTS = {
  Words: `${GCP_BUCKET_BASE_URL}/chatterpoints/words.json`
};

export const LOCAL_CHATTERPOINTS: CHATTERPOINTS = {
  Words: `words.json`
};

export const ABIS_READ_FROM = abisReadFrom.toLowerCase();
export const CHATTERPOINTS_WORDS_READ_FROM = chatterpointsWordsReadFrom.toLowerCase();
export const NFT_UPLOAD_IMAGE_IPFS: boolean = envNftUploadImageIpfs.toLowerCase() === 'true';
export const defaultNftImage = `${GCP_BUCKET_BASE_URL}/images/default_nft.png`;

export const ISSUER_TOKENS_ENABLED: boolean = issuerTokensEnabled.toLowerCase() === 'true';

export const BOT_NOTIFICATIONS_ENABLED: boolean = botNotificationsEnabled.toLowerCase() === 'true';
export const CHATTERPAY_DOMAIN: string = `https://${IS_DEVELOPMENT ? 'dev.' : ''}chatterpay.net`;
export const CHATTERPAY_NFTS_SHARE_URL: string = `${CHATTERPAY_DOMAIN}/nfts/share`;

export const USER_BLOCKED_FALLBACK_MESSAGE: string =
  'Your account was suspended after activity flagged as an attempt to attack the platform. ' +
  `Reach out through the support channels on ${CHATTERPAY_DOMAIN} if you believe this is a mistake.`;

export const USER_BLOCKED_ERROR_CODE = 'USER_BLOCKED';
export const CURRENT_LOG_LEVEL: LogLevel = validLogLevels.includes(
  minorLogLevel.toLowerCase() as LogLevel
)
  ? (minorLogLevel.toLowerCase() as LogLevel)
  : 'error';

export const validLanguages: NotificationLanguage[] = [...notificationLanguages];
export const SETTINGS_NOTIFICATION_LANGUAGE_DEFAULT: NotificationLanguage = 'en';

export const GAMES_LANGUAGE_DEFAULT: gamesLanguage = 'en';

export const RESET_USER_OPERATION_THRESHOLD_MINUTES = 30;
export const GCP_CLOUD_TRACE_ENABLED: boolean = gcpCloudTraceEnabled.toLowerCase() === 'true';

/**
 * Parses a numeric setting, falling back to its default when the value is unusable.
 *
 * A destructuring default only covers a variable that is absent. Cloud Build writes every
 * substitution the YAML references into the .env, so a substitution missing from a trigger arrives
 * as an empty string, which `Number` turns into 0.
 *
 * @param value - The raw environment value.
 * @param fallback - The value used when `value` is absent, blank, not a number or below `min`.
 * @param min - The smallest accepted value.
 * @returns The parsed number or the fallback.
 */
function numberSetting(value: string | undefined, fallback: number, min: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

// A 0 ms interval reloads networks and tokens from Mongo continuously, so the minimum is 1 ms.
export const FASTIFY_REFRESH_TOKENS_INTERVAL_MS: number = numberSetting(
  fastifyRefreshTokensIntervalMs,
  86400000,
  1
);
export const FASTIFY_REFRESH_NETWORKS_INTERVAL_MS: number = numberSetting(
  fastifyRefreshNetworksIntervalMs,
  86400000,
  1
);

export const WHATSAPP_API_URL = 'https://api.whatsapp.com';

export const MANTECA_MOCK_UPLOAD_DOCUMENTS_URL = 'https://upload.manteca.dev/file-upload-url';
export const INFURA_URL = 'https://mainnet.infura.io/v3';
export const BINANCE_API_URL = 'https://api.binance.us/api/v3';

export const CRIPTO_YA_URL: string = 'https://criptoya.com/api/ripio/USDT';
export const FIAT_CURRENCIES = ['UYU', 'ARS', 'BRL'];

export const PINATA_IPFS_URL = 'https://gateway.pinata.cloud/ipfs';

export const COMMON_REPLY_OPERATION_IN_PROGRESS =
  'The operation is being processed. We will notify you once it is completed or if any issues arise.';

export const COMMON_REPLY_WALLET_NOT_CREATED = `A wallet linked to your phone number hasn't been created yet. Please create one to continue with the operation.`;

export const ALCHEMY_WEBHOOKS_PATH = '/webhooks/alchemy/';
export const EXTERNAL_DEPOSITS_PROVIDER_IS_ALCHEMY =
  EXTERNAL_DEPOSITS_PROVIDER.toLowerCase() === 'alchemy';
export const EXERNAL_DEPOSITS_PROVIDER_IS_THEGRAPH =
  EXTERNAL_DEPOSITS_PROVIDER.toLowerCase() === 'thegraph';
export const ALCHEMY_VALIDATE_WEBHOOK_HEADER_API_KEY: boolean =
  alchemyValidateWebhookHeaderApiKey.toLowerCase() === 'true';

export const TELEGRAM_WEBHOOK_PATH = '/telegram/webhook';

export const CORS_ORIGINS_CHECK_POSTMAN: boolean = corsOriginsCheckPostman.toLowerCase() === 'true';
// Paths exempt from the origin check. They must match the routes as registered in
// `src/api/*.ts`, since the check compares against the full request path: the NFT
// metadata entry read `/metadata/opensea` while the route is `/nft/metadata/opensea/:id`,
// so it never matched and every request without an Origin header was rejected — which is
// exactly how explorers, marketplaces and link previews fetch the tokenURI.
export const CORS_ORIGINS_EXCEPTIONS: string = `/nft/metadata/opensea,/favicon.ico,/docs,${TELEGRAM_WEBHOOK_PATH},${ALCHEMY_WEBHOOKS_PATH},/polymarket/terms`;

export const COINGECKO_API_BASE_URL = 'https://api.coingecko.com/api/v3/simple/price';
export const TOKEN_IDS = ['usd-coin', 'tether', 'ethereum', 'bitcoin', 'wrapped-bitcoin', 'dai'];
export const RESULT_CURRENCIES = ['usd', 'ars', 'brl', 'uyu'];

export const SWAP_SLIPPAGE_CONFIG_STABLE = numberSetting(slippage_config_stable, 300, 0);
export const SWAP_SLIPPAGE_CONFIG_DEFAULT = numberSetting(slippage_config_default, 500, 0);
export const SWAP_SLIPPAGE_CONFIG_EXTRA = numberSetting(slippage_config_extra, 300, 0);
export const SWAP_ZERO_FEE_MODE: boolean = swapZeroFeeMode.toLowerCase() === 'true';
export const SWAP_EXECUTE_SIMPLE: boolean = swapExecuteSimple.toLowerCase() === 'true';
export const SWAP_USE_QUOTER: boolean = swapUseQuoter.toLowerCase() === 'true';
export const SWAP_PRICE_THRESHOLD_PERCENT: number = numberSetting(
  swapQuoteVsPricesFeedsThresholdPercent,
  5,
  0
); // %

export const QUEUE_BUNDLER_INTERVAL = Number(queueBundlerInterval);
export const QUEUE_GAS_INTERVAL = Number(queueGasInterval);
export const QUEUE_CREATE_PROXY_INTERVAL = Number(queueCreateProxyInterval);
// In-flight bundler calls. The interval above is the provider rate limit; this only bounds how many
// calls can wait on the bundler at once, so one call that hangs does not hold every user's queue.
export const QUEUE_BUNDLER_CONCURRENCY = numberSetting(queueBundlerConcurrency, 4, 1);
// eth_sendUserOperation deadline. Past it the outcome is unknown (the bundler may have received the
// userOp), never a failure: it is resolved by userOpHash (userOpReconciliationService).
export const BUNDLER_SEND_TIMEOUT_MS = numberSetting(bundlerSendTimeoutMs, 20000, 1);
// Deadline of every other bundler call (estimation, receipt and userOp lookups).
export const BUNDLER_RPC_TIMEOUT_MS = numberSetting(bundlerRpcTimeoutMs, 10000, 1);
// How long a request waits for the receipt once the userOp was sent. Separate from the send deadline.
export const BUNDLER_RECEIPT_WAIT_MS = numberSetting(bundlerReceiptWaitMs, 300000, 1);
// How often userOps whose outcome is still unknown are reconciled.
export const BUNDLER_RECONCILE_INTERVAL_MS = numberSetting(bundlerReconcileIntervalMs, 60000, 1);
// A limit of 0 rejects every request, so the minimum is 1.
export const MAX_REQUESTS_PER_MINUTE = numberSetting(maxRequestsPerMinute, 50, 1);

export const CACHE_OPENSEA_TTL = 300; // 5 min
export const CACHE_OPENSEA_CHECK_PERIOD = 600; // 10 min

export const CACHE_PRICE_TTL = 300; // 5 min
export const CACHE_PRICE_CHECK_PERIOD = 360; // 6 min

export const CACHE_ABI_TTL = 432000; // 5 days
export const CACHE_ABI_CHECK_PERIOD = 518400; // 6 days

export const CACHE_NOTIFICATION_TTL = 432000; // 5 days
export const CACHE_NOTIFICATION_CHECK_PERIOD = 518400; // 6 days

export const CACHE_TOR_TTL = 3600; // 1 hora
export const CACHE_TOR_CHECK_PERIOD = 3700; // 62 min

export const CACHE_COINGECKO_TTL = 60; // 1 min
export const CACHE_COINGECKO_CHECK_PERIOD = 120; // 2 min

export const CACHE_FIAT_TTL = 60; // 1 min
// Computed balances. Operations drop the entries of the addresses they touch; this bounds what no
// operation reports, such as price moves or deposits the backend does not process.
export const CACHE_BALANCE_TTL = 600; // 10 min
export const CACHE_FIAT_CHECK_PERIOD = 120; // 2 min

export const CACHE_ERC20_DATA_TTL = 432000; // 5 days
export const CACHE_ERC20_DATA_CHECK_PERIOD = 518400; // 6 days

export const CACHE_CHATTERPOINTS_WORDS_TTL = 1728000; // 20 days
export const CACHE_CHATTERPOINTS_WORDS_CHECK_PERIOD = 1728600; // 20 days + 10 min

// DefiLlama Configuration
export const DEFILLAMA_API_URL = 'https://coins.llama.fi/prices/current';

// Security Configuration
export const SECURITY_PIN_LENGTH = Number(securityPinLength);
export const SECURITY_PIN_MAX_FAILED_ATTEMPTS = Number(securityPinMaxFailedAttempts);
export const SECURITY_PIN_BLOCK_MINUTES = Number(securityPinBlockMinutes);
export const SECURITY_PIN_ENABLED: boolean = securityPinEnabled.toLowerCase() === 'true';

// Li.Fi Configuration
// LIFI_INTEGRATOR_FEE and LIFI_DEFAULT_SLIPPAGE are fractional values (0-1), not percentages.
//   - Example: 0.0025 = 0.25% fee, 0.005 = 0.5% slippage.
export const LIFI_API_BASE_URL: string = lifiApiBaseUrl;
export const LIFI_API_KEY: string = lifiApiKey;
export const LIFI_INTEGRATOR_KEY: string = lifiIntegratorKey;
export const LIFI_INTEGRATOR_FEE: number = Number(lifiIntegratorFee);
export const LIFI_DEFAULT_SLIPPAGE: number = Number(lifiDefaultSlippage);
export const USE_LIFI: boolean = useLifiEnv.toLowerCase() === 'true';

// Li.Fi does NOT support testnet chains. This list is used to fall back to Uniswap.
// Source: manually curated. Update when adding new testnet deployments.
export const TESTNET_CHAIN_IDS: readonly number[] = [
  11155111, // Sepolia
  5, // Goerli (deprecated)
  80001, // Mumbai (deprecated)
  80002, // Amoy
  534351, // Scroll Sepolia
  421614, // Arbitrum Sepolia
  84532, // Base Sepolia
  11155420, // Optimism Sepolia
  44787, // Celo Alfajores
  97 // BSC Testnet
] as const;

// Polymarket Configuration
export const POLYMARKET_ENABLED: boolean = polymarketEnabled.toLowerCase() === 'true';
export const POLYMARKET_CLOB_API_URL: string = polymarketClobApiUrl;
export const POLYMARKET_GAMMA_API_URL: string = polymarketGammaApiUrl;
export const POLYMARKET_DATA_API_URL: string = polymarketDataApiUrl;
export const POLYMARKET_USER_PNL_API_URL: string = polymarketUserPnlApiUrl;
export const POLYMARKET_RELAYER_URL: string = polymarketRelayerUrl;
export const POLYMARKET_CHAIN_ID: number = Number(polymarketChainId);
export const POLYMARKET_TERMS_VERSION: number = Number(polymarketTermsVersion);
export const POLYMARKET_DEFAULT_SLIPPAGE: number = Number(polymarketDefaultSlippage);
export const POLYMARKET_BUILDER_API_KEY: string = polymarketBuilderApiKey;
export const POLYMARKET_BUILDER_SECRET: string = polymarketBuilderSecret;
export const POLYMARKET_BUILDER_PASSPHRASE: string = polymarketBuilderPassphrase;
export const POLYMARKET_POLYGON_RPC_URL: string = polymarketPolygonRpcUrl;
export const POLYMARKET_ADAPTER_AUTH_TOKEN: string = polymarketAdapterAuthToken;

export const CACHE_POLYMARKET_MARKETS_TTL = 300; // 5 min
export const CACHE_POLYMARKET_MARKETS_CHECK_PERIOD = 360; // 6 min
export const CACHE_POLYMARKET_PRICES_TTL = 60; // 1 min
export const CACHE_POLYMARKET_PRICES_CHECK_PERIOD = 120; // 2 min

// Cardano Configuration
// Read as the environment holds them. `envHelper` turns them into the shapes the subsystem uses.
export const NODE_ENV: string = nodeEnv;
export const CARDANO_ENABLED: string = cardanoEnabled;
export const CARDANO_PROVIDER_API_KEY: string = cardanoProviderApiKey;
export const CARDANO_PROVIDER_TIMEOUT_MS: string = cardanoProviderTimeoutMs;
export const CARDANO_SPONSOR_FEES: string = cardanoSponsorFees;
export const CARDANO_FEE_SCHEME: string = cardanoFeeScheme;
export const CARDANO_TRANSFER_FEE_USD: string = cardanoTransferFeeUsd;
export const CARDANO_TRANSFER_FEE_ADA: string = cardanoTransferFeeAda;
export const CARDANO_TRANSFER_FEE_ADA_NEW_OUTPUT: string = cardanoTransferFeeAdaNewOutput;
export const CARDANO_RECYCLE_DESTINATION_UTXO: string = cardanoRecycleDestinationUtxo;
export const CARDANO_ROUTE_DUST_TO_SPONSOR: string = cardanoRouteDustToSponsor;
export const CARDANO_SPONSOR_WALLET_ID: string = cardanoSponsorWalletId;
export const CARDANO_DERIVATION_CHECK: string = cardanoDerivationCheck.trim();
export const CARDANO_SPONSOR_DERIVATION_CHECK: string = cardanoSponsorDerivationCheck.trim();
export const CARDANO_STAKING_FRONTEND_BFF_SECRET: string = cardanoStakingFrontendBffSecret;

// Cloud Run revision serving this instance (`local` elsewhere).
export const K_REVISION: string = kRevision;

/** Raw `SCROLL_RECOVERY_*` variables; parsing and defaults live in `modules/scrollRecovery/config`. */
export interface ScrollRecoveryEnv {
  enabled: string | undefined;
  executionEnabled: string | undefined;
  allowlist: string | undefined;
  allowAll: string | undefined;
  minimumUsd: string | undefined;
  rpcUrl: string | undefined;
  adminPrivateKey: string | undefined;
  signerReserveWei: string | undefined;
  maxGasWeiPerRun: string | undefined;
  workerIntervalMs: string | undefined;
}

/**
 * Reads the Scroll recovery variables on every call rather than once at import, so its switches can
 * change per call (and per test case) without reloading this module.
 *
 * @returns The raw values.
 */
export function getScrollRecoveryEnv(): ScrollRecoveryEnv {
  const env = process.env;
  return {
    enabled: env.SCROLL_RECOVERY_ENABLED,
    executionEnabled: env.SCROLL_RECOVERY_EXECUTION_ENABLED,
    allowlist: env.SCROLL_RECOVERY_ALLOWLIST,
    allowAll: env.SCROLL_RECOVERY_ALLOW_ALL,
    minimumUsd: env.SCROLL_RECOVERY_MIN_USD,
    rpcUrl: env.SCROLL_RECOVERY_RPC_URL,
    adminPrivateKey: env.SCROLL_RECOVERY_ADMIN_PRIVATE_KEY,
    signerReserveWei: env.SCROLL_RECOVERY_SIGNER_RESERVE_WEI,
    maxGasWeiPerRun: env.SCROLL_RECOVERY_MAX_GAS_WEI_PER_RUN,
    workerIntervalMs: env.SCROLL_RECOVERY_WORKER_INTERVAL_MS
  };
}
