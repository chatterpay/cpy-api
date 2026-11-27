import { IS_DEVELOPMENT, ISSUER_TOKENS_ENABLED } from '../../config/constants';
import { Logger } from '../../helpers/loggerHelper';
import { isValidPhoneNumber } from '../../helpers/validationHelper';
import type { IBlockchain } from '../../models/blockchainModel';
import { NotificationEnum } from '../../models/templateModel';
import type { IToken } from '../../models/tokenModel';
import type { IUser, IUserWallet } from '../../models/userModel';
import type { BalanceInfo, Currency, NotificationLanguage } from '../../types/commonType';
import { chatizaloService } from '../chatizalo/chatizaloService';
import {
  getNotificationTemplate,
  getNotificationTemplateForLanguage
} from '../notificationService';
import { getPortfolioBalance } from '../portfolioBalanceService';
import { normalizeRequestLanguage } from '../requestLanguageService';
import {
  clearUserVerificationCode,
  consumeUserVerificationCode,
  getUser,
  getUserByTelegramId,
  getUserWalletByChainId,
  setUserTelegramIdByPhone,
  setUserVerificationCode
} from '../userService';
import { createOrReturnWallet, tryIssueTokens } from '../walletService';
import { telegramText, telegramUserLanguage } from './telegramTexts';

/** Telegram-compatible reply payload (what the controller sends back). */
export type TelegramReplyPayload = {
  method: 'sendMessage';
  chat_id: number;
  text: string;
  parse_mode?: 'Markdown';
  reply_markup?: unknown;
};

/** Minimal server context required by wallet/balance logic. */
export type ServerCtx = {
  networkConfig: IBlockchain;
  tokens: IToken[];
};

/** 6-digit validator. */
const isSixDigits = (s: string): boolean => /^\d{6}$/.test(s);

/**
 * Text of the linking code when the `telegram_link_code` template is missing or has no `[CODE]`,
 * so the code already stored for the account still reaches its WhatsApp.
 */
const LINK_CODE_FALLBACK = [
  'Someone requested to link this phone with Telegram (ID [TELEGRAM_ID]).',
  'If this was not you, ignore this message.',
  'If it was you, enter this code in Telegram (ChatterPay Bot): *[CODE]*',
  '',
  'This code expires in [MINUTES] minutes.'
].join('\n');

/**
 * The WhatsApp text of a Telegram linking code, from the `telegram_link_code` template in the
 * account's notification language (or the one of its phone prefix): `[TELEGRAM_ID]` is the
 * Telegram user that asked for the link, `[CODE]` the code and `[MINUTES]` its lifetime.
 */
async function linkCodeMessage(
  phoneNumber: string,
  telegramId: string,
  code: string,
  codeTtlMin: number
): Promise<string> {
  const { message } = await getNotificationTemplate(
    phoneNumber,
    NotificationEnum.telegram_link_code
  );
  const template = message.includes('[CODE]') ? message : LINK_CODE_FALLBACK;
  return template
    .replaceAll('[TELEGRAM_ID]', telegramId || 'unknown')
    .replaceAll('[MINUTES]', String(codeTtlMin))
    .replaceAll('[CODE]', code);
}

/** Reply keyboard to request phone contact. */
function phoneRequestKeyboard(language: NotificationLanguage | undefined) {
  return {
    keyboard: [[{ text: telegramText(language, 'sharePhone'), request_contact: true }]],
    one_time_keyboard: true,
    resize_keyboard: true
  };
}

/**
 * `wallet_not_created` for a Telegram reply: in the Telegram user's language when it is known,
 * otherwise in the language of `phoneNumber`, the number the user typed.
 */
async function walletNotCreatedText(
  language: NotificationLanguage | undefined,
  phoneNumber: string
): Promise<string> {
  const { message } = language
    ? await getNotificationTemplateForLanguage(language, NotificationEnum.wallet_not_created)
    : await getNotificationTemplate(phoneNumber, NotificationEnum.wallet_not_created);
  return message;
}

