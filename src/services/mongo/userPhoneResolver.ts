import type { Types } from 'mongoose';

import { getPhoneNumberVariants } from '../../helpers/formatHelper';
import { Logger } from '../../helpers/loggerHelper';
import { type IUser, UserModel } from '../../models/userModel';

/**
 * Phone number → user.
 *
 * This module is the only code that filters users by `phone_number`;
 * `test/architecture/userPhoneLookup.test.ts` fails when a filter on that field appears anywhere
 * else. A phone number reaches the backend in more than one spelling (Argentina with and without
 * the `9` after `54`, Mexico with and without the `1` after `52`). A lookup by the exact string
 * misses the account stored under the other spelling: a transfer to that number then creates a
 * second user, whose wallet is derived from a number nobody writes from, and "create wallet" from
 * WhatsApp creates another one for the owner, empty.
 *
 * Resolution order: the account stored under the digits given, then the account stored under the
 * other spelling. Exact first keeps every caller that passes a `phone_number` read from a user
 * document on that same user, also when both spellings exist as separate accounts.
 *
 * Callers that write to the resolved user filter by its `_id` ({@link findUserIdByPhone}).
 * Anything derived from the phone number (wallets, keys, referral code) is derived from the
 * resolved user's stored `phone_number`, never from the digits the request carried.
 */

/**
 * Picks the user stored under the first candidate that has one.
 *
 * @param users - Users whose `phone_number` is one of the candidates.
 * @param candidates - Spellings in resolution order.
 * @returns The user, or `null`.
 */
function pickByCandidateOrder<T extends { phone_number?: string }>(
  users: T[],
  candidates: string[]
): T | null {
  if (new Set(users.map((user) => user.phone_number)).size > 1) {
    Logger.warn(
      'userPhoneResolver',
      `Phone ${candidates.join(' / ')} is stored as more than one user; resolving ${candidates[0]} first`
    );
  }
  for (const candidate of candidates) {
    const user = users.find((entry) => entry.phone_number === candidate);
    if (user) return user;
  }
  return null;
}

/**
 * The user a phone number resolves to, as a Mongoose document.
 *
 * @param phone - Phone number in any accepted format.
 * @returns The user, or `null` when no spelling of the number is stored.
 */
export async function findUserByPhone(phone: unknown): Promise<IUser | null> {
  const candidates = getPhoneNumberVariants(phone);
  if (candidates.length === 0) return null;

  const users: IUser[] = await UserModel.find({ phone_number: { $in: candidates } });
  return pickByCandidateOrder(users, candidates);
}

/**
 * The user a phone number resolves to, as a plain object.
 *
 * @param phone - Phone number in any accepted format.
 * @param projection - Fields to read, space separated; `phone_number` is always added because the
 *   resolution order depends on it. Omitted, the whole document.
 * @returns The user, or `null` when no spelling of the number is stored.
 */
export async function findLeanUserByPhone<T extends object = IUser>(
  phone: unknown,
  projection?: string
): Promise<(T & { _id: Types.ObjectId; phone_number: string }) | null> {
  const candidates = getPhoneNumberVariants(phone);
  if (candidates.length === 0) return null;

  type Row = T & { _id: Types.ObjectId; phone_number: string };
  const users = await UserModel.find(
    { phone_number: { $in: candidates } },
    projection === undefined ? undefined : `${projection} phone_number`
  ).lean<Row[]>();
  return pickByCandidateOrder(users, candidates);
}

/**
 * The `_id` of the user a phone number resolves to, for writes that filter by it.
 *
 * A filter built as `{ _id: await findUserIdByPhone(phone) }` matches no document when the number
 * is not stored, which is the outcome the exact-string filter it replaces had.
 *
 * @param phone - Phone number in any accepted format.
 * @returns The id, or `null` when no spelling of the number is stored.
 */
export async function findUserIdByPhone(phone: unknown): Promise<Types.ObjectId | null> {
  const user = await findLeanUserByPhone<{ _id: Types.ObjectId }>(phone, '_id');
  return user?._id ?? null;
}

/**
 * How many users are stored under exactly this `phone_number`, without trying other spellings.
 *
 * For checks about one stored string (the key material is derived from it), not for finding a user.
 *
 * @param phoneNumber - A `phone_number` as stored.
 * @param limit - Stop counting at this many.
 * @returns The count, at most `limit`.
 */
export async function countUsersStoredUnderPhone(
  phoneNumber: string,
  limit: number
): Promise<number> {
  return UserModel.countDocuments({ phone_number: phoneNumber }, { limit });
}
