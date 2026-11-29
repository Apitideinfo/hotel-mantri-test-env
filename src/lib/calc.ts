import type { DailyReport, DailyReportInput, RoomChartEntry, OtherDailyEntriesInput, SourceCategory, DerivedReport, GstMode, GstType, GstSlab, MtdYtdData, CashFlowData } from './types.ts';
import type { PaymentTransaction } from './financialLedger.ts';
import { reconcilePaymentLedger } from './financialLedger.ts';
export { generateOccupiedStayNights } from './authoritativeRevenue.ts';

export const toNum = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

export const fmtMoney = (n: number): string => {
  const v = toNum(n);
  return v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export const fmtInt = (n: number): string => {
  const v = Math.round(toNum(n));
  return v.toLocaleString('en-IN');
};

export const getTodayLocal = (): string => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  } catch {
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
};

export const addDays = (dateStr: string, n: number): string => {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || '';
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  if (isNaN(dt.getTime())) return dateStr;
  const year = dt.getUTCFullYear();
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const day = String(dt.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const calcStayNights = (arrival?: string | null, departure?: string | null): number => {
  if (!arrival || !departure) return 1;
  const [y1, m1, d1] = arrival.slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = departure.slice(0, 10).split('-').map(Number);
  if (!y1 || !m1 || !d1 || !y2 || !m2 || !d2) return 1;
  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);
  const diffDays = Math.round((utc2 - utc1) / 86400000);
  return diffDays > 0 ? diffDays : 1;
};

/**
 * Authoritative stay date interval overlap rule:
 * Two stays overlap if and only if:
 *   checkInA < checkOutB AND checkOutA > checkInB
 * Checkout day is NOT an occupied night.
 * Adjacent checkout/checkin (checkOutA === checkInB) is VALID (does not overlap).
 */
export const isStayOverlapping = (inA: string, outA: string, inB: string, outB: string): boolean => {
  if (!inA || !outA || !inB || !outB) return false;
  const a1 = inA.slice(0, 10);
  const a2 = outA.slice(0, 10);
  const b1 = inB.slice(0, 10);
  const b2 = outB.slice(0, 10);
  return a1 < b2 && a2 > b1;
};

/**
 * Canonical night generator for Hotel Mantri revenue recognition.
 *
 * Business Rule (Source of Truth):
 *   Room revenue is recognized for each night the guest occupies the room.
 *   checkInDate  → INCLUDED  (first occupied night)
 *   checkOutDate → EXCLUDED  (departure / check-out morning)
 *
 * Example: checkIn=2026-08-31, checkOut=2026-09-02
 *   → ['2026-08-31', '2026-09-01']
 *   → NOT '2026-09-02'
 *
 * Timezone safety: all arithmetic uses UTC integers (YYYY-MM-DD string parts),
 * never new Date(string) local conversion.
 */
export const generateOccupiedNights = (checkIn: string, checkOut: string): string[] => {
  const nights: string[] = [];
  if (!checkIn || !checkOut) return nights;
  const ci = checkIn.slice(0, 10);
  const co = checkOut.slice(0, 10);
  if (ci >= co) {
    // Same-day / day-use: single business date is the check-in date
    nights.push(ci);
    return nights;
  }
  // Walk from checkIn up to (but not including) checkOut
  const [sy, sm, sd] = ci.split('-').map(Number);
  let cursor = Date.UTC(sy, sm - 1, sd);
  const [ey, em, ed] = co.split('-').map(Number);
  const end = Date.UTC(ey, em - 1, ed);
  while (cursor < end) {
    const d = new Date(cursor);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    nights.push(`${yyyy}-${mm}-${dd}`);
    cursor += 86400000;
  }
  return nights;
};

export const calcArr = (roomSale: number, roomsOccupied: number): number =>
  roomsOccupied > 0 ? toNum(roomSale) / roomsOccupied : 0;

export const calcOcc = (roomsOccupied: number, totalRooms: number): number => {
  const tot = Math.max(0, toNum(totalRooms));
  if (tot <= 0) return 0;
  const occ = Math.min(Math.max(0, toNum(roomsOccupied)), tot);
  return (occ / tot) * 100;
};

export const calcRevpar = (roomRevenue: number, totalRooms: number, periodDays: number = 1): number =>
  totalRooms > 0 && periodDays > 0 ? toNum(roomRevenue) / (totalRooms * periodDays) : 0;

export const calcTotalRevenue = (r: { room_sale_amount: number; kitchen: number; other_income: number; other_revenue_entries?: number }): number =>
  toNum(r.room_sale_amount) + toNum(r.kitchen) + toNum(r.other_income) + toNum(r.other_revenue_entries);

export const calcTotalExpenses = (r: { housekeeping_supply: number; other_expense: number; maintenance_bill: number; finance_expenses?: number }): number =>
  toNum(r.housekeeping_supply) + toNum(r.other_expense) + toNum(r.maintenance_bill) + toNum(r.finance_expenses);

// Closing rooms = total rooms - rooms occupied (for tomorrow's status)
export const calcClosingRooms = (roomsOccupied: number, totalRooms: number): number =>
  Math.max(0, totalRooms - toNum(roomsOccupied));

export interface SummaryRow {
  label: string;
  value: string;
}

export interface ReportSummary {
  arr: number;
  occ: number;
  totalRevenue: number;
  totalExpenses: number;
  closingRooms: number;
  cashClosing: number;
}

export const summarize = (r: DailyReport | DailyReportInput, totalRooms: number): ReportSummary => ({
  arr: calcArr(r.room_sale_amount, r.rooms_occupied),
  occ: calcOcc(r.rooms_occupied, totalRooms),
  totalRevenue: calcTotalRevenue(r),
  totalExpenses: calcTotalExpenses(r),
  closingRooms: calcClosingRooms(r.rooms_occupied, totalRooms),
  cashClosing: toNum((r as DailyReport).cash_closing),
});

// Cash closing = previous cash closing + cash + other income - total expenses - salary advance
//               - maintenance bill - cash handover - bank cash deposit.
// Room revenue is NOT double counted (room sale is collected via `cash`/`bank` already).
export const calcCashClosing = (
  prevClosing: number,
  r: { cash: number; other_income: number; housekeeping_supply: number; other_expense: number;
       salary_advance: number; maintenance_bill: number; cash_handover_md: number; bank_cash_deposit: number }
): number =>
  toNum(prevClosing)
  + toNum(r.cash)
  + toNum(r.other_income)
  - toNum(r.housekeeping_supply)
  - toNum(r.other_expense)
  - toNum(r.salary_advance)
  - toNum(r.maintenance_bill)
  - toNum(r.cash_handover_md)
  - toNum(r.bank_cash_deposit);

export interface PeriodAggregate {
  totalRooms: number;
  roomsSold: number;
  dayUseRoom: number;
  complimentary: number;
  arr: number;
  occ: number;
  roomRevenue: number;
  fbRevenue: number;
  miscRevenue: number;
  totalRevenue: number;
}

export const aggregatePeriod = (reports: DailyReport[], totalRooms: number, periodDays: number): PeriodAggregate => {
  let roomsSold = 0;
  let complimentary = 0;
  let roomRevenue = 0;
  let fbRevenue = 0;
  let miscRevenue = 0;
  for (const r of reports) {
    roomsSold += toNum(r.rooms_occupied);
    complimentary += toNum(r.complimentary_room);
    roomRevenue += toNum(r.room_sale_amount);
    fbRevenue += toNum(r.kitchen);
    miscRevenue += toNum(r.other_income);
  }
  const totalRevenue = roomRevenue + fbRevenue + miscRevenue;
  const arr = roomsSold > 0 ? roomRevenue / roomsSold : 0;
  const occ = totalRooms > 0 && periodDays > 0 ? (roomsSold / (totalRooms * periodDays)) * 100 : 0;
  return {
    totalRooms,
    roomsSold,
    dayUseRoom: 0,
    complimentary,
    arr,
    occ,
    roomRevenue,
    fbRevenue,
    miscRevenue,
    totalRevenue,
  };
};

export const daysInMonth = (year: number, month: number): number =>
  new Date(year, month, 0).getDate();

// YTD days = Jan 1 through selected date inclusive (UTC calendar math avoids DST off-by-one)
export const ytdDays = (date: Date): number => {
  const utcDay = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const utcStart = Date.UTC(date.getFullYear(), 0, 1);
  return Math.max(1, Math.floor((utcDay - utcStart) / 86400000) + 1);
};

// ---- GST helpers ----

// Given an entered amount, GST type, and slab, compute taxable_amount, gst_amount, and invoice_total.
// No Scope:   gst = 0, taxable = entered, invoice_total = entered
// Inclusive:  entered already includes GST. taxable = entered / (1 + slab/100), gst = entered - taxable, invoice_total = entered
// Exclusive:  entered excludes GST. taxable = entered, gst = entered * slab/100, invoice_total = entered + gst
export const calcGstFull = (
  enteredAmount: number, gstType: GstType, slab: GstSlab
): { taxable: number; gst: number; invoiceTotal: number } => {
  const t = toNum(enteredAmount);
  const s = toNum(slab);
  if (gstType === 'No Scope' || s === 0) return { taxable: t, gst: 0, invoiceTotal: t };
  if (gstType === 'Inclusive') {
    const taxable = t / (1 + s / 100);
    return { taxable, gst: t - taxable, invoiceTotal: t };
  }
  // Exclusive
  const gst = t * (s / 100);
  return { taxable: t, gst, invoiceTotal: t + gst };
};

// Backward-compatible calcGst — returns { taxable, gst } using the old GstMode.
export const calcGst = (total: number, mode: GstMode, slab: GstSlab): { taxable: number; gst: number } => {
  const r = calcGstFull(total, mode, slab);
  return { taxable: r.taxable, gst: r.gst };
};

// Map GstType to GstMode for backward compatibility (No Scope -> Exclusive with slab 0)
export const gstTypeToMode = (t: GstType): GstMode => t === 'No Scope' ? 'Exclusive' : t;

// Split GST into CGST+SGST (intra-state) or IGST (inter-state).
// For simplicity, we compute both: CGST = SGST = gst/2, IGST = gst.
// The report screen decides which to display based on hotel state.
export const splitGst = (gst: number): { cgst: number; sgst: number; igst: number } => {
  const g = toNum(gst);
  return { cgst: g / 2, sgst: g / 2, igst: g };
};

// ---- Room Chart aggregation ----

export interface RoomChartAggregate {
  roomsOccupied: number;
  complimentary: number;
  roomRevenue: number;
  ota: number;
  directWalking: number;
  corporateAgent: number;
  phonebook: number;
  cash: number;
  bank: number;
  departures: number;
  expectedArrivals: number;
  // GST
  taxableRevenue: number;
  gstCollected: number;
  // Split payments
  payCash: number;
  payUpi: number;
  payCard: number;
  payBank: number;
  payAdvance: number;
  payBalance: number;
}

const SOURCE_KEYS: Record<SourceCategory, keyof RoomChartAggregate> = {
  'OTA': 'ota',
  'Direct/Walking': 'directWalking',
  'Corporate/Agent': 'corporateAgent',
  'Phonebook': 'phonebook',
};

/**
 * Revenue recognition test: is this room-night entry occupied on `date`?
 *
 * Business Rule:
 *   arrival  (checkInDate)  → INCLUDED
 *   departure (checkOutDate) → EXCLUDED
 *
 * Falls back to report_date when arrival/departure are absent (single-night entry).
 * Uses string comparison (YYYY-MM-DD) — timezone-safe, no Date() conversion.
 */
export const isStayOccupiedOnDate = (e: RoomChartEntry, date: string): boolean => {
  const arr = String((e.arrival && e.arrival.trim() !== '') ? e.arrival : (e.report_date || '')).slice(0, 10);
  const dep = String((e.departure && e.departure.trim() !== '') ? e.departure : (e.report_date || '')).slice(0, 10);
  if (arr >= dep) {
    // Same-day stay (day-use) or missing departure: occupied only on arr
    return arr === date;
  }
  // Standard multi-night: checkIn INCLUDED, checkOut EXCLUDED
  return arr <= date && dep > date;
};

/**
 * Returns the authoritative per-night room revenue for a single entry.
 *
 * Priority:
 *   1. room_rate  — explicit per-night rate set at booking time
 *   2. total / nights — derived rate when room_rate is absent
 *
 * This function NEVER returns the entire booking total for a multi-night stay.
 * That would incorrectly assign ₹2,400 to a single business date.
 */
export const getNightlyRoomRevenue = (e: RoomChartEntry, date?: string): number => {
  if (e.is_complimentary) return 0;
  if (date && (e as any).variable_nightly_rates && (e as any).variable_nightly_rates[date] !== undefined) {
    return toNum((e as any).variable_nightly_rates[date]);
  }
  const rr = toNum(e.room_rate);
  if (rr > 0) return rr;
  const tot = toNum(e.total);
  // Derive nights from dates when possible (authoritative), else e.nights
  const arr = String((e.arrival && e.arrival.trim() !== '') ? e.arrival : (e.report_date || '')).slice(0, 10);
  const dep = String((e.departure && e.departure.trim() !== '') ? e.departure : (e.report_date || '')).slice(0, 10);
  const n = arr < dep ? Math.max(1, calcStayNights(arr, dep)) : Math.max(1, toNum(e.nights) || 1);
  return tot > 0 ? tot / n : 0;
};

export const aggregateRoomChart = (
  entries: RoomChartEntry[],
  targetDate?: string,
  paymentTransactions?: PaymentTransaction[],
  hotelId?: string
): RoomChartAggregate => {
  const agg: RoomChartAggregate = {
    roomsOccupied: 0, complimentary: 0, roomRevenue: 0,
    ota: 0, directWalking: 0, corporateAgent: 0, phonebook: 0,
    cash: 0, bank: 0, departures: 0, expectedArrivals: 0,
    taxableRevenue: 0, gstCollected: 0,
    payCash: 0, payUpi: 0, payCard: 0, payBank: 0, payAdvance: 0, payBalance: 0,
  };

  const seenOccupiedRooms = new Set<string>();

  // 1. REVENUE ACCRUAL: Strictly across occupied nights [checkIn, checkOut)
  for (const e of entries) {
    if (hotelId && e.hotel_id && e.hotel_id !== hotelId) continue;

    const arr = String((e.arrival && e.arrival.trim() !== '') ? e.arrival : (e.report_date || '')).slice(0, 10);
    const dep = String((e.departure && e.departure.trim() !== '') ? e.departure : (e.report_date || '')).slice(0, 10);

    if (targetDate) {
      if (arr === targetDate) agg.expectedArrivals += 1;
      if (dep === targetDate) agg.departures += 1;
    }

    const isOccupied = targetDate ? isStayOccupiedOnDate(e, targetDate) : false;

    if (isOccupied) {
      const isRoomRev = !e.revenue_category || e.revenue_category === 'Room Revenue';
      const nightlyRate = getNightlyRoomRevenue(e, targetDate);
      const derivedNights = arr < dep ? Math.max(1, calcStayNights(arr, dep)) : Math.max(1, toNum(e.nights) || 1);
      const nightlyTaxable = toNum(e.taxable_amount) > 0 ? toNum(e.taxable_amount) / derivedNights : nightlyRate;
      const nightlyGst = toNum(e.gst_amount) > 0 ? toNum(e.gst_amount) / derivedNights : 0;

      // Count each physical room only once for occupancy
      const rawRoom = (e.room_no || '').trim().toLowerCase();
      const isPhysical = rawRoom && rawRoom !== 'unassigned' && rawRoom !== 'tbd';
      const roomKey = isPhysical ? `room_${rawRoom}` : `entry_${e.id || e.reservation_id || Math.random()}`;

      if (!seenOccupiedRooms.has(roomKey)) {
        seenOccupiedRooms.add(roomKey);
        if (e.is_complimentary) {
          agg.complimentary += 1;
        } else {
          agg.roomsOccupied += 1;
        }
      }

      if (!e.is_complimentary && isRoomRev) {
        agg.roomRevenue += nightlyRate;
        const key = SOURCE_KEYS[e.source_category] ?? 'directWalking';
        (agg[key] as number) += nightlyRate;
        agg.taxableRevenue += nightlyTaxable;
        agg.gstCollected += nightlyGst;
      }
    }
  }

  // 2. PAYMENT / COLLECTION: Strictly across actual payment dates
  const transactions = (paymentTransactions && paymentTransactions.length > 0)
    ? paymentTransactions
    : reconcilePaymentLedger({ roomChartEntries: entries });

  for (const tx of transactions) {
    const txDate = tx.payment_date ? tx.payment_date.slice(0, 10) : '';
    if (targetDate && txDate !== targetDate) continue;
    if (tx.status !== 'successful') continue;

    const amt = toNum(tx.amount);
    switch (tx.payment_method) {
      case 'Cash':
        agg.payCash += amt;
        agg.cash += amt;
        break;
      case 'UPI':
        agg.payUpi += amt;
        break;
      case 'Card':
        agg.payCard += amt;
        break;
      case 'Bank':
      case 'Gateway':
      case 'OTA':
      case 'Cheque':
        agg.payBank += amt;
        agg.bank += amt;
        break;
      default:
        if (String(tx.payment_method || '').toLowerCase().includes('cash')) {
          agg.payCash += amt;
          agg.cash += amt;
        } else if (String(tx.payment_method || '').toLowerCase().includes('card')) {
          agg.payCard += amt;
        } else if (String(tx.payment_method || '').toLowerCase().includes('upi')) {
          agg.payUpi += amt;
        } else {
          agg.payBank += amt;
          agg.bank += amt;
        }
    }
  }

  // Calculate uncollected balance for active entries
  for (const e of entries) {
    if (targetDate ? isStayOccupiedOnDate(e, targetDate) : true) {
      agg.payBalance += toNum(e.pay_balance);
      agg.payAdvance += toNum(e.pay_advance);
    }
  }

  return agg;
};

// ── Category-wise occupancy (future-ready) ──────────────────────────────────

export interface CategoryOccupancy {
  category: string;
  totalRooms: number;
  occupied: number;
  occPercent: number;
}

export const aggregateByCategory = (
  entries: RoomChartEntry[],
  categories: { name: string; is_active: boolean }[],
  totalRooms: number,
): CategoryOccupancy[] => {
  const catMap = new Map<string, { total: number; occupied: number }>();
  for (const c of categories) {
    if (c.is_active) catMap.set(c.name, { total: 0, occupied: 0 });
  }
  for (const e of entries) {
    const cat = e.room_category || 'Standard';
    if (!catMap.has(cat)) catMap.set(cat, { total: 0, occupied: 0 });
    const entry = catMap.get(cat)!;
    entry.total += 1;
    if (!e.is_complimentary) entry.occupied += 1;
  }
  return Array.from(catMap.entries())
    .map(([category, v]) => ({
      category,
      totalRooms: v.total,
      occupied: v.occupied,
      occPercent: v.total > 0 ? (v.occupied / v.total) * 100 : 0,
    }))
    .sort((a, b) => a.category.localeCompare(b.category));
};

// Departures today = entries whose departure == report_date.
// Expected arrivals tomorrow = entries whose arrival == report_date + 1 (not yet checked in).
export const calcTomorrowStatus = (entries: RoomChartEntry[], reportDate: string) => {
  const next = new Date(reportDate + 'T00:00:00');
  next.setDate(next.getDate() + 1);
  const nextStr = next.toISOString().slice(0, 10);
  let departures = 0;
  let expectedArrivals = 0;
  for (const e of entries) {
    if (e.departure && e.departure === reportDate) departures += 1;
  }
  for (const e of entries) {
    if (e.arrival && e.arrival === nextStr) expectedArrivals += 1;
  }
  return { departures, expectedArrivals };
};

export const buildDerivedReport = (
  date: string,
  entries: RoomChartEntry[],
  other: OtherDailyEntriesInput,
  prevClosing: number,
  totalRooms: number,
  financeExpenses?: { category: string; amount: number; payment_mode?: string }[],
  otherRevenueEntries?: { category: string; amount: number; payment_mode?: string }[],
  paymentTransactions?: PaymentTransaction[],
): DerivedReport => {
  const agg = aggregateRoomChart(entries, date, paymentTransactions);
  const { departures, expectedArrivals } = calcTomorrowStatus(entries, date);

  // Aggregate finance expenses, avoiding duplicate counting if legacy other_daily_entries columns have values
  const financeCatMap = new Map<string, number>();
  let financeExpensesTotal = 0;
  let financeCashExpensesTotal = 0;
  for (const fe of financeExpenses ?? []) {
    const cat = fe.category ?? 'Other';
    if ((cat === 'Housekeeping' || cat === 'Housekeeping Supply') && toNum(other.housekeeping_supply) > 0) continue;
    if ((cat === 'Maintenance' || cat === 'Maintenance Bill') && toNum(other.maintenance_bill) > 0) continue;
    if ((cat === 'Salary Advance' || cat === 'Salary') && toNum(other.salary_advance) > 0) continue;

    const amt = toNum(fe.amount);
    financeExpensesTotal += amt;
    financeCatMap.set(cat, (financeCatMap.get(cat) ?? 0) + amt);

    const isCash = !fe.payment_mode || fe.payment_mode.toLowerCase() === 'cash';
    if (isCash) {
      financeCashExpensesTotal += amt;
    }
  }
  const financeExpenseByCategory = Array.from(financeCatMap.entries())
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);

  // Aggregate other revenue entries (from daily_revenue_entries & POS collections)
  const revenueCatMap = new Map<string, number>();
  let otherRevenueTotal = 0;
  let otherCashRevenueTotal = 0;
  let otherUpiRevenueTotal = 0;
  let otherCardRevenueTotal = 0;
  let otherBankRevenueTotal = 0;
  let posRevenueTotal = 0;
  for (const re of otherRevenueEntries ?? []) {
    const cat = re.category ?? 'Other Income';
    if (cat === 'Kitchen' && toNum(other.kitchen) > 0) continue;
    if (cat === 'Other Income' && toNum(other.other_income) > 0) continue;

    const amt = toNum(re.amount);
    otherRevenueTotal += amt;
    revenueCatMap.set(cat, (revenueCatMap.get(cat) ?? 0) + amt);
    if (cat.toLowerCase().includes('pos') || cat.toLowerCase().includes('restaurant')) {
      posRevenueTotal += amt;
    }

    const mode = String(re.payment_mode || 'cash').trim().toLowerCase();
    if (mode === 'cash') {
      otherCashRevenueTotal += amt;
    } else if (mode === 'upi') {
      otherUpiRevenueTotal += amt;
    } else if (mode === 'card') {
      otherCardRevenueTotal += amt;
    } else {
      otherBankRevenueTotal += amt;
    }
  }
  const otherRevenueByCategory = Array.from(revenueCatMap.entries())
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);

  const otherCashExpenses = toNum(other.housekeeping_supply) + toNum(other.other_expense) + toNum(other.maintenance_bill);
  const cashExpenses = otherCashExpenses + financeCashExpensesTotal;
  const totalExpenses = otherCashExpenses + financeExpensesTotal;

  const totalCashInflow = agg.payCash + otherCashRevenueTotal;
  const cashClosing =
    prevClosing + totalCashInflow + toNum(other.other_income) - cashExpenses
    - toNum(other.salary_advance)
    - toNum(other.cash_handover_md) - toNum(other.bank_cash_deposit);

  const occupiedForOcc = agg.roomsOccupied + agg.complimentary;
  const arr = agg.roomsOccupied > 0 ? agg.roomRevenue / agg.roomsOccupied : 0;
  const occ = totalRooms > 0 ? (occupiedForOcc / totalRooms) * 100 : 0;
  const revpar = totalRooms > 0 ? agg.roomRevenue / totalRooms : 0;
  const gstSplit = splitGst(agg.gstCollected);
  const netRevenue = agg.taxableRevenue > 0 ? agg.taxableRevenue : Math.max(0, agg.roomRevenue - agg.gstCollected);
  const invoiceTotal = agg.taxableRevenue > 0 ? (agg.taxableRevenue + agg.gstCollected) : agg.roomRevenue;
  // Use the canonical per-night revenue function — room_rate priority, then total÷nights.
  // Nights are derived from arrival/departure dates (authoritative), not e.nights field.
  const roomRevenueCat = entries
    .filter((e) => !e.is_complimentary && isStayOccupiedOnDate(e, date) && (e.revenue_category || 'Room Revenue') === 'Room Revenue')
    .reduce((s, e) => s + getNightlyRoomRevenue(e, date), 0);
  const fbRevenueCat = entries
    .filter((e) => !e.is_complimentary && isStayOccupiedOnDate(e, date) && e.revenue_category === 'F&B Revenue')
    .reduce((s, e) => s + getNightlyRoomRevenue(e, date), 0);
  const miscRevenueCat = entries
    .filter((e) => !e.is_complimentary && isStayOccupiedOnDate(e, date) && e.revenue_category === 'Misc Revenue')
    .reduce((s, e) => s + getNightlyRoomRevenue(e, date), 0);
  return {
    report_date: date,
    rooms_occupied: agg.roomsOccupied + agg.complimentary,
    complimentary_room: agg.complimentary,
    room_sale_amount: roomRevenueCat,
    ota: agg.ota,
    direct_walking: agg.directWalking,
    corporate_agent: agg.corporateAgent,
    phonebook: agg.phonebook,
    kitchen: toNum(other.kitchen),
    other_income: toNum(other.other_income),
    housekeeping_supply: toNum(other.housekeeping_supply),
    other_expense: toNum(other.other_expense),
    cash: agg.cash + otherCashRevenueTotal,
    bank: agg.bank + otherBankRevenueTotal,
    salary_advance: toNum(other.salary_advance),
    maintenance_bill: toNum(other.maintenance_bill),
    cash_handover_md: toNum(other.cash_handover_md),
    bank_cash_deposit: toNum(other.bank_cash_deposit),
    departure: departures,
    expected_arrival: expectedArrivals,
    expected_arr: 0,
    cash_closing: cashClosing,
    taxable_revenue: agg.taxableRevenue,
    gst_collected: agg.gstCollected,
    cgst: gstSplit.cgst,
    sgst: gstSplit.sgst,
    igst: gstSplit.igst,
    net_revenue: netRevenue,
    invoice_total: invoiceTotal,
    room_revenue: roomRevenueCat,
    fb_revenue: fbRevenueCat,
    misc_revenue: miscRevenueCat,
    pay_cash: totalCashInflow,
    pay_upi: agg.payUpi + otherUpiRevenueTotal,
    pay_card: agg.payCard + otherCardRevenueTotal,
    pay_bank: agg.payBank + otherBankRevenueTotal,
    pay_advance: agg.payAdvance,
    pay_balance: agg.payBalance,
    finance_expenses: financeExpensesTotal,
    finance_expense_by_category: financeExpenseByCategory,
    cash_expenses: cashExpenses,
    other_revenue_entries: otherRevenueTotal,
    other_cash_revenue_entries: otherCashRevenueTotal,
    pos_revenue: posRevenueTotal,
    other_revenue_by_category: otherRevenueByCategory,
    day_status: 'open' as const,
    report_version: 0,
  };
};

