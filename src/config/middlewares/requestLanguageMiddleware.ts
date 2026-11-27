import type { FastifyReply, FastifyRequest, HookHandlerDoneFunction } from 'fastify';

import { isValidPhoneNumber } from '../../helpers/validationHelper';
import {
  normalizeRequestLanguage,
  runWithRequestLanguage
} from '../../services/requestLanguageService';
import { normalizeRoute, readStringField } from './blockedUserMiddleware';

/**
 * Bot routes that send texts to the user during the request or right after replying. Only these
 * read `preferred_language`; the bot sends it when the chat function declares it.
 */
const ROUTES_ACCEPTING_PREFERRED_LANGUAGE = new Set(
  [
    '/make_transaction/',
    '/swap',
    '/verify_security_pin/',
    '/get_security_status/',
    '/create_wallet/',
    '/get_wallet/',
    '/deposit_info/',
    '/multichain_deposit_cta/',
    '/nft/',
    '/mint_existing/'
  ].map(normalizeRoute)
);

/**
 * Runs the rest of the request with the `preferred_language` the bot sent, for the messages
 * addressed to the `channel_user_id` of the same request.
 *
 * A `preHandler` placed after `blockedUserMiddleware`: the fields live in the body, unparsed at
 * `onRequest`, and a blocked account is refused before anything else. Callback style, so the
 * handler starts inside the context. A missing or invalid value leaves the request untouched.
 */
export function requestLanguageMiddleware(
  request: FastifyRequest,
  _reply: FastifyReply,
  done: HookHandlerDoneFunction
): void {
  const route = normalizeRoute(request.routeOptions?.url ?? request.url);
  if (!ROUTES_ACCEPTING_PREFERRED_LANGUAGE.has(route)) {
    done();
    return;
  }

  const { body, query } = request;
  const language = normalizeRequestLanguage(
    readStringField(body, 'preferred_language') || readStringField(query, 'preferred_language')
  );
  const channelUserId =
    readStringField(body, 'channel_user_id') || readStringField(query, 'channel_user_id');

  if (!language || !isValidPhoneNumber(channelUserId)) {
    done();
    return;
  }

  runWithRequestLanguage(channelUserId, language, () => done());
}
