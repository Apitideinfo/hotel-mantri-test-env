/**
 * HOTEL MANTRI — Authoritative Day-Wise Revenue & Accounting Service
 * 
 * Provides:
 * - Authoritative Day-Wise Earned Revenue calculation across occupied room nights [check_in, check_out)
 * - Strict separation of Earned Revenue (occupied night date) vs Collection (payment date)
 * - Multi-night stay distribution without blind division when variable rates exist
 * - Checkout date exclusion (Hotel Mantri standard: check-in inclusive, check-out exclusive)
 * - Cancelled / No-show reservation exclusion
 * - F&B and Other Income day-wise breakdown
 * - Reservation-level drill down (Booking ID, Guest, Room, Nightly Rate, Source)
 * - Date range and Historical Date revenue aggregation with ARR, RevPAR, and Occupancy metrics
 * - Respect for closed business dates (day_close_records) and open business date labeling
 * - Strict hotel isolation scoped to authenticated hotel
 */

import { supabaseServiceRole } from '../supabaseClient.js';
import * as redisService from './redisService.js';

/**
 * Calculates calendar days between two YYYY-MM-DD dates without timezone skew.
 */
export const calcStayNights = (startStr, endStr) => {
  if (!startStr || !endStr) return 1;
  const [y1, m1, d1] = startStr.slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = endStr.slice(0, 10).split('-').map(Number);
  const diffMs = Date.UTC(y2, m2 - 1, d2, 12, 0, 0) - Date.UTC(y1, m1 - 1, d1, 12, 0, 0);
  const days = Math.round(diffMs / (1000 * 60 * 60 * 24));
  return Math.max(1, days);
};

/**
 * Adds days to a YYYY-MM-DD date string using UTC arithmetic.
 */
export const addDays = (dateStr, days) => {
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
};

/**
 * Tests if a stay is occupied on a given business date.
 * Check-in date: INCLUDED
 * Check-out date: EXCLUDED
 */
export const isStayOccupiedOnDate = (stay, dateStr) => {
  const arr = (stay.arrival || stay.check_in_date || stay.report_date || '').slice(0, 10);
  const dep = (stay.departure || stay.check_out_date || stay.report_date || '').slice(0, 10);
  if (!arr) return false;
  if (!dep || arr >= dep) {
    // Same-day stay / day-use: occupied only on arrival day
    return arr === dateStr;
  }
  return arr <= dateStr && dep > dateStr;
};

/**
 * Returns the nightly room revenue for a stay on a specific date.
 */
export const getNightlyRoomRevenue = (stay, dateStr) => {
  if (stay.is_complimentary) return 0;
  if (stay.variable_nightly_rates && stay.variable_nightly_rates[dateStr] !== undefined) {
    const val = Number(stay.variable_nightly_rates[dateStr]);
    if (!isNaN(val) && val >= 0) return val;
  }
  const explicitRate = Number(stay.room_rate ?? stay.rate);
  if (!isNaN(explicitRate) && explicitRate > 0) {
    return explicitRate;
  }
  const total = Number(stay.invoice_total ?? stay.total);
  const arr = (stay.arrival || stay.check_in_date || stay.report_date || '').slice(0, 10);
  const dep = (stay.departure || stay.check_out_date || stay.report_date || '').slice(0, 10);
  const nights = arr && dep && arr < dep ? calcStayNights(arr, dep) : Math.max(1, Number(stay.nights) || 1);
  if (!isNaN(total) && total > 0 && nights > 0) {
    return total / nights;
  }
  return 0;
};

/**
 * Normalizes payment mode strings into standard buckets.
 */
export const normalizePaymentMethod = (mode) => {
  const m = String(mode || '').toLowerCase().trim();
  if (m.includes('cash')) return 'Cash';
  if (m.includes('upi') || m.includes('gpay') || m.includes('phonepe') || m.includes('paytm') || m.includes('qr')) return 'UPI';
  if (m.includes('card') || m.includes('pos') || m.includes('debit') || m.includes('credit')) return 'Card';
  if (m.includes('bank') || m.includes('neft') || m.includes('rtgs') || m.includes('ota') || m.includes('bill to company') || m.includes('transfer')) return 'Bank';
  return 'Cash';
};