// ── MTD/YTD Engine ──────────────────────────────────────────────────────────
// MTD = Yesterday MTD + Today's Daily. ARR, Occupancy, RevPAR are RECALCULATED.
// YTD = Yesterday YTD + Today's Daily. Same recalculation rule.

export const buildMtdYtdFromDaily = (
  daily: DerivedReport,
  prevMtd: MtdYtdData | null,
  prevYtd: MtdYtdData | null,
  totalRooms: number,
  mtdDays: number,
  ytdDays: number,
): { mtd: MtdYtdData; ytd: MtdYtdData } => {
  const pMtd = prevMtd ?? {
    total_rooms: totalRooms, rooms_sold: 0, complimentary: 0, day_use: 0,
    room_revenue: 0, fb_revenue: 0, misc_revenue: 0, total_revenue: 0,
    cash_collection: 0, upi: 0, card: 0, bank: 0,
    ota: 0, corporate: 0, phone_booking: 0,
    expenses: 0, gst: 0, electricity_units: 0,
    arr: 0, occupancy: 0, revpar: 0,
  };
  const pYtd = prevYtd ?? {
    total_rooms: totalRooms, rooms_sold: 0, complimentary: 0, day_use: 0,
    room_revenue: 0, fb_revenue: 0, misc_revenue: 0, total_revenue: 0,
    cash_collection: 0, upi: 0, card: 0, bank: 0,
    ota: 0, corporate: 0, phone_booking: 0,
    expenses: 0, gst: 0, electricity_units: 0,
    arr: 0, occupancy: 0, revpar: 0,
  };

  // Today's daily values
  const dRoomsSold = daily.rooms_occupied - daily.complimentary_room;
  const dComplimentary = daily.complimentary_room;
  const dRoomRevenue = daily.room_sale_amount;
  const dFbRevenue = daily.kitchen;
  const dMiscRevenue = daily.other_income;
  const dCashCollection = daily.pay_cash;
  const dUpi = daily.pay_upi;
  const dCard = daily.pay_card;
  const dBank = daily.pay_bank;
  const dOta = daily.ota;
  const dCorporate = daily.corporate_agent;
  const dPhoneBooking = daily.phonebook;
  const dExpenses = toNum(daily.housekeeping_supply) + toNum(daily.other_expense) + toNum(daily.maintenance_bill) + toNum(daily.finance_expenses);
  const dGst = daily.gst_collected;

  // MTD: add daily to prev MTD, then recalculate ratios
  const mtd: MtdYtdData = {
    total_rooms: totalRooms,
    rooms_sold: pMtd.rooms_sold + dRoomsSold,
    complimentary: pMtd.complimentary + dComplimentary,
    day_use: pMtd.day_use,
    room_revenue: pMtd.room_revenue + dRoomRevenue,
    fb_revenue: pMtd.fb_revenue + dFbRevenue,
    misc_revenue: pMtd.misc_revenue + dMiscRevenue,
    total_revenue: pMtd.total_revenue + dRoomRevenue + dFbRevenue + dMiscRevenue + toNum(daily.other_revenue_entries),
    cash_collection: pMtd.cash_collection + dCashCollection,
    upi: pMtd.upi + dUpi,
    card: pMtd.card + dCard,
    bank: pMtd.bank + dBank,
    ota: pMtd.ota + dOta,
    corporate: pMtd.corporate + dCorporate,
    phone_booking: pMtd.phone_booking + dPhoneBooking,
    expenses: pMtd.expenses + dExpenses,
    gst: pMtd.gst + dGst,
    electricity_units: pMtd.electricity_units,
    arr: 0, occupancy: 0, revpar: 0, // recalculated below
  };
  mtd.arr = mtd.rooms_sold > 0 ? mtd.room_revenue / mtd.rooms_sold : 0;
  mtd.occupancy = totalRooms > 0 && mtdDays > 0 ? (mtd.rooms_sold / (totalRooms * mtdDays)) * 100 : 0;
  mtd.revpar = totalRooms > 0 && mtdDays > 0 ? mtd.room_revenue / (totalRooms * mtdDays) : 0;

  // YTD: add daily to prev YTD, then recalculate ratios
  const ytd: MtdYtdData = {
    total_rooms: totalRooms,
    rooms_sold: pYtd.rooms_sold + dRoomsSold,
    complimentary: pYtd.complimentary + dComplimentary,
    day_use: pYtd.day_use,
    room_revenue: pYtd.room_revenue + dRoomRevenue,
    fb_revenue: pYtd.fb_revenue + dFbRevenue,
    misc_revenue: pYtd.misc_revenue + dMiscRevenue,
    total_revenue: pYtd.total_revenue + dRoomRevenue + dFbRevenue + dMiscRevenue + toNum(daily.other_revenue_entries),
    cash_collection: pYtd.cash_collection + dCashCollection,
    upi: pYtd.upi + dUpi,
    card: pYtd.card + dCard,
    bank: pYtd.bank + dBank,
    ota: pYtd.ota + dOta,
    corporate: pYtd.corporate + dCorporate,
    phone_booking: pYtd.phone_booking + dPhoneBooking,
    expenses: pYtd.expenses + dExpenses,
    gst: pYtd.gst + dGst,
    electricity_units: pYtd.electricity_units,
    arr: 0, occupancy: 0, revpar: 0,
  };
  ytd.arr = ytd.rooms_sold > 0 ? ytd.room_revenue / ytd.rooms_sold : 0;
  ytd.occupancy = totalRooms > 0 && ytdDays > 0 ? (ytd.rooms_sold / (totalRooms * ytdDays)) * 100 : 0;
  ytd.revpar = totalRooms > 0 && ytdDays > 0 ? ytd.room_revenue / (totalRooms * ytdDays) : 0;

  return { mtd, ytd };
};

