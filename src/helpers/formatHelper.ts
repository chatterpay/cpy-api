/**
 * Get phone number formatted by removing all non-numeric characters.
 * @param phone The phone number string that may contain symbols, spaces, or other non-numeric characters.
 * @returns A string containing only the numeric digits from the phone number.
 */
export function getPhoneNumberFormatted(phone: unknown): string {
  if (typeof phone !== 'string') {
    return '';
  }

  return phone.replace(/\D/g, '');
}

/**
 * Formats an identifier (phone number or address) with an optional name and masking.
 *
 * @param identifier - The identifier (phone number or address) to be displayed.
 * @param name - The name to be included with the identifier (optional).
 * @param maskIdentifier - If true, masks part of the identifier for privacy.
 * @returns A string containing the identifier (masked if applicable), optionally concatenated with the name in parentheses.
 */
export function formatIdentifierWithOptionalName(
  identifier: string,
  name?: string | null,
  maskIdentifier?: boolean
): string {
  let formattedIdentifier = identifier;

  if (maskIdentifier) {
    // Special handling for blockchain addresses
    if (formattedIdentifier.startsWith('0x')) {
      formattedIdentifier = `${identifier.slice(0, 4)}xxxx${identifier.slice(-4)}`;
    } else {
      // Mask the last 5 digits if maskIdentifier is true
      formattedIdentifier = `${identifier.slice(0, identifier.length - 5)}xxxxx`;
    }
  }

  return name ? `${formattedIdentifier} (${name})` : formattedIdentifier;
}

/**
 * Countries that write one mobile line in two spellings. `long` is the spelling WhatsApp uses as
 * the user's id: Argentina with the `9` after `54`, Mexico with the `1` after `52`.
 *
 * E.164 country codes are prefix-free, so the prefix alone identifies the country.
 */
const PHONE_SPELLINGS: ReadonlyArray<{ short: string; long: string }> = [
  { short: '54', long: '549' },
  { short: '52', long: '521' }
];

/**
 * The spellings of one phone number, in lookup order: the digits as given, then the other spelling
 * the country uses for the same line.
 *
 * @param phone - Raw phone number (may include +, spaces, or symbols).
 * @returns One or two digit strings; empty when the input has no digits.
 */
export function getPhoneNumberVariants(phone: unknown): string[] {
  const digits = getPhoneNumberFormatted(phone);
  if (!digits) return [];

  for (const { short, long } of PHONE_SPELLINGS) {
    if (digits.startsWith(long)) return [digits, short + digits.slice(long.length)];
    if (digits.startsWith(short)) return [digits, long + digits.slice(short.length)];
  }
  return [digits];
}

/**
 * The spelling a new user is stored under: the one WhatsApp uses as the user's id.
 *
 * The wallets are derived from the stored string, so a recipient created from a number typed in
 * the short spelling gets the same wallet they would have got by writing to the bot themselves.
 *
 * @param phone - Raw phone number (may include +, spaces, or symbols).
 * @returns The digits, in the long spelling when the country has one.
 */
export function getPhoneNumberForNewUser(phone: unknown): string {
  const digits = getPhoneNumberFormatted(phone);
  for (const { short, long } of PHONE_SPELLINGS) {
    if (digits.startsWith(short) && !digits.startsWith(long)) {
      return long + digits.slice(short.length);
    }
  }
  return digits;
}

/**
 * Converts a raw on-chain token amount (big integer string) into a human-readable decimal value.
 *
 * This helper divides the raw integer representation (e.g. wei, smallest token unit)
 * by `10 ** decimals` to obtain the standard user-facing numeric amount.
 * Use this only for display or lightweight arithmetic, as large values may lose precision in JS `number`.
 *
 * @param {string} rawValue - The raw integer amount as a string (e.g. "1000000000000000000").
 * @param {number} decimals - Number of decimals the token uses (e.g. 18 for ETH/USDT).
 * @returns {number} The value expressed in whole tokens with decimals applied.
 */
export const formatTokenAmount = (rawValue: string, decimals: number): number => {
  const divisor = 10 ** decimals;
  return Number(rawValue) / divisor;
};

/**
 * Checks whether two phone numbers represent the same destination.
 *
 * It compares:
 * 1) Exact match across normalized variants (handles regional quirks like AR 54/549, MX 52/521).
 * 2) Suffix match for cases where one side is missing the country code (e.g. local numbers).
 *
 * @param {string} a - First phone number (raw; may include +, spaces, symbols).
 * @param {string} b - Second phone number (raw; may include +, spaces, symbols).
 * @returns {boolean} True if both inputs likely refer to the same phone number.
 */
export function areSamePhoneNumber(a: string, b: string): boolean {
  const aDigits = getPhoneNumberFormatted(a ?? '');
  const bDigits = getPhoneNumberFormatted(b ?? '');

  if (!aDigits || !bDigits) return false;

  const aVariants = new Set<string>(getPhoneNumberVariants(aDigits));
  const bVariants = new Set<string>(getPhoneNumberVariants(bDigits));

  // 1) Exact match across variants
  for (const v of aVariants) {
    if (bVariants.has(v)) return true;
  }

  // 2) Suffix match (handles missing country code)
  const suffixLengths: readonly number[] = [10, 11];

  const aSuffixes = buildSuffixSet(aVariants, suffixLengths);
  const bSuffixes = buildSuffixSet(bVariants, suffixLengths);

  for (const s of aSuffixes) {
    if (bSuffixes.has(s)) return true;
  }

  return false;
}

/**
 * Builds a set of suffixes (last N digits) from the given phone variants.
 *
 * @param {ReadonlySet<string>} variants - Phone variants as digit-only strings.
 * @param {readonly number[]} lengths - Suffix lengths to include (e.g. 10, 11).
 * @returns {Set<string>} Set containing suffixes extracted from all variants.
 */
function buildSuffixSet(variants: ReadonlySet<string>, lengths: readonly number[]): Set<string> {
  const out = new Set<string>();

  for (const v of variants) {
    for (const len of lengths) {
      if (v.length >= len) out.add(v.slice(-len));
    }
  }

  return out;
}
