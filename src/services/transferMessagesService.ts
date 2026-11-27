/**
 * The sentence the user reads when a transfer request is refused before anything runs.
 *
 * The bot displays `data.message` of a refused transfer and never reads `data.details`, so the
 * reason has to travel in `data.message`, in the user's language. `data.details` keeps the English
 * reason for logs and for callers that already read it.
 *
 * The English text below is a fallback, not the message. `getNotificationTemplate` answers with an
 * empty string when the template is not in Mongo yet, and an empty or generic answer hides the
 * reason from the user. The fallback covers the window between the code being deployed and the
 * templates being loaded, and it is the same wording as the `en` variant.
 */

import { areSamePhoneNumber } from '../helpers/formatHelper';
import { Logger } from '../helpers/loggerHelper';
import { NotificationEnum } from '../models/templateModel';
import { getNotificationTemplate } from './notificationService';

/** The English reason returned in `data.details` for a transfer to the sender's own number. */
export const TRANSFER_TO_SELF_REASON = 'You cannot send money to yourself';

/** Templates that say why a transfer request was refused. */
export type TransferRefusalTemplate =
  | NotificationEnum.transfer_to_self
  | NotificationEnum.cross_chain_disabled;

/** The `en` wording of each template, used only while the template itself is missing. */
const FALLBACK_MESSAGE: Readonly<Record<TransferRefusalTemplate, string>> = {
  [NotificationEnum.transfer_to_self]:
    'You cannot send money to your own number. Please choose a different recipient.',
  [NotificationEnum.cross_chain_disabled]: 'Cross-chain transfers are currently disabled.'
};

/**
 * Whether a transfer goes to the sender's own phone number.
 *
 * @param channelUserId - The sender.
 * @param to - The destination, a phone number or a wallet address.
 * @returns True when both are present and name the same phone number.
 */
export function isTransferToSelf(channelUserId: unknown, to: unknown): boolean {
  if (typeof channelUserId !== 'string' || typeof to !== 'string') return false;
  if (!channelUserId.trim() || !to.trim()) return false;
  return areSamePhoneNumber(channelUserId.trim(), to.trim());
}

/**
 * Says why a transfer request was refused, in the user's language.
 *
 * @param channelUserId - Who is being told. Their settings decide the language.
 * @param template - The template that states the reason.
 * @returns The localized message, or its English wording when the template is not loaded.
 */
export async function transferRefusalMessage(
  channelUserId: string,
  template: TransferRefusalTemplate
): Promise<string> {
  const { message } = await getNotificationTemplate(channelUserId, template);

  if (message?.trim()) return message;

  Logger.warn(
    'transferRefusalMessage',
    `Notification template ${template} is missing; falling back to the English wording.`
  );
  return FALLBACK_MESSAGE[template];
}