// ── Cash Flow Engine ─────────────────────────────────────────────────────────
// Opening Cash + Cash Collection - Cash Expenses - Salary Advance - Cash Handover - Bank Deposit = Cash Closing
// Next Business Day Opening Cash = Previous Day Cash Closing

export const buildCashFlow = (
  openingCash: number,
  daily: DerivedReport,
): CashFlowData => {
  // pay_cash already includes room cash + cash POS/other cash revenue when produced by buildDerivedReport
  const cashCollection = toNum(daily.pay_cash) + toNum(daily.other_income)
    + (daily.other_cash_revenue_entries !== undefined ? 0 : 0);
  const cashExpenses = daily.cash_expenses !== undefined
    ? toNum(daily.cash_expenses)
    : toNum(daily.housekeeping_supply) + toNum(daily.other_expense) + toNum(daily.maintenance_bill) + toNum(daily.finance_expenses);
  const salaryAdvance = toNum(daily.salary_advance);
  const cashHandover = toNum(daily.cash_handover_md);
  const bankDeposit = toNum(daily.bank_cash_deposit);
  const cashClosing =
    toNum(openingCash) + cashCollection - cashExpenses - salaryAdvance - cashHandover - bankDeposit;
  return {
    opening_cash: toNum(openingCash),
    cash_collection: cashCollection,
    cash_expenses: cashExpenses,
    salary_advance: salaryAdvance,
    cash_handover: cashHandover,
    bank_deposit: bankDeposit,
    cash_closing: cashClosing,
  };
};

