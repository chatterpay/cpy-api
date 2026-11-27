import { AsyncLocalStorage } from 'node:async_hooks';

import { areSamePhoneNumber } from '../helpers/formatHelper';
import { type NotificationLanguage, notificationLanguages } from '../types/commonType';

/**
 * Language of the conversation that started the current request, for the user who started it.
 *
 * It is never saved: the account keeps `settings.notifications.language` for every message that
 * does not belong to this request.
 */
type RequestLanguage = { channelUserId: string; language: NotificationLanguage };

const requestLanguageStorage = new AsyncLocalStorage<RequestLanguage>();

/**
 * `en`, `es` or `pt` from a `preferred_language` value; regional tags (`es-AR`, `pt_BR`) give their
 * base language. Anything else gives `undefined`.
 */
export function normalizeRequestLanguage(value: unknown): NotificationLanguage | undefined {
  if (typeof value !== 'string') return undefined;
  const base = value.trim().toLowerCase().split(/[-_]/)[0];
  return notificationLanguages.includes(base as NotificationLanguage)
    ? (base as NotificationLanguage)
    : undefined;
}

/**
 * Runs `fn` with `language` as the language of the messages addressed to `channelUserId`. The value
 * follows every promise and timer `fn` starts, notifications sent after the reply included.
 */
export function runWithRequestLanguage<T>(
  channelUserId: string,
  language: NotificationLanguage,
  fn: () => T
): T {
  return requestLanguageStorage.run({ channelUserId, language }, fn);
}

/**
 * The language of the current request when `channelUserId` is the user who started it, otherwise
 * `undefined`: another recipient (the receiver of a transfer, for instance) keeps the language of
 * their own account.
 */
export function requestLanguageFor(channelUserId: string): NotificationLanguage | undefined {
  const store = requestLanguageStorage.getStore();
  if (!store || !channelUserId) return undefined;
  return areSamePhoneNumber(store.channelUserId, channelUserId) ? store.language : undefined;
}
