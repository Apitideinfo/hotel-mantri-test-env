/**
 * Shared phone formatting and WhatsApp URL normalization utilities.
 * Ensures Indian 10-digit numbers never duplicate "91" or "++91" prefixes
 * and gracefully handles null/undefined/malformed legacy phone fields.
 */

/**
 * Normalize a phone number into E.164 digit form (without leading "+")
 * for WhatsApp wa.me links. Defaults 10-digit numbers to Indian (+91).
 */
export const normalizeIndianMobile = (rawPhone?: string | null): string => {
  if (!rawPhone || typeof rawPhone !== 'string') return '';
  let digits = rawPhone.replace(/\D/g, '');
  if (!digits) return '';

  // Strip repeated leading 91 prefixes (e.g. "91919876543210" -> "919876543210")
  while (digits.startsWith('91') && digits.length > 12) {
    digits = digits.slice(2);
  }

  // Strip "910" before a 10-digit number (e.g. "9109876543210" -> "919876543210")
  if (digits.startsWith('910') && digits.length === 13) {
    digits = `91${digits.slice(3)}`;
  }

  // Strip international dialing "00" prefix when present (e.g. "00919876543210")
  if (digits.startsWith('00') && digits.length >= 12) {
    digits = digits.slice(2);
    while (digits.startsWith('91') && digits.length > 12) {
      digits = digits.slice(2);
    }
  }

  // Strip single trunk "0" on 11-digit Indian number ("09876543210" -> "9876543210")
  if (digits.startsWith('0') && digits.length === 11) {
    digits = digits.slice(1);
  }

  // Standard 10-digit Indian mobile -> prepend 91
  if (digits.length === 10) {
    digits = `91${digits}`;
  }

  return digits;
};

/**
 * Build a validated https://wa.me/... link, or null if the phone is empty/too short.
 */
export const buildWhatsAppLink = (rawPhone?: string | null, message?: string): string | null => {
  const normalized = normalizeIndianMobile(rawPhone);
  if (!normalized || normalized.length < 10 || normalized.length > 15) {
    return null;
  }
  const base = `https://wa.me/${normalized}`;
  return message ? `${base}?text=${encodeURIComponent(message)}` : base;
};

/**
 * Format a phone string for UI/voucher display without duplicate "+", "++", or "+91+91".
 */
export const formatDisplayPhone = (rawPhone?: string | null): string => {
  if (!rawPhone || typeof rawPhone !== 'string') return '';
  const trimmed = rawPhone.trim();
  if (!trimmed) return '';

  // Remove repeated '+' signs and normalize digits for standard numbers
  const collapsedPlus = trimmed.replace(/^\++/, '+');
  const digits = normalizeIndianMobile(collapsedPlus);
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+91 ${digits.slice(2)}`;
  }
  if (digits.length >= 10 && digits.length <= 15) {
    return `+${digits}`;
  }
  return collapsedPlus;
};