// Convert a DerivedReport to the legacy DailyReport shape (for existing screens).
export const derivedToDaily = (d: DerivedReport, id: string = '', hotelId?: string): DailyReport => ({
  id,
  hotel_id: hotelId || (typeof window !== 'undefined' ? localStorage.getItem('hotel_id') || '' : ''),
  ...d,
});

// Aggregate a set of derived reports for MTD/YTD.
export const aggregateDerived = (reports: DerivedReport[], totalRooms: number, periodDays: number, outOfOrderRoomNights = 0) => {
  let roomsSold = 0;
  let complimentary = 0;
  let roomRevenue = 0;
  let fbRevenue = 0;
  let miscRevenue = 0;
  let ota = 0, direct = 0, corp = 0, phone = 0;
  let cash = 0, bank = 0;
  let taxableRevenue = 0, gstCollected = 0, netRevenue = 0;
  let payCash = 0, payUpi = 0, payCard = 0, payBank = 0, payAdvance = 0, payBalance = 0;
  let financeExpenses = 0, otherRevenueEntries = 0;
  const financeCatMap = new Map<string, number>();
  const revenueCatMap = new Map<string, number>();
  for (const r of reports) {
    roomsSold += r.rooms_occupied - r.complimentary_room;
    complimentary += r.complimentary_room;
    roomRevenue += r.room_sale_amount;
    fbRevenue += r.kitchen;
    miscRevenue += r.other_income;
    ota += r.ota; direct += r.direct_walking; corp += r.corporate_agent; phone += r.phonebook;
    cash += toNum(r.pay_cash);
    bank += toNum(r.pay_upi) + toNum(r.pay_card) + toNum(r.pay_bank);
    taxableRevenue += toNum(r.taxable_revenue);
    gstCollected += toNum(r.gst_collected);
    netRevenue += toNum(r.net_revenue);
    payCash += toNum(r.pay_cash);
    payUpi += toNum(r.pay_upi);
    payCard += toNum(r.pay_card);
    payBank += toNum(r.pay_bank);
    payAdvance += toNum(r.pay_advance);
    payBalance += toNum(r.pay_balance);
    financeExpenses += toNum(r.finance_expenses);
    otherRevenueEntries += toNum(r.other_revenue_entries);
    for (const c of r.finance_expense_by_category ?? []) {
      financeCatMap.set(c.category, (financeCatMap.get(c.category) ?? 0) + toNum(c.amount));
    }
    for (const c of r.other_revenue_by_category ?? []) {
      revenueCatMap.set(c.category, (revenueCatMap.get(c.category) ?? 0) + toNum(c.amount));
    }
  }
  const totalRevenue = roomRevenue + fbRevenue + miscRevenue + otherRevenueEntries;
  const availableRoomNights = Math.max(0, totalRooms * periodDays - Math.max(0, outOfOrderRoomNights));
  const arr = roomsSold > 0 ? roomRevenue / roomsSold : 0;
  const occ = availableRoomNights > 0 ? (roomsSold / availableRoomNights) * 100 : 0;
  const revpar = availableRoomNights > 0 ? roomRevenue / availableRoomNights : 0;
  const totalExpenses = reports.reduce((s, r) => s + calcTotalExpenses(r), 0);
  const financeExpenseByCategory = Array.from(financeCatMap.entries())
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);
  const otherRevenueByCategory = Array.from(revenueCatMap.entries())
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);
  return {
    totalRooms, roomsSold, dayUseRoom: 0, complimentary, arr, occ, revpar,
    roomRevenue, fbRevenue, miscRevenue, totalRevenue,
    ota, direct, corp, phone, cash, bank,
    taxableRevenue, gstCollected, netRevenue,
    payCash, payUpi, payCard, payBank, payAdvance, payBalance,
    totalCollections: payCash + payBank + payUpi + payCard,
    financeExpenses, financeExpenseByCategory, totalExpenses,
    otherRevenueEntries, otherRevenueByCategory,
  };
};