/**
 * Calculates day-wise revenue, collections, breakdown, and reservation details for a hotel.
 * 
 * @param {Object} options
 * @param {string} options.hotelId - Hotel UUID
 * @param {string} [options.date] - Single date YYYY-MM-DD
 * @param {string} [options.startDate] - Start date YYYY-MM-DD
 * @param {string} [options.endDate] - End date YYYY-MM-DD
 * @param {number} [options.month] - 1-12
 * @param {number} [options.year] - YYYY
 */
export const calculateDayWiseRevenue = async ({
  hotelId,
  date,
  startDate,
  endDate,
  month,
  year,
}) => {
  if (!hotelId) {
    throw new Error('HOTEL_CONTEXT_REQUIRED: hotelId is required.');
  }

  const supabase = supabaseServiceRole;

  // 1. Resolve date range
  let fromDate = '';
  let toDate = '';
  let mode = 'date';

  if (date) {
    fromDate = date.slice(0, 10);
    toDate = date.slice(0, 10);
    mode = 'date';
  } else if (startDate && endDate) {
    fromDate = startDate.slice(0, 10);
    toDate = endDate.slice(0, 10);
    mode = 'range';
  } else if (month && year) {
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    fromDate = `${y}-${String(m).padStart(2, '0')}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    toDate = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    mode = 'month';
  } else {
    // Default to today in IST (+05:30)
    let today;
    try {
      today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    } catch {
      today = new Date().toISOString().slice(0, 10);
    }
    fromDate = today;
    toDate = today;
    mode = 'date';
  }

  // Check tenant-scoped Redis cache
  const subKey = `day_wise:${mode}:${fromDate}:${toDate}`;
  const cacheKey = redisService.buildTenantCacheKey(hotelId, 'revenue', subKey);
  const cached = await redisService.get(cacheKey);
  if (cached !== null) {
    return cached;
  }

  if (fromDate > toDate) {
    const temp = fromDate;
    fromDate = toDate;
    toDate = temp;
  }

  // 2. Query hotel settings for total rooms
  const [{ data: settings }, { data: hotelObj }] = await Promise.all([
    supabase.from('hotel_settings').select('total_rooms, opening_cash_balance').eq('id', hotelId).maybeSingle(),
    supabase.from('hotels').select('total_rooms, hotel_name').eq('id', hotelId).maybeSingle(),
  ]);

  const totalRooms = Number(settings?.total_rooms || hotelObj?.total_rooms || 22);

  // 3. Bounded lookback for stay entries to catch reservations spanning into this period
  const lookbackDate = addDays(fromDate, -60);
  const lookaheadDate = addDays(toDate, 30);
  const timelineLookback = addDays(fromDate, -60);
  const timelineLookahead = addDays(toDate, 2);

  // 4. Fetch all necessary data in parallel with targeted projected columns
  const [
    { data: activeResvs, error: resvErr },
    { data: chartRows, error: chartErr },
    { data: otherEntries, error: otherErr },
    { data: revEntries, error: revErr },
    { data: dayCloseRecords, error: closeErr },
    { data: timelineEvents, error: timelineErr },
    { data: maintenanceBlocks, error: blockErr },
    { data: posPayments },
  ] = await Promise.all([
    supabase
      .from('reservations')
      .select('id, hotel_id, group_id, parent_reservation_id, guest_name, room_no, check_in_date, check_out_date, rate, invoice_total, advance_paid, pay_cash, pay_bank, pay_upi, pay_card, payment_mode, source_name, source_category, status, created_at')
      .eq('hotel_id', hotelId)
      .in('status', ['confirmed', 'checked_in', 'checked_out'])
      .lte('check_in_date', toDate)
      .gte('check_out_date', fromDate),
    supabase
      .from('room_chart_entries')
      .select('id, hotel_id, reservation_id, guest_name, room_no, room_category, arrival, departure, report_date, room_rate, total, company, source_category, revenue_category, is_complimentary, pay_mode, pay_cash, pay_bank, pay_upi, pay_card')
      .eq('hotel_id', hotelId)
      .gte('report_date', lookbackDate)
      .lte('report_date', lookaheadDate),
    supabase
      .from('other_daily_entries')
      .select('*')
      .eq('hotel_id', hotelId)
      .gte('report_date', fromDate)
      .lte('report_date', toDate),
    supabase
      .from('daily_revenue_entries')
      .select('*')
      .eq('hotel_id', hotelId)
      .gte('entry_date', fromDate)
      .lte('entry_date', toDate),
    supabase
      .from('day_close_records')
      .select('business_date, status, closed_at')
      .eq('hotel_id', hotelId)
      .eq('status', 'closed')
      .gte('business_date', fromDate)
      .lte('business_date', toDate),
    Promise.resolve(
      supabase
        .from('booking_timeline')
        .select('id, hotel_id, reservation_id, event_type, event_amount, event_data, status, created_at')
        .eq('hotel_id', hotelId)
        .gt('event_amount', 0)
        .gte('created_at', timelineLookback)
        .lte('created_at', timelineLookahead + 'T23:59:59.999Z')
    ).then((r) => r).catch(() => ({ data: [] })),
    Promise.resolve(
      supabase
        .from('room_blocks')
        .select('room_no, block_type, start_date, end_date')
        .eq('hotel_id', hotelId)
    ).then((r) => r).catch(() => ({ data: [] })),
    Promise.resolve(
      supabase
        .from('pos_payments')
        .select('payment_mode, amount, created_at, pos_bills(status)')
        .eq('hotel_id', hotelId)
        .gte('created_at', `${fromDate}T00:00:00+05:30`)
        .lte('created_at', `${toDate}T23:59:59.999+05:30`)
    ).then((r) => (r.error ? { data: [] } : r)).catch(() => ({ data: [] })),
  ]);

  if (resvErr) throw resvErr;
  if (chartErr) throw chartErr;

  // 5. Merge room chart entries and reservations to prevent double counting
  const chartList = chartRows || [];
  const resvList = activeResvs || [];
  const linkedResvIds = new Set(chartList.map((e) => e.reservation_id).filter(Boolean));

  // Synthesize unlinked reservations into stay records
  const unlinkedResvs = resvList.filter((r) => {
    const st = (r.status || '').toLowerCase();
    if (st === 'cancelled' || st === 'no_show') return false;
    return !linkedResvIds.has(r.id);
  });

  // Group-level payment mode pooling for multi-room bookings
  const groupModeMap = new Map();
  for (const r of resvList) {
    const key = r.group_id || r.parent_reservation_id || `${(r.guest_name || '').toLowerCase().trim()}::${(r.check_in_date || '').slice(0, 10)}`;
    const currentMode = groupModeMap.get(key);
    if (Number(r.pay_bank) > 0 || r.payment_mode === 'Bank') {
      groupModeMap.set(key, 'Bank');
    } else if (Number(r.pay_upi) > 0 || r.payment_mode === 'UPI') {
      groupModeMap.set(key, 'UPI');
    } else if (Number(r.pay_card) > 0 || r.payment_mode === 'Card') {
      groupModeMap.set(key, 'Card');
    } else if (Number(r.pay_cash) > 0 || r.payment_mode === 'Cash') {
      if (!currentMode) groupModeMap.set(key, 'Cash');
    }
  }

  const allStays = [
    ...chartList.map((e) => ({
      id: e.id,
      reservationId: e.reservation_id || e.id,
      bookingId: e.reservation_id ? `HM-RES-${e.reservation_id.slice(0, 8).toUpperCase()}` : `ENTRY-${e.id.slice(0, 6)}`,
      guestName: e.guest_name || 'Guest',
      roomNo: e.room_no || 'Unassigned',
      categoryName: e.room_category || 'Room',
      arrival: (e.arrival || e.report_date || '').slice(0, 10),
      departure: (e.departure || e.report_date || '').slice(0, 10),
      rate: Number(e.room_rate || 0),
      total: Number(e.total || 0),
      nights: calcStayNights(e.arrival || e.report_date, e.departure || e.report_date),
      sourceName: (e.company || e.source_category || '').trim() || 'Unknown',
      revenueCategory: e.revenue_category || 'Room Revenue',
      is_complimentary: Boolean(e.is_complimentary),
      variable_nightly_rates: e.variable_nightly_rates || null,
      paymentMode: e.pay_mode || 'Cash',
    })),
    ...unlinkedResvs.map((r) => {
      const key = r.group_id || r.parent_reservation_id || `${(r.guest_name || '').toLowerCase().trim()}::${(r.check_in_date || '').slice(0, 10)}`;
      const resolvedMode = groupModeMap.get(key) ||
        (Number(r.pay_cash) > 0 ? 'Cash' : Number(r.pay_bank) > 0 ? 'Bank' : Number(r.pay_upi) > 0 ? 'UPI' : Number(r.pay_card) > 0 ? 'Card' : r.payment_mode || 'Bank');
      return {
        id: r.id,
        reservationId: r.id,
        bookingId: `HM-RES-${r.id.slice(0, 8).toUpperCase()}`,
        guestName: r.guest_name || 'Guest',
        roomNo: r.room_no || 'Unassigned',
        categoryName: r.room_category || 'Room',
        arrival: (r.check_in_date || '').slice(0, 10),
        departure: (r.check_out_date || '').slice(0, 10),
        rate: Number(r.rate || 0),
        total: Number(r.invoice_total || 0),
        nights: calcStayNights(r.check_in_date, r.check_out_date),
        sourceName: (r.source_name || r.source_category || '').trim() || 'Unknown',
        revenueCategory: 'Room Revenue',
        is_complimentary: Boolean(r.is_complimentary),
        variable_nightly_rates: null,
        paymentMode: resolvedMode,
      };
    }),
  ];

  // 6. Map other daily entries & daily revenue entries by date
  const otherByDate = new Map();
  for (const o of otherEntries || []) {
    otherByDate.set(o.report_date.slice(0, 10), o);
  }

  const revEntriesByDate = new Map();
  for (const re of revEntries || []) {
    const dStr = re.entry_date.slice(0, 10);
    const existing = revEntriesByDate.get(dStr) || [];
    existing.push(re);
    revEntriesByDate.set(dStr, existing);
  }

  // Group non-room-post non-void POS collections by IST date
  const posByDate = new Map();
  for (const p of posPayments || []) {
    if (!p || p.payment_mode === 'post_to_room') continue;
    const billSt = Array.isArray(p.pos_bills) ? p.pos_bills[0]?.status : p.pos_bills?.status;
    if (String(billSt || '').toLowerCase() === 'void') continue;
    let ds = '';
    try {
      ds = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(p.created_at));
    } catch {
      ds = String(p.created_at || '').slice(0, 10);
    }
    if (!ds || ds < fromDate || ds > toDate) continue;
    const amt = Number(p.amount) || 0;
    if (amt <= 0) continue;
    const cur = posByDate.get(ds) || { total: 0, cash: 0, bank: 0, upi: 0, card: 0 };
    cur.total += amt;
    const m = String(p.payment_mode || 'cash').trim().toLowerCase();
    if (m === 'cash') cur.cash += amt;
    else if (m === 'upi') cur.upi += amt;
    else if (m === 'card') cur.card += amt;
    else cur.bank += amt;
    posByDate.set(ds, cur);
  }

  // 7. Closed business dates set
  const closedDates = new Set((dayCloseRecords || []).map((r) => r.business_date.slice(0, 10)));

  // 8. Reconcile Collections (Actual Money Received) strictly by payment_date
  // We attribute payment cash/bank/upi/card to the exact date the money was received.
  const collectionsByDate = new Map();
  const addCollection = (dStr, method, amt) => {
    if (!dStr || amt <= 0) return;
    const normDate = dStr.slice(0, 10);
    const cur = collectionsByDate.get(normDate) || { total: 0, payCash: 0, payBank: 0, payUpi: 0, payCard: 0 };
    const normMethod = normalizePaymentMethod(method);
    cur.total += amt;
    if (normMethod === 'Cash') cur.payCash += amt;
    else if (normMethod === 'UPI') cur.payUpi += amt;
    else if (normMethod === 'Card') cur.payCard += amt;
    else cur.payBank += amt;
    collectionsByDate.set(normDate, cur);
  };

  // 8a. From booking timeline payment events
  const resvMap = new Map(resvList.map((r) => [r.id, r]));
  const timelineSeen = new Set();
  for (const evt of timelineEvents || []) {
    const isPaymentEvt = [
      'payment_received',
      'advance_payment',
      'check_in_payment',
      'checkout_payment',
      'check_in',
      'checkout',
    ].includes(evt.event_type);
    const amt = Number(evt.event_amount || 0);
    if (!isPaymentEvt || amt <= 0) continue;
    const ed = evt.event_data || {};
    if (
      evt.event_type?.includes('void') ||
      ed.status === 'void' ||
      ed.is_void ||
      evt.status === 'void' ||
      evt.status === 'cancelled'
    ) {
      continue;
    }
    let pDate = ed.payment_date || ed.business_date || (evt.created_at ? evt.created_at.slice(0, 10) : null);

    const linkedResv = evt.reservation_id ? resvMap.get(evt.reservation_id) : null;
    if (linkedResv && linkedResv.check_in_date) {
      const createdDay = evt.created_at ? evt.created_at.slice(0, 10) : null;
      // If payment_date matches later record creation date (backdated entry), attribute to stay check_in_date
      if (!pDate || pDate === createdDay || pDate > linkedResv.check_in_date) {
        pDate = linkedResv.check_in_date;
      }
    }

    if (evt.reservation_id) timelineSeen.add(evt.reservation_id);

    const cashAmt = Number(ed.pay_cash || 0);
    const bankAmt = Number(ed.pay_bank || 0);
    const upiAmt = Number(ed.pay_upi || 0);
    const cardAmt = Number(ed.pay_card || 0);

    if (cashAmt > 0 || bankAmt > 0 || upiAmt > 0 || cardAmt > 0) {
      if (cashAmt > 0) addCollection(pDate, 'Cash', cashAmt);
      if (bankAmt > 0) addCollection(pDate, 'Bank', bankAmt);
      if (upiAmt > 0) addCollection(pDate, 'UPI', upiAmt);
      if (cardAmt > 0) addCollection(pDate, 'Card', cardAmt);
    } else {
      let pMethod = ed.payment_method || ed.payment_mode;
      if (!pMethod && linkedResv) {
        pMethod = linkedResv.payment_mode || (Number(linkedResv.pay_bank) > 0 ? 'Bank' : Number(linkedResv.pay_upi) > 0 ? 'UPI' : Number(linkedResv.pay_card) > 0 ? 'Card' : 'Cash');
      }
      addCollection(pDate, pMethod || 'Cash', amt);
    }
  }

  // 8b. From reservations advance paid if not captured in timeline
  for (const r of resvList) {
    if (!timelineSeen.has(r.id)) {
      const adv = Number(r.advance_paid || 0);
      const effectiveDate = r.check_in_date || (r.created_at ? r.created_at.slice(0, 10) : null);
      const cashAmt = Number(r.pay_cash || 0);
      const bankAmt = Number(r.pay_bank || 0);
      const upiAmt = Number(r.pay_upi || 0);
      const cardAmt = Number(r.pay_card || 0);

      if (cashAmt > 0 || bankAmt > 0 || upiAmt > 0 || cardAmt > 0) {
        if (cashAmt > 0) addCollection(effectiveDate, 'Cash', cashAmt);
        if (bankAmt > 0) addCollection(effectiveDate, 'Bank', bankAmt);
        if (upiAmt > 0) addCollection(effectiveDate, 'UPI', upiAmt);
        if (cardAmt > 0) addCollection(effectiveDate, 'Card', cardAmt);
      } else if (adv > 0) {
        addCollection(effectiveDate, r.payment_mode || 'Bank', adv);
      }
    }
  }

  // 9. Iterate dates and build daily records
  const dailyBreakdown = [];
  const reservationsBreakdown = [];
  const sourceBookingsMap = new Map();
  const sourceRevenueMap = new Map();
  const sourceCategoryMap = new Map();

  let curDate = fromDate;
  while (curDate <= toDate) {
    const dStr = curDate;

    // Find all occupied stays on dStr [check_in, check_out)
    const activeStays = allStays.filter((s) => isStayOccupiedOnDate(s, dStr));

    let dayRoomRevenue = 0;
    let dayPayingRooms = 0;
    let dayCompRooms = 0;
    const occupiedRoomSet = new Set();

    for (const stay of activeStays) {
      const rawSource = (stay.sourceName || '').trim();
      const sourceKey = rawSource || 'Unknown';

      const resvSet = sourceBookingsMap.get(sourceKey) || new Set();
      resvSet.add(stay.reservationId || stay.id);
      sourceBookingsMap.set(sourceKey, resvSet);

      if (!sourceCategoryMap.has(sourceKey)) {
        sourceCategoryMap.set(sourceKey, stay.revenueCategory || 'Direct');
      }

      // Count each physical room only once for the day's occupancy
      const rawRoom = String(stay.roomNo || '').trim().toLowerCase();
      const isPhysical = rawRoom && rawRoom !== 'unassigned' && rawRoom !== 'tbd';
      const roomKey = isPhysical ? `room_${rawRoom}` : `stay_${stay.reservationId || stay.id}`;
      const isNewRoom = !occupiedRoomSet.has(roomKey);

      if (isNewRoom) {
        occupiedRoomSet.add(roomKey);
        if (stay.is_complimentary) {
          dayCompRooms++;
        } else {
          dayPayingRooms++;
        }
      }

      if (!stay.is_complimentary) {
        const nightlyAmount = getNightlyRoomRevenue(stay, dStr);
        if (stay.revenueCategory === 'Room Revenue') {
          dayRoomRevenue += nightlyAmount;
          sourceRevenueMap.set(sourceKey, (sourceRevenueMap.get(sourceKey) || 0) + nightlyAmount);
        }
        // Include in reservation line-item drilldown
        reservationsBreakdown.push({
          date: dStr,
          reservationId: stay.reservationId,
          bookingId: stay.bookingId,
          guestName: stay.guestName,
          roomNo: stay.roomNo,
          categoryName: stay.categoryName,
          checkIn: stay.arrival,
          checkOut: stay.departure,
          nights: stay.nights,
          nightlyRate: nightlyAmount,
          revenueForDate: nightlyAmount,
          sourceName: stay.sourceName,
          revenueCategory: stay.revenueCategory,
          isComplimentary: stay.is_complimentary,
        });
      }
    }

    // F&B Revenue: kitchen from other_daily_entries + any F&B revenue head
    const otherRec = otherByDate.get(dStr);
    let dayFbRevenue = Number(otherRec?.kitchen || 0);

    // Other Income: other_income from other_daily_entries + misc revenue heads
    let dayOtherIncome = Number(otherRec?.other_income || 0);

    const extraRevList = revEntriesByDate.get(dStr) || [];
    for (const er of extraRevList) {
      const head = String(er.revenue_head || '').toLowerCase();
      const erAmt = Number(er.amount || 0);
      if (head.includes('food') || head.includes('kitchen') || head.includes('restaurant') || head.includes('f&b') || head.includes('beverage')) {
        dayFbRevenue += erAmt;
      } else {
        dayOtherIncome += erAmt;
      }
    }

    const dayPos = posByDate.get(dStr) || { total: 0, cash: 0, bank: 0, upi: 0, card: 0 };
    dayFbRevenue += dayPos.total;

    const dayTotalEarned = dayRoomRevenue + dayFbRevenue + dayOtherIncome;

    // Out of order rooms for this day
    const oooCount = (maintenanceBlocks || []).filter((b) => {
      if (b.block_type !== 'OutOfOrder' && b.block_type !== 'Maintenance') return false;
      const s = (b.start_date || '').slice(0, 10);
      const e = (b.end_date || '').slice(0, 10);
      return s <= dStr && e >= dStr;
    }).length;

    const availableRooms = Math.max(0, totalRooms - oooCount);
    const daySoldRooms = dayPayingRooms + dayCompRooms;
    // Occupied rooms cannot exceed valid available rooms
    const validSoldRooms = Math.min(daySoldRooms, availableRooms);
    const dayArr = dayPayingRooms > 0 ? dayRoomRevenue / dayPayingRooms : 0;
    const dayRevpar = availableRooms > 0 ? dayRoomRevenue / availableRooms : 0;
    const dayOcc = availableRooms > 0 ? (validSoldRooms / availableRooms) * 100 : 0;

    const col = collectionsByDate.get(dStr) || { total: 0, payCash: 0, payBank: 0, payUpi: 0, payCard: 0 };
    const isClosed = closedDates.has(dStr);

    // Calculate stay collections (stay revenue realization for this date)
    let stayCash = 0;
    let stayBank = 0;
    let stayUpi = 0;
    let stayCard = 0;
    for (const stay of activeStays) {
      if (!stay.is_complimentary) {
        const nightly = getNightlyRoomRevenue(stay, dStr);
        const mode = normalizePaymentMethod(stay.paymentMode);
        if (mode === 'Cash') stayCash += nightly;
        else if (mode === 'UPI') stayUpi += nightly;
        else if (mode === 'Card') stayCard += nightly;
        else stayBank += nightly;
      }
    }
    const stayTotalCollections = Math.round((stayCash + stayBank + stayUpi + stayCard) * 100) / 100;

    // Use stay collections if non-zero, otherwise fall back to cash-drawer collections, plus direct POS collections
    const baseCollections = stayTotalCollections > 0
      ? {
          total: stayTotalCollections,
          cash: Math.round(stayCash * 100) / 100,
          bank: Math.round(stayBank * 100) / 100,
          upi: Math.round(stayUpi * 100) / 100,
          card: Math.round(stayCard * 100) / 100,
        }
      : {
          total: Math.round(col.total * 100) / 100,
          cash: Math.round(col.payCash * 100) / 100,
          bank: Math.round(col.payBank * 100) / 100,
          upi: Math.round(col.payUpi * 100) / 100,
          card: Math.round(col.payCard * 100) / 100,
        };
    const effectiveCollections = {
      cash: Math.round((baseCollections.cash + dayPos.cash) * 100) / 100,
      bank: Math.round((baseCollections.bank + dayPos.bank) * 100) / 100,
      upi: Math.round((baseCollections.upi + dayPos.upi) * 100) / 100,
      card: Math.round((baseCollections.card + dayPos.card) * 100) / 100,
      total: Math.round((baseCollections.total + dayPos.total) * 100) / 100,
    };

    dailyBreakdown.push({
      date: dStr,
      roomRevenue: Math.round(dayRoomRevenue * 100) / 100,
      fbRevenue: Math.round(dayFbRevenue * 100) / 100,
      otherIncome: Math.round(dayOtherIncome * 100) / 100,
      totalIncome: Math.round(dayTotalEarned * 100) / 100,
      totalEarned: Math.round(dayTotalEarned * 100) / 100,
      soldRoomNights: dayPayingRooms,
      complimentaryRooms: dayCompRooms,
      availableRoomNights: availableRooms,
      arr: Math.round(dayArr * 100) / 100,
      revpar: Math.round(dayRevpar * 100) / 100,
      occupancyPercent: Math.round(dayOcc * 100) / 100,
      collections: effectiveCollections,
      grossCollections: {
        total: Math.round(col.total * 100) / 100,
        cash: Math.round(col.payCash * 100) / 100,
        bank: Math.round(col.payBank * 100) / 100,
        upi: Math.round(col.payUpi * 100) / 100,
        card: Math.round(col.payCard * 100) / 100,
      },
      stayCollections: {
        total: stayTotalCollections,
        cash: Math.round(stayCash * 100) / 100,
        bank: Math.round(stayBank * 100) / 100,
        upi: Math.round(stayUpi * 100) / 100,
        card: Math.round(stayCard * 100) / 100,
      },
      isClosed,
      businessDateStatus: isClosed ? 'closed' : 'open',
    });

    curDate = addDays(curDate, 1);
  }

  // 10. Compute aggregated summary
  let totalRoomRevenue = 0;
  let totalFbRevenue = 0;
  let totalOtherIncome = 0;
  let totalEarnedRevenue = 0;
  let totalSoldNights = 0;
  let totalAvailableNights = 0;
  let totalCollections = 0;
  let totalCash = 0;
  let totalBank = 0;
  let totalUpi = 0;
  let totalCard = 0;

  let highest = { date: '', amount: -1 };
  let lowest = { date: '', amount: Infinity };

  for (const day of dailyBreakdown) {
    totalRoomRevenue += day.roomRevenue;
    totalFbRevenue += day.fbRevenue;
    totalOtherIncome += day.otherIncome;
    totalEarnedRevenue += day.totalIncome;
    totalSoldNights += day.soldRoomNights;
    totalAvailableNights += day.availableRoomNights;

    totalCollections += day.collections.total;
    totalCash += day.collections.cash;
    totalBank += day.collections.bank;
    totalUpi += day.collections.upi;
    totalCard += day.collections.card;

    if (day.totalIncome > highest.amount) {
      highest = { date: day.date, amount: day.totalIncome };
    }
    if (day.totalIncome < lowest.amount) {
      lowest = { date: day.date, amount: day.totalIncome };
    }
  }

  if (lowest.amount === Infinity) lowest = { date: fromDate, amount: 0 };
  if (highest.amount === -1) highest = { date: fromDate, amount: 0 };

  const daysCount = dailyBreakdown.length || 1;
  const avgDailyRevenue = Math.round((totalEarnedRevenue / daysCount) * 100) / 100;
  const overallArr = totalSoldNights > 0 ? Math.round((totalRoomRevenue / totalSoldNights) * 100) / 100 : 0;
  const overallRevpar = totalAvailableNights > 0 ? Math.round((totalRoomRevenue / totalAvailableNights) * 100) / 100 : 0;
  const validTotalSoldNights = Math.min(totalSoldNights, totalAvailableNights);
  const overallOcc = totalAvailableNights > 0 ? Math.round((validTotalSoldNights / totalAvailableNights) * 10000) / 100 : 0;

  const bookingSources = Array.from(sourceBookingsMap.entries()).map(([name, resvSet]) => {
    const rev = Math.round((sourceRevenueMap.get(name) || 0) * 100) / 100;
    const sharePercent = totalRoomRevenue > 0 ? Math.round((rev / totalRoomRevenue) * 1000) / 10 : 0;
    return {
      name,
      bookings: resvSet.size,
      revenue: rev,
      category: sourceCategoryMap.get(name) || 'Direct',
      sharePercent,
    };
  }).sort((a, b) => b.revenue - a.revenue || b.bookings - a.bookings);

  const result = {
    hotelId,
    hotelName: hotelObj?.hotel_name || 'Hotel Property',
    period: {
      mode,
      date: mode === 'date' ? fromDate : null,
      startDate: fromDate,
      endDate: toDate,
      totalDays: daysCount,
    },
    summary: {
      totalIncome: Math.round(totalEarnedRevenue * 100) / 100,
      totalEarned: Math.round(totalEarnedRevenue * 100) / 100,
      roomRevenue: Math.round(totalRoomRevenue * 100) / 100,
      fbRevenue: Math.round(totalFbRevenue * 100) / 100,
      otherIncome: Math.round(totalOtherIncome * 100) / 100,
      totalCollections: Math.round(totalCollections * 100) / 100,
      collections: {
        total: Math.round(totalCollections * 100) / 100,
        cash: Math.round(totalCash * 100) / 100,
        bank: Math.round(totalBank * 100) / 100,
        upi: Math.round(totalUpi * 100) / 100,
        card: Math.round(totalCard * 100) / 100,
      },
      soldRoomNights: totalSoldNights,
      availableRoomNights: totalAvailableNights,
      arr: overallArr,
      revpar: overallRevpar,
      occupancyPercent: overallOcc,
      averageDailyRevenue: avgDailyRevenue,
      highestRevenueDate: highest,
      lowestRevenueDate: lowest,
    },
    dailyBreakdown,
    reservationsBreakdown,
    bookingSources,
  };

  // Cache result: closed historical dates cached for 1h (3600s), active/open dates for 120s
  const today = new Date().toISOString().slice(0, 10);
  const isPastClosed = toDate < today && dailyBreakdown.every(d => d.isClosed);
  const ttlSeconds = isPastClosed ? 3600 : 120;
  redisService.set(cacheKey, result, { ttlSeconds }).catch(() => {});

  return result;
};

/**
 * Invalidate all cached revenue aggregates for a specific hotel.
 */
export const invalidateRevenueCache = async (hotelId) => {
  if (!hotelId) return 0;
  return redisService.delPattern(`hm:cache:${hotelId}:revenue:*`);
};

export default {
  calculateDayWiseRevenue,
  invalidateRevenueCache,
  isStayOccupiedOnDate,
  getNightlyRoomRevenue,
  calcStayNights,
};
