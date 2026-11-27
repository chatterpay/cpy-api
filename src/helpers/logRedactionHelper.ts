/**
 * Query parameters that carry a credential in a provider URL, such as the bundler's
 * `?apikey=` (Pimlico). Matched case-insensitively, by name.
 */
const CREDENTIAL_QUERY_PARAMS =
  /([?&](?:api[-_]?key|key|token|access[-_]?token|secret)=)[^&#\s"'\\]+/gi;

/**
 * Replaces the value of credential query parameters in a log line with `[REDACTED]`.
 *
 * The line is the final text the logger writes, so a URL reaches the log without its key whether a
 * caller interpolated it, passed it as an argument, or it came inside a serialized error. The URL
 * keeps its host and path, which is what identifies the provider when reading the log.
 *
 * @param text - A log line.
 * @returns The line with every credential value replaced.
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(CREDENTIAL_QUERY_PARAMS, '$1[REDACTED]');
}