export const telegramService = {
  /**
   * Wallet entry flow for `/wallet`.
   * If Telegram ID is already linked, returns the wallet message.
   * Otherwise, returns the phone prompt. Controller decides state handling.
   *
   * @param chatId Chat identifier
   * @param fromId Telegram user id (string)
   * @param ctx Server context (networkConfig, tokens)
   * @param logKey Prefixed key for logging
   * @param languageCode `language_code` of the Telegram user, for the replies before linking
   * @returns Telegram reply and a flag indicating if phone is needed
   */
  handleWalletEntry: async (
    chatId: number,
    fromId: string,
    ctx: ServerCtx,
    logKey: string,
    languageCode?: string
  ): Promise<{ reply: TelegramReplyPayload; needsPhone: boolean }> => {
    const existing: IUser | null = await getUserByTelegramId(fromId);
    const language = await telegramUserLanguage(existing?.phone_number, languageCode);

    if (existing) {
      const { networkConfig, tokens } = ctx;
      const {
        message: resultMessage,
        walletAddress,
        wasWalletCreated
      } = await createOrReturnWallet(existing.phone_number, networkConfig, logKey);

      if (
        wasWalletCreated &&
        networkConfig.environment.toUpperCase() !== 'PRODUCTION' &&
        IS_DEVELOPMENT &&
        ISSUER_TOKENS_ENABLED
      ) {
        Logger.log('telegramWallet', logKey, `Issuing tokens for ${walletAddress}`);
        await tryIssueTokens(walletAddress, tokens, networkConfig);
      }

      Logger.info('telegramWallet', logKey, `${resultMessage}, ${walletAddress}`);

      return {
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: telegramText(language, wasWalletCreated ? 'walletCreated' : 'walletExisting', {
            ADDRESS: walletAddress
          }),
          parse_mode: 'Markdown'
        },
        needsPhone: false
      };
    }

    return {
      reply: {
        method: 'sendMessage',
        chat_id: chatId,
        text: telegramText(language, 'linkIntro'),
        reply_markup: phoneRequestKeyboard(language)
      },
      needsPhone: true
    };
  },

  /**
   * Starts phone verification:
   * - Validates the phone
   * - Generates and stores a 6-digit code
   * - Sends WhatsApp message via Chatizalo
   *
   * @param chatId Chat identifier
   * @param candidateRaw Phone candidate (text or contact), any formatting
   * @param fromId Telegram user id (string)
   * @param botDataToken Token for Chatizalo integration
   * @param codeTtlMin Code TTL in minutes
   * @param languageCode `language_code` of the Telegram user, not linked yet; the WhatsApp code
   *   keeps the language of the account that receives it
   * @returns On success: reply + phone + expiresAt; otherwise reply with error
   */
  startVerificationForPhone: async (
    chatId: number,
    candidateRaw: string,
    fromId: string,
    botDataToken: string,
    codeTtlMin: number,
    languageCode?: string
  ): Promise<
    | { ok: true; reply: TelegramReplyPayload; phone: string; expiresAt: number }
    | { ok: false; reply: TelegramReplyPayload }
  > => {
    const language = normalizeRequestLanguage(languageCode);
    const candidateNoSpaces = candidateRaw.replace(/\s+/g, '');
    const candidate = candidateNoSpaces.startsWith('+')
      ? candidateNoSpaces
      : `+${candidateNoSpaces}`.replace(/\+\+/, '+');

    if (!candidate || !isValidPhoneNumber(candidate)) {
      return {
        ok: false,
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: telegramText(language, 'invalidPhone'),
          reply_markup: phoneRequestKeyboard(language)
        }
      };
    }

    // `getUser` resolves across the spellings of the number (AR +54 9 / +54, MX +52 1 / +52).
    const user: IUser | null = await getUser(candidate);

    if (!user) {
      Logger.info('telegramWallet', `No user for ${candidate} under any spelling`);
      return {
        ok: false,
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: await walletNotCreatedText(language, candidate),
          parse_mode: 'Markdown'
        }
      };
    }

    const code = await setUserVerificationCode(user.phone_number);
    if (code === null) {
      Logger.error('telegramWalletCode', user.phone_number, 'Failed to set verification code');
      return {
        ok: false,
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: telegramText(language, 'verificationNotStarted'),
          parse_mode: 'Markdown'
        }
      };
    }

    const message = await linkCodeMessage(user.phone_number, fromId, String(code), codeTtlMin);

    await chatizaloService.sendBotNotification({
      data_token: botDataToken,
      channel_user_id: user.phone_number,
      message
    });

    return {
      ok: true,
      phone: user.phone_number,
      expiresAt: Date.now() + codeTtlMin * 60 * 1000,
      reply: {
        method: 'sendMessage',
        chat_id: chatId,
        text: telegramText(language, 'codeSent', { PHONE: user.phone_number }),
        parse_mode: 'Markdown'
      }
    };
  },

  /**
   * Verifies the 6-digit code and, if valid, links Telegram ID to the user,
   * clears the code, and returns the wallet message.
   *
   * @param chatId Chat identifier
   * @param typedCode User-typed code (from Telegram text)
   * @param fromId Telegram user id (string | null)
   * @param pending Pending object with phone and expiresAt
   * @param ctx Server context
   * @param languageCode `language_code` of the Telegram user, for the replies before linking
   * @returns Reply; flags to tell controller if expired or completed
   */
  verifyCodeAndReturnWallet: async (
    chatId: number,
    typedCode: string,
    fromId: string | null,
    pending: { phone: string; expiresAt: number },
    ctx: ServerCtx,
    languageCode?: string
  ): Promise<{ reply: TelegramReplyPayload; expired?: true; done?: true }> => {
    const language = normalizeRequestLanguage(languageCode);

    if (pending.expiresAt < Date.now()) {
      await clearUserVerificationCode(pending.phone);
      return {
        expired: true,
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: telegramText(language, 'codeExpired')
        }
      };
    }

    if (!isSixDigits(typedCode)) {
      return {
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: telegramText(language, 'typeCode')
        }
      };
    }

    // Checked before the code is spent, so a request without a sender cannot burn the code.
    if (!fromId) {
      return {
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: telegramText(language, 'missingTelegramId')
        }
      };
    }

    const check = await consumeUserVerificationCode(pending.phone, typedCode);
    if (check === 'MISSING') {
      return {
        expired: true,
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: telegramText(language, 'codeUsed')
        }
      };
    }
    if (check === 'INVALID') {
      return {
        reply: {
          method: 'sendMessage',
          chat_id: chatId,
          text: telegramText(language, 'codeInvalid')
        }
      };
    }

    await setUserTelegramIdByPhone(pending.phone, fromId);

    const { networkConfig, tokens } = ctx;
    const {
      message: resultMessage,
      walletAddress,
      wasWalletCreated
    } = await createOrReturnWallet(
      pending.phone,
      networkConfig,
      `[op:telegramWalletLink:${pending.phone}]`
    );

    if (
      wasWalletCreated &&
      networkConfig.environment.toUpperCase() !== 'PRODUCTION' &&
      IS_DEVELOPMENT &&
      ISSUER_TOKENS_ENABLED
    ) {
      Logger.log('telegramWalletLink', pending.phone, `Issuing tokens for ${walletAddress}`);
      await tryIssueTokens(walletAddress, tokens, networkConfig);
    }

    Logger.info('telegramWalletLink', pending.phone, `${resultMessage}, ${walletAddress}`);

    return {
      done: true,
      reply: {
        method: 'sendMessage',
        chat_id: chatId,
        text: telegramText(
          await telegramUserLanguage(pending.phone, languageCode),
          wasWalletCreated ? 'linkedWalletCreated' : 'linkedWalletExisting',
          { ADDRESS: walletAddress }
        ),
        parse_mode: 'Markdown'
      }
    };
  },

  /**
   * Handles `/balance` using explicit phone after the command or the
   * phone linked to the Telegram ID. Returns the formatted summary.
   *
   * @param chatId Chat identifier
   * @param text Full text received (may contain "/balance <phone>")
   * @param telegramUserId Telegram user id (string)
   * @param ctx Server context
   * @param languageCode `language_code` of the Telegram user, when no account is linked
   * @returns Telegram reply or null when not a /balance command
   */
  handleBalanceMessage: async (
    chatId: number | null,
    text: string,
    telegramUserId: string | null,
    ctx: ServerCtx,
    languageCode?: string
  ): Promise<TelegramReplyPayload | null> => {
    if (!chatId || !telegramUserId || !text.toLowerCase().startsWith('/balance')) {
      return null;
    }

    // Try explicit phone in the command
    const maybePhone = (text.split(/\s+/)[1] ?? '').trim();

    // Try linked phone
    const linkedPhone = (await getUserByTelegramId(telegramUserId))?.phone_number ?? null;
    const language = await telegramUserLanguage(linkedPhone, languageCode);

    // If there is neither an explicit phone nor a linked phone, just point to /wallet.
    if (!maybePhone && !linkedPhone) {
      return {
        method: 'sendMessage',
        chat_id: chatId,
        text: telegramText(language, 'balanceLinkIntro')
      };
    }

    // Use explicit phone if valid; otherwise fall back to linked
    const phoneCandidate = isValidPhoneNumber(maybePhone) ? maybePhone : linkedPhone;

    if (!phoneCandidate || !isValidPhoneNumber(phoneCandidate)) {
      return {
        method: 'sendMessage',
        chat_id: chatId,
        text: await walletNotCreatedText(
          language,
          phoneCandidate || maybePhone || linkedPhone || ''
        ),
        parse_mode: 'Markdown'
      };
    }

    const user: IUser | null = await getUser(phoneCandidate);
    if (!user) {
      return {
        method: 'sendMessage',
        chat_id: chatId,
        text: await walletNotCreatedText(language, phoneCandidate),
        parse_mode: 'Markdown'
      };
    }

    const { networkConfig, tokens } = ctx;
    const userWallet = getUserWalletByChainId(
      user.wallets,
      networkConfig.chainId
    ) as IUserWallet | null;

    if (!userWallet || !userWallet.wallet_proxy || !userWallet.wallet_eoa) {
      return {
        method: 'sendMessage',
        chat_id: chatId,
        text: telegramText(language, 'walletNotFound'),
        parse_mode: 'Markdown'
      };
    }
    // Same portfolio as the HTTP balance endpoints, so the total matches what the app shows.
    const data = await getPortfolioBalance({
      user,
      phoneNumber: user.phone_number,
      proxyAddress: userWallet.wallet_proxy,
      eoaAddress: userWallet.wallet_eoa,
      networkConfig,
      tokens
    });

    const USD = 'USD' as const satisfies Currency;
    const toFixed2 = (n: number): string => Number(n).toFixed(2);
    const toFixed6 = (n: number): string => Number(n).toFixed(6);
    const usdFrom = (rec?: Record<Currency, number>): number => Number((rec && rec[USD]) ?? 0);

    const totalUsd = Number((data.totals && data.totals[USD]) ?? 0);
    const balances: BalanceInfo[] = Array.isArray(data.balances) ? data.balances : [];

    const sorted: BalanceInfo[] = balances
      .slice()
      .sort((a, b) => usdFrom(b.balance_conv) - usdFrom(a.balance_conv))
      .slice(0, 5);

    const headerLines: string[] = [
      telegramText(language, 'balanceTitle', { PHONE: phoneCandidate }),
      `Total: *$${toFixed2(totalUsd)}*`
    ];

    const tokenLines: string[] = sorted.map((t) => {
      const sym = t.token || '—';
      const amt = Number.isFinite(t.balance) ? toFixed6(t.balance) : '0';
      const usd = toFixed2(usdFrom(t.balance_conv));
      const chain = (t.network ?? '').toString().trim();
      return `• ${sym}: ${amt} · $${usd}${chain ? ` · ${chain}` : ''}`;
    });

    const extra = Math.max(0, balances.length - sorted.length);
    const polymarketLines: string[] = data.polymarket
      ? [`• Polymarket: $${toFixed2(data.polymarket.total_usd)}`]
      : [];

    const textOut = [
      ...headerLines,
      ...(sorted.length > 0
        ? [
            '',
            telegramText(language, 'topTokens'),
            ...tokenLines,
            ...(extra > 0 ? [telegramText(language, 'moreTokens', { COUNT: String(extra) })] : [])
          ]
        : []),
      ...(polymarketLines.length > 0 ? ['', ...polymarketLines] : [])
    ].join('\n');

    return {
      method: 'sendMessage',
      chat_id: chatId,
      text: textOut,
      parse_mode: 'Markdown'
    };
  }
};
