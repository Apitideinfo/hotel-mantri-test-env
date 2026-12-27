const GENERIC_HOTEL_WORDS = new Set([
  'HOTEL',
  'THE',
  'RESORT',
  'RESORTS',
  'INN',
  'LODGE',
  'GUEST',
  'HOUSE',
  'STAY',
  'STAYS',
  'MOTEL',
  'HOMESTAY',
  'VILLA',
  'VILLAS',
]);

const CONSONANTS = new Set('BCDFGHJKLMNPQRSTVWXYZ'.split(''));

/**
 * Derives a short uppercase 2-letter booking ID prefix from the hotel name.
 * Examples:
 * - "Hotel Gopal" -> "GP"
 * - "Hotel Gopal Palace" -> "GP"
 * - "Taj Palace" -> "TP"
 * - "Hotel Taj" -> "TJ"
 * - "" / null -> "HM"
 */
export function getHotelBookingPrefix(hotelName?: string | null): string {
  const cleaned = (hotelName || '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .trim();

  if (!cleaned) return 'HM';

  const rawWords = cleaned.split(/\s+/).filter(Boolean);
  if (rawWords.length === 0) return 'HM';

  const meaningful = rawWords.filter((w) => !GENERIC_HOTEL_WORDS.has(w));
  const words = meaningful.length > 0 ? meaningful : rawWords;

  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`;
  }

  const word = words[0];
  if (word.length === 1) return word;

  const first = word[0];
  for (let i = 1; i < word.length; i += 1) {
    if (CONSONANTS.has(word[i])) {
      return `${first}${word[i]}`;
    }
  }
  return word.slice(0, 2);
}

/**
 * Formats a reservation/booking ID with the hotel-specific prefix.
 * e.g. formatBookingId(uuid, "Hotel Gopal") -> "GP-E5D28E8A"
 *      formatBookingId(uuid, "Hotel Gopal", true) -> "GP-RES-E5D28E8A"
 */
export function formatBookingId(
  id: string | null | undefined,
  hotelName?: string | null,
  withResTag = false,
): string {
  const shortId = (id || '').slice(0, 8).toUpperCase();
  if (!shortId) return '';
  const prefix = getHotelBookingPrefix(hotelName);
  return withResTag ? `${prefix}-RES-${shortId}` : `${prefix}-${shortId}`;
}

/**
 * Builds a clean filename slug for a hotel's reservation PDF/voucher.
 */
export function getHotelFileSlug(hotelName?: string | null): string {
  const slug = (hotelName || 'Hotel-Mantri')
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'Hotel-Mantri';
}