// Company ledger aggregate
export interface CompanyLedgerRow {
  date: string;
  guest: string;
  room: string;
  arrival: string | null;
  departure: string | null;
  nights: number;
  roomRate: number;
  total: number;
  payMode: string;
}

export interface CompanyLedgerSummary {
  name: string;
  category: SourceCategory;
  totalBookings: number;
  totalRoomNights: number;
  totalRoomRevenue: number;
  rows: CompanyLedgerRow[];
}

export const buildCompanyLedger = (
  name: string,
  category: SourceCategory,
  entries: RoomChartEntry[]
): CompanyLedgerSummary => {
  const rows: CompanyLedgerRow[] = [];
  let totalBookings = 0;
  let totalRoomNights = 0;
  let totalRoomRevenue = 0;
  for (const e of entries) {
    if (e.is_complimentary) continue;
    totalBookings += 1;
    totalRoomNights += toNum(e.nights);
    totalRoomRevenue += toNum(e.total) > 0 ? toNum(e.total) : toNum(e.room_rate);
    rows.push({
      date: e.report_date,
      guest: e.guest_name,
      room: e.room_no,
      arrival: e.arrival,
      departure: e.departure,
      nights: toNum(e.nights),
      roomRate: toNum(e.room_rate),
      total: toNum(e.total) > 0 ? toNum(e.total) : toNum(e.room_rate),
      payMode: e.pay_mode,
    });
  }
  rows.sort((a, b) => (a.date < b.date ? 1 : -1));
  return { name, category, totalBookings, totalRoomNights, totalRoomRevenue, rows };
};

