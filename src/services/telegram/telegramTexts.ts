import type { NotificationLanguage } from '../../types/commonType';
import { mongoUserService } from '../mongo/mongoUserService';
import { normalizeRequestLanguage } from '../requestLanguageService';

/**
 * Replies of the Telegram bot in English, Spanish and Portuguese. `{NAME}` placeholders are filled
 * by `telegramText`; codes, addresses, amounts, symbols and phone numbers are never translated.
 */
const TEXTS = {
  en: {
    welcome: '👋 Welcome to ChatterPay! Your Web3 wallet on Telegram.',
    walletError: 'Error while processing your wallet request.',
    balanceError: 'Unexpected error while fetching your balance.',
    verificationUnavailable: 'Could not start phone verification right now.',
    verifyUnavailable: 'Could not verify the code right now.',
    sharePhone: 'Share my phone 📱',
    linkIntro: [
      'To keep going, we need to link your Telegram to your existing ChatterPay account on WhatsApp.',
      '',
      'If you don’t have one yet, you can create it at chatterpay.net.',
      '',
      'If you already have an account, enter your phone number in international format or tap “{SHARE_PHONE}”.',
      'We’ll send a 6-digit code to the ChatterPay WhatsApp bot. Enter that code here to finish linking.'
    ].join('\n'),
    balanceLinkIntro: [
      'To view your balance, we need to link your Telegram to your existing ChatterPay account on WhatsApp.',
      '',
      'If you already have an account, send /wallet and follow the steps to link your phone.',
      'If you don’t have an account yet, you can create it at chatterpay.net and then use /wallet.'
    ].join('\n'),
    invalidPhone:
      'Invalid phone number. Send a valid number (no spaces or symbols) or tap “{SHARE_PHONE}”.',
    verificationNotStarted: 'We could not start the verification. Please try again.',
    codeSent: 'We sent a 6-digit code to your WhatsApp ({PHONE}). Type it here to continue.',
    codeExpired: 'Your verification code expired. Send /wallet again to restart.',
    typeCode: 'Please type the 6-digit code we sent to your WhatsApp.',
    missingTelegramId: 'Cannot complete linking: missing Telegram user ID.',
    codeUsed: 'That code can no longer be used. Send /wallet again to restart.',
    codeInvalid: 'That code is not valid. Try again.',
    walletCreated: '🆕 Wallet created:\n`{ADDRESS}`\nYou’re ready to use ChatterPay 🚀',
    walletExisting: '✅ Wallet:\n`{ADDRESS}`\nWelcome back 💸',
    linkedWalletCreated: '✅ Phone verified. Wallet created:\n`{ADDRESS}`\nYou’re all set.',
    linkedWalletExisting: '✅ Phone verified. Wallet:\n`{ADDRESS}`\nYou’re good to go.',
    walletNotFound: 'Wallet not found.',
    balanceTitle: '*Balance for {PHONE}*',
    topTokens: '*Top tokens*',
    moreTokens: '… and {COUNT} more'
  },
  es: {
    welcome: '👋 ¡Bienvenido a ChatterPay! Tu wallet Web3 en Telegram.',
    walletError: 'Hubo un error al procesar el pedido de tu wallet.',
    balanceError: 'Hubo un error inesperado al consultar tu saldo.',
    verificationUnavailable: 'No pudimos iniciar la verificación del teléfono en este momento.',
    verifyUnavailable: 'No pudimos verificar el código en este momento.',
    sharePhone: 'Compartir mi teléfono 📱',
    linkIntro: [
      'Para continuar, necesitamos vincular tu Telegram con tu cuenta de ChatterPay en WhatsApp.',
      '',
      'Si todavía no tenés una, podés crearla en chatterpay.net.',
      '',
      'Si ya tenés una cuenta, ingresá tu número de teléfono en formato internacional o tocá “{SHARE_PHONE}”.',
      'Vamos a enviar un código de 6 dígitos al bot de ChatterPay en WhatsApp. Ingresalo acá para terminar la vinculación.'
    ].join('\n'),
    balanceLinkIntro: [
      'Para ver tu saldo, necesitamos vincular tu Telegram con tu cuenta de ChatterPay en WhatsApp.',
      '',
      'Si ya tenés una cuenta, enviá /wallet y seguí los pasos para vincular tu teléfono.',
      'Si todavía no tenés una cuenta, podés crearla en chatterpay.net y después usar /wallet.'
    ].join('\n'),
    invalidPhone:
      'Número de teléfono inválido. Enviá un número válido (sin espacios ni símbolos) o tocá “{SHARE_PHONE}”.',
    verificationNotStarted: 'No pudimos iniciar la verificación. Intentá de nuevo.',
    codeSent:
      'Enviamos un código de 6 dígitos a tu WhatsApp ({PHONE}). Escribilo acá para continuar.',
    codeExpired: 'Tu código de verificación venció. Enviá /wallet de nuevo para empezar otra vez.',
    typeCode: 'Escribí el código de 6 dígitos que enviamos a tu WhatsApp.',
    missingTelegramId: 'No se puede completar la vinculación: falta el ID de usuario de Telegram.',
    codeUsed: 'Ese código ya no se puede usar. Enviá /wallet de nuevo para empezar otra vez.',
    codeInvalid: 'Ese código no es válido. Intentá de nuevo.',
    walletCreated: '🆕 Wallet creada:\n`{ADDRESS}`\nYa podés usar ChatterPay 🚀',
    walletExisting: '✅ Wallet:\n`{ADDRESS}`\nBienvenido de nuevo 💸',
    linkedWalletCreated: '✅ Teléfono verificado. Wallet creada:\n`{ADDRESS}`\nTodo listo.',
    linkedWalletExisting: '✅ Teléfono verificado. Wallet:\n`{ADDRESS}`\nTodo listo.',
    walletNotFound: 'No se encontró la wallet.',
    balanceTitle: '*Saldo de {PHONE}*',
    topTokens: '*Principales tokens*',
    moreTokens: '… y {COUNT} más'
  },
  pt: {
    welcome: '👋 Bem-vindo ao ChatterPay! Sua carteira Web3 no Telegram.',
    walletError: 'Ocorreu um erro ao processar o pedido da sua carteira.',
    balanceError: 'Ocorreu um erro inesperado ao consultar seu saldo.',
    verificationUnavailable: 'Não foi possível iniciar a verificação do telefone agora.',
    verifyUnavailable: 'Não foi possível verificar o código agora.',
    sharePhone: 'Compartilhar meu telefone 📱',
    linkIntro: [
      'Para continuar, precisamos vincular seu Telegram à sua conta do ChatterPay no WhatsApp.',
      '',
      'Se você ainda não tem uma, pode criá-la em chatterpay.net.',
      '',
      'Se você já tem uma conta, digite seu número de telefone no formato internacional ou toque em “{SHARE_PHONE}”.',
      'Vamos enviar um código de 6 dígitos para o bot do ChatterPay no WhatsApp. Digite esse código aqui para concluir a vinculação.'
    ].join('\n'),
    balanceLinkIntro: [
      'Para ver seu saldo, precisamos vincular seu Telegram à sua conta do ChatterPay no WhatsApp.',
      '',
      'Se você já tem uma conta, envie /wallet e siga os passos para vincular seu telefone.',
      'Se você ainda não tem uma conta, pode criá-la em chatterpay.net e depois usar /wallet.'
    ].join('\n'),
    invalidPhone:
      'Número de telefone inválido. Envie um número válido (sem espaços nem símbolos) ou toque em “{SHARE_PHONE}”.',
    verificationNotStarted: 'Não foi possível iniciar a verificação. Tente novamente.',
    codeSent:
      'Enviamos um código de 6 dígitos para o seu WhatsApp ({PHONE}). Digite-o aqui para continuar.',
    codeExpired: 'Seu código de verificação expirou. Envie /wallet novamente para recomeçar.',
    typeCode: 'Digite o código de 6 dígitos que enviamos para o seu WhatsApp.',
    missingTelegramId: 'Não é possível concluir a vinculação: falta o ID de usuário do Telegram.',
    codeUsed: 'Esse código não pode mais ser usado. Envie /wallet novamente para recomeçar.',
    codeInvalid: 'Esse código não é válido. Tente novamente.',
    walletCreated: '🆕 Carteira criada:\n`{ADDRESS}`\nVocê já pode usar o ChatterPay 🚀',
    walletExisting: '✅ Carteira:\n`{ADDRESS}`\nBem-vindo de volta 💸',
    linkedWalletCreated: '✅ Telefone verificado. Carteira criada:\n`{ADDRESS}`\nTudo pronto.',
    linkedWalletExisting: '✅ Telefone verificado. Carteira:\n`{ADDRESS}`\nTudo pronto.',
    walletNotFound: 'Carteira não encontrada.',
    balanceTitle: '*Saldo de {PHONE}*',
    topTokens: '*Principais tokens*',
    moreTokens: '… e mais {COUNT}'
  }
} as const satisfies Record<NotificationLanguage, Record<string, string>>;

