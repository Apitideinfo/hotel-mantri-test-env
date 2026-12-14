export type ExtraPersonKey = 'person_3' | 'person_4' | 'person_5';

export interface ExtraPersonOptionDef {
  key: ExtraPersonKey;
  label: string;
  shortLabel: string;
}

export interface ExtraPersonSelection {
  key: ExtraPersonKey;
  label: string;
  charge: number;
}

export type ExtraPersonChargesMap = Partial<Record<ExtraPersonKey, number>>;

/**
 * Returns the extra-person options applicable for a given room category name:
 * - Deluxe: 3rd Person
 * - Four bedroom / Fourbed: 5th Person
 * - Suite: 3rd Person and 4th Person
 */
export const getExtraPersonOptionsForCategory = (
  categoryName?: string | null,
): ExtraPersonOptionDef[] => {
  const upper = (categoryName || '').trim().toUpperCase();
  if (!upper) return [];

  if (upper.includes('SUITE')) {
    return [
      { key: 'person_3', label: '3rd Person', shortLabel: '3rd Person' },
      { key: 'person_4', label: '4th Person', shortLabel: '4th Person' },
    ];
  }

  if (
    upper.includes('FOURBED') ||
    upper.includes('FOUR BED') ||
    upper.includes('4BED') ||
    upper.includes('4 BED')
  ) {
    return [
      { key: 'person_5', label: '5th Person', shortLabel: '5th Person' },
    ];
  }

  if (upper.includes('DELUXE') && !upper.includes('SUPER DELUXE')) {
    return [
      { key: 'person_3', label: '3rd Person', shortLabel: '3rd Person' },
    ];
  }

  return [];
};

/**
 * Extracts configured default extra-person charges from a room category,
 * falling back to `extra_bed_charge` if specific keys are not yet populated.
 */
export const getCategoryExtraPersonCharges = (
  category?: {
    name?: string | null;
    extra_bed_charge?: number | null;
    extra_person_charges?: ExtraPersonChargesMap | null;
  } | null,
): ExtraPersonChargesMap => {
  if (!category) return {};
  const options = getExtraPersonOptionsForCategory(category.name);
  const raw = category.extra_person_charges || {};
  const fallback = Number(category.extra_bed_charge) || 0;
  const result: ExtraPersonChargesMap = {};

  for (const opt of options) {
    const val = raw[opt.key];
    if (typeof val === 'number' && !Number.isNaN(val)) {
      result[opt.key] = val;
    } else if (fallback > 0) {
      result[opt.key] = fallback;
    } else {
      result[opt.key] = 0;
    }
  }
  return result;
};

/**
 * Sums the per-night extra-person charge from an array of selections.
 */
export const calcExtraPersonPerNightTotal = (
  details?: ExtraPersonSelection[] | null,
): number => {
  if (!Array.isArray(details) || details.length === 0) return 0;
  return details.reduce((sum, item) => sum + (Number(item?.charge) || 0), 0);
};

/**
 * Normalizes extra_person_details from DB (handles array or null/undefined).
 */
export const normalizeExtraPersonDetails = (
  raw: unknown,
): ExtraPersonSelection[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is ExtraPersonSelection =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as any).key === 'string' &&
        typeof (item as any).label === 'string',
    )
    .map((item) => ({
      key: item.key,
      label: item.label,
      charge: Number(item.charge) || 0,
    }));
};

/**
 * Formats extra-person selections into a readable summary string,
 * e.g. "3rd Person (₹500/nt), 4th Person (₹500/nt)".
 */
export const formatExtraPersonSummary = (
  details?: ExtraPersonSelection[] | null,
): string => {
  if (!Array.isArray(details) || details.length === 0) return '';
  return details
    .map((d) => `${d.label} (₹${Math.round(Number(d.charge) || 0).toLocaleString('en-IN')}/nt)`)
    .join(', ');
};