// ── Financial Reconciliation Engine ─────────────────────────────────────────
// Mathematically bridges Accrual Revenue (earned occupied room nights)
// with Cash Basis Collections (money actually received on payment dates)
// and itemizes every rupee of timing differences and receivables.
export interface FinancialReconciliation {
  period: { start: string; end: string };
  // Accrual Revenue
  roomRevenue: number;
  fbRevenue: number;
  miscRevenue: number;
  otherRevenue: number;
  totalRevenue: number;
  // Cash Basis Collections
  payCash: number;
  payBank: number;
  payUpi: number;
  payCard: number;
  totalCollections: number;
  // Matched Scope breakdown of Earned Revenue:
  // Revenue = EarnedRevenueCollected + EarnedRevenueOutstanding (holds exactly)
  earnedRevenueCollected: number;
  earnedRevenueOutstanding: number;
  // Receivables & Outstanding metrics
  mtdUncollectedBookings: number;
  currentInHouseDue: number;
  // Timing differences
  timingDifference: number; // totalRevenue - totalCollections
  collectionsForOtherPeriods: number; // Stays from prior months or future advances paid in this period
  uncollectedPeriodRevenue: number; // Earned period revenue not yet paid
}

export const reconcilePeriodFinances = (
  combinedEntries: RoomChartEntry[],
  dateRange: { start: string; end: string },
  liveInHouseDue: number = 0,
  otherDailyRev: { fb: number; misc: number; other: number } = { fb: 0, misc: 0, other: 0 }
): FinancialReconciliation => {
  const { start, end } = dateRange;
  let roomRevenue = 0;
  let payCash = 0;
  let payBank = 0;
  let payUpi = 0;
  let payCard = 0;
  let mtdUncollectedBookings = 0;
  let earnedRevenueCollected = 0;
  let earnedRevenueOutstanding = 0;
  let collectionsForOtherPeriods = 0;

  interface BookingGroup {
    key: string;
    stayTotal: number;
    earnedRev: number;
    totalPaid: number;
    isPaymentInPeriod: boolean;
  }

  const groupMap = new Map<string, BookingGroup>();

  for (const e of combinedEntries) {
    const arr = (e.arrival && e.arrival.trim() !== '' ? e.arrival : e.report_date).slice(0, 10);
    const dep = (e.departure && e.departure.trim() !== '' ? e.departure : e.report_date).slice(0, 10);
    const repDate = (e.report_date || arr).slice(0, 10);

    // Count nights occupied in date range [start, end]
    let occupiedNights = 0;
    const [sy, sm, sd] = start.split('-').map(Number);
    const [ey, em, ed] = end.split('-').map(Number);
    const dtCur = new Date(Date.UTC(sy, sm - 1, sd));
    const dtEnd = new Date(Date.UTC(ey, em - 1, ed));

    while (dtCur <= dtEnd) {
      const curIso = dtCur.toISOString().slice(0, 10);
      if (isStayOccupiedOnDate(e, curIso)) occupiedNights++;
      dtCur.setUTCDate(dtCur.getUTCDate() + 1);
    }

    const nightsCount = Math.max(1, toNum(e.nights) || 1);
    const nightlyRate = nightsCount > 1
      ? (toNum(e.room_rate) > 0 ? toNum(e.room_rate) : (toNum(e.total) / nightsCount))
      : (toNum(e.room_rate) > 0 ? toNum(e.room_rate) : toNum(e.total));

    const earnedRev = e.is_complimentary ? 0 : (nightlyRate * occupiedNights);
    roomRevenue += earnedRev;

    // Payments posted in this period
    const isPaymentInPeriod = repDate >= start && repDate <= end;
    let cashAmt = toNum(e.pay_cash);
    let upiAmt = toNum(e.pay_upi);
    let cardAmt = toNum(e.pay_card);
    let bankAmt = toNum(e.pay_bank);
    const advAmt = toNum(e.pay_advance);
    if (advAmt > 0 && cashAmt === 0 && bankAmt === 0 && upiAmt === 0 && cardAmt === 0) {
      const mode = (e.pay_mode as string) || '';
      if (mode === 'Cash') cashAmt = advAmt;
      else if (mode === 'UPI') upiAmt = advAmt;
      else if (mode === 'Card') cardAmt = advAmt;
      else bankAmt = advAmt;
    }

    if (isPaymentInPeriod) {
      payCash += cashAmt;
      payBank += bankAmt;
      payUpi += upiAmt;
      payCard += cardAmt;
      mtdUncollectedBookings += toNum(e.pay_balance);
    }

    const totalPaidOnEntry = cashAmt + upiAmt + cardAmt + bankAmt;
    const stayTotal = toNum(e.total) || (nightlyRate * nightsCount);

    // Group by reservation_id if present, or by (guest_name + arrival + departure) for multi-room bookings
    const trimmedGuest = (e.guest_name || '').trim().toLowerCase();
    const groupKey = e.reservation_id
      ? `resv_${e.reservation_id}`
      : trimmedGuest && trimmedGuest !== 'no name'
        ? `guest_${trimmedGuest}_${arr}_${dep}`
        : `entry_${e.id}`;

    if (!groupMap.has(groupKey)) {
      groupMap.set(groupKey, {
        key: groupKey,
        stayTotal: 0,
        earnedRev: 0,
        totalPaid: 0,
        isPaymentInPeriod: false,
      });
    }

    const grp = groupMap.get(groupKey)!;
    grp.stayTotal += stayTotal;
    grp.earnedRev += earnedRev;
    grp.totalPaid += totalPaidOnEntry;
    if (isPaymentInPeriod) grp.isPaymentInPeriod = true;
  }

  // Allocate payments and recognize collected vs outstanding at the reservation/folio group level
  for (const grp of groupMap.values()) {
    if (grp.earnedRev > 0) {
      const fractionEarned = grp.stayTotal > 0 ? Math.min(1, grp.earnedRev / grp.stayTotal) : 1;
      const earnedPaid = Math.min(grp.earnedRev, grp.totalPaid * fractionEarned);
      const earnedDue = Math.max(0, grp.earnedRev - earnedPaid);
      earnedRevenueCollected += earnedPaid;
      earnedRevenueOutstanding += earnedDue;

      if (grp.isPaymentInPeriod && grp.totalPaid > earnedPaid) {
        collectionsForOtherPeriods += (grp.totalPaid - earnedPaid);
      }
    } else if (grp.isPaymentInPeriod && grp.totalPaid > 0) {
      collectionsForOtherPeriods += grp.totalPaid;
    }
  }

  const totalRevenue = roomRevenue + otherDailyRev.fb + otherDailyRev.misc + otherDailyRev.other;
  const totalCollections = payCash + payBank + payUpi + payCard;
  const timingDifference = totalRevenue - totalCollections;

  return {
    period: dateRange,
    roomRevenue,
    fbRevenue: otherDailyRev.fb,
    miscRevenue: otherDailyRev.misc,
    otherRevenue: otherDailyRev.other,
    totalRevenue,
    payCash,
    payBank,
    payUpi,
    payCard,
    totalCollections,
    earnedRevenueCollected,
    earnedRevenueOutstanding,
    mtdUncollectedBookings,
    currentInHouseDue: liveInHouseDue,
    timingDifference,
    collectionsForOtherPeriods,
    uncollectedPeriodRevenue: earnedRevenueOutstanding,
  };
};