export type TelegramTextKey = keyof (typeof TEXTS)['en'];

/**
 * A Telegram reply in `language`, English when it is unknown, with `{NAME}` placeholders replaced
 * by `values`.
 */
export function telegramText(
  language: NotificationLanguage | undefined,
  key: TelegramTextKey,
  values: Record<string, string> = {}
): string {
  const texts = TEXTS[language ?? 'en'];
  const filled: Record<string, string> = { SHARE_PHONE: texts.sharePhone, ...values };
  return Object.entries(filled).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, value),
    texts[key] as string
  );
}

/**
 * Language of the replies to a Telegram user: the notification language of the linked account,
 * otherwise the `language_code` Telegram sends for the user's app when it is en, es or pt (regional
 * variants included), otherwise `undefined`.
 */
export async function telegramUserLanguage(
  linkedPhone: string | null | undefined,
  telegramLanguageCode: unknown
): Promise<NotificationLanguage | undefined> {
  if (linkedPhone) return mongoUserService.getUserSettingsLanguage(linkedPhone);
  return normalizeRequestLanguage(telegramLanguageCode);
}

/**
 * `telegramUserLanguage` for a Telegram user id, for replies that do not know yet whether the user
 * is linked. A failed lookup falls back to `language_code`.
 */
export async function telegramUserLanguageById(
  telegramId: string | null | undefined,
  telegramLanguageCode: unknown
): Promise<NotificationLanguage | undefined> {
  try {
    const linked = telegramId ? await mongoUserService.getUserByTelegramId(telegramId) : null;
    return await telegramUserLanguage(linked?.phone_number, telegramLanguageCode);
  } catch {
    return normalizeRequestLanguage(telegramLanguageCode);
  }
}
