import mongoose from 'mongoose';
import { Logger } from '../helpers/loggerHelper';
import { MONGO_URI } from './constants';

/** Wait between connection retries, growing up to MAX_RETRY_DELAY_MS. */
const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * How long mongoose waits for a server to be selected before giving up on a
 * single attempt. Kept well under Cloud Run's startup probe budget so a slow
 * cluster surfaces as a retry instead of a hung boot. It does not bound the
 * DNS lookup of a `mongodb+srv` URI, which the startup deadline in index.ts does.
 */
const SERVER_SELECTION_TIMEOUT_MS = 10_000;

/** Longest error message kept in a retry log line. */
const MAX_ERROR_MESSAGE_LENGTH = 200;

/**
 * Whether the database connection is currently usable.
 * @returns {boolean} True when mongoose reports an established connection
 */
export function isDatabaseConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

/**
 * Connects to the MongoDB database using the provided URI or a default local URI.
 * @returns {Promise<void>} Resolves once the connection is established or throws an error if the connection fails
 */
export async function connectToDatabase(): Promise<void> {
  Logger.info('connectToDatabase', 'Connecting to database');
  const MongoURI: string = MONGO_URI ?? 'mongodb://localhost:27017/chatterpay';
  await mongoose.connect(MongoURI, {
    serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS
  });
  Logger.info('connectToDatabase', 'MongoDB connected');
}

/**
 * One-line description of a connection error for the retry log.
 *
 * A server selection error carries the whole cluster topology and a generic message about the
 * Atlas IP access list; only its reason type is kept. Other errors (DNS, authentication) keep
 * their message, shortened.
 *
 * @param {unknown} error - What `mongoose.connect` threw
 * @returns {string} e.g. `MongooseServerSelectionError (ReplicaSetNoPrimary)`
 */
export function describeConnectionError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error).slice(0, MAX_ERROR_MESSAGE_LENGTH);
  }
  const { reason, code } = error as Error & { reason?: { type?: unknown }; code?: unknown };
  const details: string[] = [];
  if (typeof reason?.type === 'string') {
    details.push(reason.type);
  }
  if (code !== undefined) {
    details.push(`code ${String(code)}`);
  }
  if (!error.name.includes('ServerSelectionError')) {
    details.push(error.message.slice(0, MAX_ERROR_MESSAGE_LENGTH));
  }
  return details.length > 0 ? `${error.name} (${details.join('; ')})` : error.name;
}

/**
 * Connects to MongoDB, retrying with exponential backoff until it succeeds.
 *
 * index.ts awaits this before the server is built, so port 8080 stays closed until the
 * database answers; the retries have no limit of their own, the startup deadline in index.ts
 * bounds them. A new Cloud Run instance with Direct VPC egress can take tens of seconds to reach
 * Atlas, so failed attempts are warnings: an error here would raise the production alert for a
 * startup that recovers on its own.
 *
 * @returns {Promise<void>} Resolves once the connection is established
 */
export async function connectToDatabaseWithRetry(): Promise<void> {
  const startedAt: number = Date.now();
  let delay: number = INITIAL_RETRY_DELAY_MS;
  let attempt: number = 0;

  while (!isDatabaseConnected()) {
    attempt += 1;
    try {
      // eslint-disable-next-line no-await-in-loop
      await connectToDatabase();
      if (attempt > 1) {
        Logger.warn(
          'connectToDatabaseWithRetry',
          `MongoDB connected on attempt ${attempt}, ${Date.now() - startedAt}ms after the first one`
        );
      }
      return;
    } catch (error) {
      Logger.warn(
        'connectToDatabaseWithRetry',
        `MongoDB connection attempt ${attempt} failed ${Date.now() - startedAt}ms after the first one: ${describeConnectionError(error)}; retrying in ${delay}ms`
      );
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
      delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS);
    }
  }
}

/**
 * Closes the mongoose connection, including one still being opened.
 * @returns {Promise<void>} Resolves once the connection is closed
 */
export async function closeDatabaseConnection(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.close();
  }
}
