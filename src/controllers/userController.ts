import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  returnErrorResponse,
  returnErrorResponseAsSuccess,
  returnSuccessResponse
} from '../helpers/requestHelper';
import { isValidPhoneNumber } from '../helpers/validationHelper';
import { NotificationEnum } from '../models/templateModel';
import { mongoUserService } from '../services/mongo/mongoUserService';
import { getNotificationTemplate } from '../services/notificationService';
import { type NotificationLanguage, notificationLanguages } from '../types/commonType';

/**
 * Sets the notification language of a user, as requested by the user in the bot conversation.
 */
export const updateUserLanguage = async (
  request: FastifyRequest<{ Body: { channel_user_id: string; language: string } }>,
  reply: FastifyReply
): Promise<FastifyReply> => {
  const logKey = `[op:updateUserLanguage]`;
  try {
    if (!request.body) {
      return await returnErrorResponse(
        'updateUserLanguage',
        logKey,
        reply,
        400,
        'You have to send a body with this request'
      );
    }

    const { channel_user_id, language } = request.body;

    if (!channel_user_id || !isValidPhoneNumber(channel_user_id)) {
      return await returnErrorResponseAsSuccess(
        'updateUserLanguage',
        logKey,
        reply,
        'Missing channel_user_id in body',
        false,
        channel_user_id,
        `'${channel_user_id}' is invalid. 'channel_user_id' parameter must be a phone number (without spaces or symbols)`
      );
    }

    const lang = (language ?? '').trim().toLowerCase();
    if (!notificationLanguages.includes(lang as NotificationLanguage)) {
      return await returnErrorResponseAsSuccess(
        'updateUserLanguage',
        logKey,
        reply,
        `Unsupported language. Supported languages: ${notificationLanguages.join(', ')}`,
        false,
        channel_user_id
      );
    }

    const updated = await mongoUserService.updateUserNotificationLanguage(
      channel_user_id,
      lang as NotificationLanguage
    );

    if (!updated) {
      const { message } = await getNotificationTemplate(
        channel_user_id,
        NotificationEnum.wallet_not_created
      );
      return await returnErrorResponseAsSuccess(
        'updateUserLanguage',
        logKey,
        reply,
        message,
        false,
        channel_user_id
      );
    }

    return await returnSuccessResponse(reply, 'User language updated successfully', {
      language: lang
    });
  } catch (error) {
    return returnErrorResponse('updateUserLanguage', '', reply, 500, 'Internal Server Error');
  }
};
