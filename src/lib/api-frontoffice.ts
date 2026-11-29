import { supabase } from './supabase';
import { getCurrentHotelId, saveRoomChartRow, getCompanySources, classifyCompany } from './api';
import { updateReservationStatus, checkRoomAvailability } from './api-reservations';
import { dispatchChannelEvent } from './api-channel';
import { toNum, calcGstFull, calcStayNights, isStayOverlapping } from './calc';
import { isValidEmail } from './types-reservations';
import type {
  RoomChartEntry, RoomChartEntryInput, Room, HousekeepingStatus,
  BookingTimelineEvent, TimelineEventType, FolioCharge, FolioChargeInput,
  RoomShift, SourceCategory, PayMode, GstType, GstSlab, MealPlan,
} from './types';
import { normalizePayMode } from './types';

// ── Timeline ──

export const addTimelineEvent = async (params: {
  entryId?: string | null;
  reservationId?: string | null;
  eventType: TimelineEventType;
  description?: string;
  amount?: number;
  performedBy?: string;
  eventData?: Record<string, unknown>;
}): Promise<void> => {
  const { error } = await supabase.from('booking_timeline').insert({
    hotel_id: getCurrentHotelId(),
    entry_id: params.entryId ?? null,
    reservation_id: params.reservationId ?? null,
    event_type: params.eventType,
    event_description: params.description ?? '',
    event_amount: params.amount ?? 0,
    event_data: params.eventData ?? null,
    performed_by: params.performedBy ?? '',
  });
  if (error) throw error;
};

export const getTimeline = async (entryId?: string, reservationId?: string): Promise<BookingTimelineEvent[]> => {
  let q = supabase
    .from('booking_timeline')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .order('created_at', { ascending: true });
  if (entryId) q = q.eq('entry_id', entryId);
  if (reservationId) q = q.eq('reservation_id', reservationId);
  const { data, error } = await q;
  if (error) throw error;
  return (data as BookingTimelineEvent[]) ?? [];
};

// ── Check-In ──

export interface CheckInParams {
  reservationId?: string;
  roomNo: string;
  guestName: string;
  phone?: string;
  email?: string;
  checkIn: string;
  checkOut: string;
  rate: number;
  sourceCategory?: SourceCategory;
  sourceName?: string;
  paymentMode?: PayMode;
  advancePaid?: number;
  payCash?: number;
  payUpi?: number;
  payCard?: number;
  payBank?: number;
  mealPlan?: MealPlan;
  gstType?: GstType;
  gstSlab?: GstSlab;
  discount?: number;
  adults?: number;
  children?: number;
  remarks?: string;
  idProofType?: string;
  idProofNumber?: string;
  idProofVerified?: boolean;
  arrivalTime?: string;
  performedBy?: string;
}

export const checkInGuest = async (params: CheckInParams): Promise<RoomChartEntry> => {
  const hotelId = getCurrentHotelId();
  const sources = await getCompanySources();

  // 1. Idempotency guard: If reservation is already checked in, return existing record
  if (params.reservationId) {
    const { data: currentRes } = await supabase
      .from('reservations')
      .select('id, status, room_chart_entry_id')
      .eq('id', params.reservationId)
      .maybeSingle();

    if (currentRes?.status === 'checked_in' && currentRes.room_chart_entry_id) {
      const { data: existingEntry } = await supabase
        .from('room_chart_entries')
        .select('*')
        .eq('id', currentRes.room_chart_entry_id)
        .maybeSingle();
      if (existingEntry) return existingEntry as RoomChartEntry;
    }

    const { data: existingByRes } = await supabase
      .from('room_chart_entries')
      .select('*')
      .eq('hotel_id', hotelId)
      .eq('reservation_id', params.reservationId)
      .is('checked_out_at', null)
      .maybeSingle();
    if (existingByRes) return existingByRes as RoomChartEntry;
  }

  // 2. Prevent duplicate active check-in for the same room on this date
  const { data: existing } = await supabase
    .from('room_chart_entries')
    .select('id, checked_in_at, reservation_id')
    .eq('hotel_id', hotelId)
    .eq('room_no', params.roomNo)
    .eq('report_date', params.checkIn)
    .is('checked_out_at', null)
    .maybeSingle();

  if (existing && (existing as { checked_in_at?: string }).checked_in_at) {
    if (params.reservationId && (existing as any).reservation_id === params.reservationId) {
      const { data: fullEntry } = await supabase
        .from('room_chart_entries')
        .select('*')
        .eq('id', existing.id)
        .single();
      if (fullEntry) return fullEntry as RoomChartEntry;
    }
    throw new Error(`Room ${params.roomNo} is already occupied for this date.`);
  }

  const nights = calcStayNights(params.checkIn, params.checkOut);
  const subtotal = params.rate * nights;
  const discount = toNum(params.discount);
  const afterDiscount = Math.max(0, subtotal - discount);
  const validGstType = params.gstType ?? 'No Scope';
  const validGstSlab = ([0, 5, 12, 18].includes(toNum(params.gstSlab) as any) ? toNum(params.gstSlab) : 0) as GstSlab;
  const { taxable, gst, invoiceTotal } = calcGstFull(
    afterDiscount,
    validGstType,
    validGstSlab,
  );

  const normalizedPayMode = normalizePayMode(params.paymentMode);
  const advPaid = toNum(params.advancePaid);
  const cashPaid = toNum(params.payCash);
  const upiPaid = toNum(params.payUpi);
  const cardPaid = toNum(params.payCard);
  const bankPaid = toNum(params.payBank);
  const sumSplit = cashPaid + upiPaid + cardPaid + bankPaid;
  const totalReceived = Math.max(advPaid, sumSplit);
  const balance = Math.max(0, invoiceTotal - totalReceived);

  // If advance was paid via OTA/Bank/Cash and split buckets are unallocated, populate the corresponding bucket
  let finalCash = cashPaid;
  let finalBank = bankPaid;
  let finalUpi = upiPaid;
  let finalCard = cardPaid;
  if (advPaid > 0 && sumSplit === 0) {
    const rawMode = (params.paymentMode || '').trim().toLowerCase();
    if (rawMode === 'cash') {
      finalCash = advPaid;
    } else if (rawMode.includes('upi')) {
      finalUpi = advPaid;
    } else if (rawMode.includes('card')) {
      finalCard = advPaid;
    } else {
      finalBank = advPaid;
    }
  }

  let guestId: string | null = null;
  const cleanName = (params.guestName ?? '').trim();
  const cleanPhone = (params.phone ?? '').trim();
  const cleanEmail = (params.email ?? '').trim();

  if (cleanName) {
    try {
      let existingGuest: { id: string } | null = null;
      if (cleanPhone) {
        const { data: g } = await supabase
          .from('guests')
          .select('id')
          .eq('hotel_id', hotelId)
          .eq('mobile', cleanPhone)
          .maybeSingle();
        existingGuest = g;
      }
      if (!existingGuest) {
        const { data: g } = await supabase
          .from('guests')
          .select('id')
          .eq('hotel_id', hotelId)
          .ilike('name', cleanName)
          .maybeSingle();
        existingGuest = g;
      }

      if (existingGuest) {
        guestId = existingGuest.id;
        await supabase
          .from('guests')
          .update({
            mobile: cleanPhone || undefined,
            email: cleanEmail || undefined,
            id_proof_type: params.idProofType || undefined,
            id_proof_number: params.idProofNumber || undefined,
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingGuest.id);
      } else {
        const { data: newG } = await supabase
          .from('guests')
          .insert({
            hotel_id: hotelId,
            name: cleanName,
            mobile: cleanPhone,
            email: cleanEmail,
            id_proof_type: params.idProofType ?? '',
            id_proof_number: params.idProofNumber ?? '',
          })
          .select('id')
          .single();
        if (newG) guestId = newG.id;
      }
    } catch {
      // Non-blocking guest sync
    }
  }

  const validMealPlan = (['EP', 'CP', 'MAP', 'AP'].includes(params.mealPlan as any) ? params.mealPlan : 'EP') as MealPlan;

  // Resolve room category from room inventory or reservation
  let resolvedRoomCategory = (params as any).roomCategory || 'Standard';
  if (params.roomNo) {
    try {
      const { data: rm } = await supabase
        .from('rooms')
        .select('category_id, room_categories(name)')
        .eq('hotel_id', hotelId)
        .eq('room_no', params.roomNo)
        .maybeSingle();
      if ((rm as any)?.room_categories?.name) {
        resolvedRoomCategory = (rm as any).room_categories.name;
      } else if (rm?.category_id) {
        const { data: cat } = await supabase
          .from('room_categories')
          .select('name')
          .eq('id', rm.category_id)
          .maybeSingle();
        if (cat?.name) resolvedRoomCategory = cat.name;
      }
    } catch { /* fallback */ }
  }
  if (resolvedRoomCategory === 'Standard' && params.reservationId) {
    try {
      const { data: resv } = await supabase
        .from('reservations')
        .select('room_category, rate_plan')
        .eq('id', params.reservationId)
        .maybeSingle();
      if (resv?.room_category) resolvedRoomCategory = resv.room_category;
      else if (resv?.rate_plan && resv.rate_plan !== 'Standard') resolvedRoomCategory = resv.rate_plan;
    } catch { /* fallback */ }
  }

  const entryInput: RoomChartEntryInput = {
    report_date: params.checkIn,
    room_no: params.roomNo,
    guest_name: params.guestName,
    arrival: params.checkIn,
    departure: params.checkOut,
    nights,
    room_rate: params.rate,
    total: subtotal,
    company: params.sourceName ?? '',
    source_category: params.sourceCategory ?? classifyCompany(params.sourceName ?? '', sources),
    pay_mode: normalizedPayMode,
    description: '',
    is_complimentary: false,
    meal_plan: validMealPlan,
    gst_mode: 'Exclusive',
    gst_type: validGstType,
    gst_slab: validGstSlab,
    gst_amount: gst,
    taxable_amount: taxable,
    invoice_total: invoiceTotal,
    revenue_category: 'Room Revenue',
    remarks: params.remarks ?? '',
    created_by: params.performedBy ?? '',
    business_date: params.checkIn,
    room_category: resolvedRoomCategory,
    pay_cash: finalCash,
    pay_upi: finalUpi,
    pay_card: finalCard,
    pay_bank: finalBank,
    pay_advance: totalReceived,
    pay_balance: balance,
    id_proof_type: params.idProofType ?? '',
    id_proof_number: params.idProofNumber ?? '',
    id_proof_verified: params.idProofVerified ?? false,
    arrival_time: params.arrivalTime ?? '',
    checkout_time: '',
    checked_in_at: new Date().toISOString(),
    checked_out_at: null,
    reservation_id: params.reservationId ?? null,
    guest_id: guestId,
  };

  // Phase 7: Atomicity — insert room chart entry with rollback safety
  let saved: RoomChartEntry;
  try {
    saved = await saveRoomChartRow(entryInput, sources);
  } catch (err: any) {
    console.error('[checkInGuest] Database error saving room_chart_entry:', {
      code: err?.code,
      message: err?.message,
      details: err?.details,
      hint: err?.hint,
    });
    throw new Error('Unable to complete check-in because the room occupancy record could not be created. No changes were committed.');
  }

  try {
    // Update room housekeeping status to Occupied
    await updateRoomHousekeeping(params.roomNo, 'Occupied');

    // Update reservation status if from reservation
    if (params.reservationId) {
      await updateReservationStatus(params.reservationId, 'checked_in', saved.id);
    }
  } catch (syncErr: any) {
    // Atomicity rollback: delete created room chart row if downstream updates fail
    console.error('[checkInGuest] Downstream update failed, rolling back room_chart_entry:', syncErr);
    try {
      await supabase.from('room_chart_entries').delete().eq('id', saved.id);
    } catch (rbErr) {
      console.error('[checkInGuest] Rollback failed:', rbErr);
    }
    throw new Error('Unable to complete check-in due to a state synchronization error. The operation was safely rolled back.');
  }

  // Add timeline event
  try {
    await addTimelineEvent({
      entryId: saved.id,
      reservationId: params.reservationId,
      eventType: 'check_in',
      description: `Check-in: ${params.guestName} → Room ${params.roomNo}`,
      amount: totalReceived,
      performedBy: params.performedBy,
      eventData: {
        room_no: params.roomNo,
        arrival_time: params.arrivalTime,
        payment_date: params.checkIn,
        business_date: params.checkIn,
        payment_method: normalizedPayMode,
        pay_cash: finalCash,
        pay_upi: finalUpi,
        pay_card: finalCard,
        pay_bank: finalBank,
      },
    });
  } catch (timelineErr) {
    console.warn('[checkInGuest] Timeline recording warning:', timelineErr);
  }

  dispatchChannelEvent('CHECK_IN', {
    startDate: params.checkIn,
    endDate: params.checkOut,
    room_no: params.roomNo,
  }).catch((e) => console.warn('[checkInGuest] Auto-sync warning:', e));

  return saved;
};

// ── Walk-In Check-In ──

export const walkInCheckIn = async (params: Omit<CheckInParams, 'reservationId'>): Promise<RoomChartEntry> => {
  return checkInGuest({ ...params, reservationId: undefined });
};

// ── Check-Out ──

export interface CheckOutParams {
  entryId: string;
  roomNo: string;
  collectBalance?: number;
  collectCash?: number;
  collectUpi?: number;
  collectCard?: number;
  collectBank?: number;
  checkoutAnyway?: boolean;
  performedBy?: string;
}

export const checkOutGuest = async (params: CheckOutParams): Promise<RoomChartEntry> => {
  const hotelId = getCurrentHotelId();

  // Fetch the entry
  const { data: entryData, error: fetchErr } = await supabase
    .from('room_chart_entries')
    .select('*')
    .eq('id', params.entryId)
    .maybeSingle();
  if (fetchErr) throw fetchErr;
  let entry: RoomChartEntry;
  if (!entryData) {
    // Check if entryId is actually a reservationId
    const { data: resData, error: resErr } = await supabase
      .from('reservations')
      .select('*')
      .eq('id', params.entryId)
      .maybeSingle();
    if (resErr) throw resErr;
    if (!resData) throw new Error('Booking not found.');
    const res = resData as any;
    if (res.status === 'checked_out') {
      throw new Error('Guest is already checked out.');
    }
    await updateReservationStatus(res.id, 'checked_out');
    await updateRoomHousekeeping(params.roomNo, 'Vacant Dirty');
    await supabase
      .from('rooms')
      .update({
        last_guest_name: res.guest_name ?? '',
        last_departure_time: new Date().toTimeString().slice(0, 5),
      })
      .eq('hotel_id', hotelId)
      .eq('room_no', params.roomNo);
    const checkoutDate = (new Date()).toISOString().slice(0, 10);
    const checkoutAmount = toNum(params.collectCash) + toNum(params.collectUpi) + toNum(params.collectCard) + toNum(params.collectBank);
    await addTimelineEvent({
      reservationId: res.id,
      eventType: 'checkout',
      description: `Check-out: ${res.guest_name} from Room ${params.roomNo}`,
      amount: checkoutAmount,
      performedBy: params.performedBy,
      eventData: {
        room_no: params.roomNo,
        payment_date: checkoutDate,
        business_date: checkoutDate,
        payment_method: toNum(params.collectCash) > 0 ? 'Cash' : toNum(params.collectUpi) > 0 ? 'UPI' : toNum(params.collectCard) > 0 ? 'Card' : 'Bank',
        pay_cash: params.collectCash ?? 0,
        pay_upi: params.collectUpi ?? 0,
        pay_card: params.collectCard ?? 0,
        pay_bank: params.collectBank ?? 0,
      },
    });
    let checkoutRoomCategory = (res as any)?.room_category || res.rate_plan || 'Standard';
    if (checkoutRoomCategory === 'Standard' && (params.roomNo || res.room_no)) {
      try {
        const targetRoomNo = params.roomNo || res.room_no;
        const { data: rm } = await supabase
          .from('rooms')
          .select('category_id, room_categories(name)')
          .eq('hotel_id', hotelId)
          .eq('room_no', targetRoomNo)
          .maybeSingle();
        if ((rm as any)?.room_categories?.name) {
          checkoutRoomCategory = (rm as any).room_categories.name;
        }
      } catch { /* fallback */ }
    }

    return {
      id: res.id,
      hotel_id: res.hotel_id,
      report_date: res.check_in_date,
      room_no: params.roomNo,
      guest_name: res.guest_name,
      arrival: res.check_in_date,
      departure: res.check_out_date,
      nights: res.nights,
      room_rate: toNum(res.rate),
      total: toNum(res.rate) * toNum(res.nights),
      company: res.source_name,
      source_category: res.source_category || 'Direct/Walking',
      pay_mode: 'Cash',
      description: '',
      is_complimentary: false,
      meal_plan: res.meal_plan || 'EP',
      gst_mode: 'Exclusive',
      gst_type: res.gst_type || 'No Scope',
      gst_slab: res.gst_slab || 0,
      gst_amount: toNum(res.gst_amount),
      taxable_amount: toNum(res.taxable_amount),
      invoice_total: toNum(res.invoice_total) || (toNum(res.rate) * toNum(res.nights)),
      revenue_category: 'Room Revenue',
      remarks: res.remarks ?? '',
      created_by: res.created_by ?? '',
      business_date: res.check_in_date,
      room_category: checkoutRoomCategory,
      pay_cash: toNum(res.pay_cash) + toNum(params.collectCash),
      pay_upi: toNum(res.pay_upi) + toNum(params.collectUpi),
      pay_card: toNum(res.pay_card) + toNum(params.collectCard),
      pay_bank: toNum(res.pay_bank) + toNum(params.collectBank),
      pay_advance: toNum(res.advance_paid),
      pay_balance: 0,
      id_proof_type: '',
      id_proof_number: '',
      id_proof_verified: false,
      arrival_time: '',
      checkout_time: new Date().toTimeString().slice(0, 5),
      checked_in_at: null,
      checked_out_at: new Date().toISOString(),
      reservation_id: res.id,
    } as RoomChartEntry;
  }
  entry = entryData as RoomChartEntry;

  // Prevent double checkout
  if (entry.checked_out_at) {
    throw new Error('Guest is already checked out.');
  }

  // Calculate balance
  const splitReceived = toNum(entry.pay_cash) + toNum(entry.pay_upi) + toNum(entry.pay_card) + toNum(entry.pay_bank);
  const totalReceived = Math.max(toNum(entry.pay_advance), splitReceived);
  const extraCharges = await getFolioCharges(params.entryId);
  const extraTotal = extraCharges.reduce((s, c) => s + toNum(c.amount) * toNum(c.quantity), 0);
  const grandTotal = toNum(entry.invoice_total) + extraTotal;
  const balance = Math.max(0, grandTotal - totalReceived);

  const additionalPayment = toNum(params.collectCash) + toNum(params.collectUpi) + toNum(params.collectCard) + toNum(params.collectBank);

  if (balance > 0 && additionalPayment < balance && !params.checkoutAnyway) {
    throw new Error(`Pending balance of ₹${balance}. Collect balance or use "Checkout Anyway" (requires Admin permission).`);
  }

  // Update entry with additional payment and checkout time
  const updatePayload: Record<string, unknown> = {
    checked_out_at: new Date().toISOString(),
    checkout_time: new Date().toTimeString().slice(0, 5),
    pay_cash: toNum(entry.pay_cash) + toNum(params.collectCash),
    pay_upi: toNum(entry.pay_upi) + toNum(params.collectUpi),
    pay_card: toNum(entry.pay_card) + toNum(params.collectCard),
    pay_bank: toNum(entry.pay_bank) + toNum(params.collectBank),
    pay_advance: totalReceived + additionalPayment,
    pay_balance: Math.max(0, grandTotal - (totalReceived + additionalPayment)),
  };

  const { data: updated, error: updateErr } = await supabase
    .from('room_chart_entries')
    .update(updatePayload)
    .eq('id', params.entryId)
    .select('*')
    .single();
  if (updateErr) throw updateErr;

  // Set room to Vacant Dirty after checkout
  await updateRoomHousekeeping(params.roomNo, 'Vacant Dirty');

  // Update room's last guest info for housekeeping display
  await supabase
    .from('rooms')
    .update({
      last_guest_name: entry.guest_name ?? '',
      last_departure_time: new Date().toTimeString().slice(0, 5),
    })
    .eq('hotel_id', hotelId)
    .eq('room_no', params.roomNo);

  // Synchronize linked reservation status to checked_out
  if (entry.reservation_id) {
    try {
      await updateReservationStatus(entry.reservation_id, 'checked_out');
    } catch (err) {
      console.warn('[checkOutGuest] Could not update linked reservation status:', err);
    }
  }

  // Add timeline event
  const checkoutDate = (new Date()).toISOString().slice(0, 10);
  await addTimelineEvent({
    entryId: params.entryId,
    eventType: 'checkout',
    description: `Check-out: ${entry.guest_name} from Room ${params.roomNo}`,
    amount: additionalPayment,
    performedBy: params.performedBy,
    eventData: {
      room_no: params.roomNo,
      balance_remaining: Math.max(0, grandTotal - (totalReceived + additionalPayment)),
      payment_date: checkoutDate,
      business_date: checkoutDate,
      payment_method: toNum(params.collectCash) > 0 ? 'Cash' : toNum(params.collectUpi) > 0 ? 'UPI' : toNum(params.collectCard) > 0 ? 'Card' : 'Bank',
      pay_cash: params.collectCash ?? 0,
      pay_upi: params.collectUpi ?? 0,
      pay_card: params.collectCard ?? 0,
      pay_bank: params.collectBank ?? 0,
    },
  });

  dispatchChannelEvent('CHECK_OUT', {
    startDate: entry.arrival || entry.report_date,
    endDate: entry.departure,
    room_no: params.roomNo,
  }).catch(e => console.warn('[checkOutGuest] Auto-sync warning:', e));

  return updated as RoomChartEntry;
};

// ── Room Shift ──

export const shiftRoom = async (params: {
  entryId: string;
  fromRoom: string;
  toRoom: string;
  reason?: string;
  performedBy?: string;
}): Promise<RoomChartEntry> => {
  const hotelId = getCurrentHotelId();

  // Fetch current stay dates and linked reservation
  const { data: currentEntry } = await supabase
    .from('room_chart_entries')
    .select('arrival, departure, report_date, reservation_id')
    .eq('id', params.entryId)
    .maybeSingle();

  const stayIn = (currentEntry?.arrival || currentEntry?.report_date || '').slice(0, 10);
  const stayOut = (currentEntry?.departure || '').slice(0, 10);

  if (stayIn && stayOut) {
    const isAvail = await checkRoomAvailability(
      params.toRoom,
      stayIn,
      stayOut,
      currentEntry?.reservation_id ? [params.entryId, currentEntry.reservation_id] : params.entryId
    );
    if (!isAvail) {
      throw new Error(`Target room ${params.toRoom} is not available for this stay (${stayIn} to ${stayOut}).`);
    }
  } else {
    // Verify target room is not occupied
    const { data: existing } = await supabase
      .from('room_chart_entries')
      .select('id')
      .eq('hotel_id', hotelId)
      .eq('room_no', params.toRoom)
      .neq('id', params.entryId)
      .is('checked_out_at', null)
      .maybeSingle();
    if (existing) {
      throw new Error('Target room is already occupied.');
    }
  }

  // Update entry with new room
  const { data: updated, error } = await supabase
    .from('room_chart_entries')
    .update({ room_no: params.toRoom })
    .eq('id', params.entryId)
    .select('*')
    .single();
  if (error) throw error;

  // Sync linked reservation room assignment
  if (currentEntry?.reservation_id) {
    const { data: targetRoomObj } = await supabase
      .from('rooms')
      .select('id')
      .eq('hotel_id', hotelId)
      .eq('room_no', params.toRoom)
      .maybeSingle();

    await supabase
      .from('reservations')
      .update({
        room_no: params.toRoom,
        room_id: targetRoomObj?.id ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', currentEntry.reservation_id);
  }

  // Update housekeeping: old room → Vacant Dirty, new room → Occupied
  await updateRoomHousekeeping(params.fromRoom, 'Vacant Dirty');
  await updateRoomHousekeeping(params.toRoom, 'Occupied');

  // Record shift
  const { error: shiftErr } = await supabase.from('room_shifts').insert({
    hotel_id: hotelId,
    entry_id: params.entryId,
    from_room: params.fromRoom,
    to_room: params.toRoom,
    reason: params.reason ?? '',
    shifted_by: params.performedBy ?? '',
  });
  if (shiftErr) throw shiftErr;

  // Timeline event
  await addTimelineEvent({
    entryId: params.entryId,
    eventType: 'room_shift',
    description: `Room shifted: ${params.fromRoom} → ${params.toRoom}`,
    performedBy: params.performedBy,
    eventData: { from: params.fromRoom, to: params.toRoom, reason: params.reason },
  });

  dispatchChannelEvent('ROOM_TRANSFER', {
    startDate: updated.arrival || updated.report_date,
    endDate: updated.departure,
    fromRoom: params.fromRoom,
    toRoom: params.toRoom,
  }).catch(e => console.warn('[shiftRoom] Auto-sync warning:', e));

  return updated as RoomChartEntry;
};

// ── Extend Stay ──

export const extendStay = async (params: {
  entryId: string;
  newCheckOut: string;
  performedBy?: string;
}): Promise<RoomChartEntry> => {
  const hotelId = getCurrentHotelId();

  const { data: entryData, error: fetchErr } = await supabase
    .from('room_chart_entries')
    .select('*')
    .eq('id', params.entryId)
    .maybeSingle();
  if (fetchErr) throw fetchErr;
  if (!entryData) throw new Error('Booking not found.');
  const entry = entryData as RoomChartEntry;

  // Prevent invalid dates
  if (new Date(params.newCheckOut + 'T00:00:00') <= new Date((entry.arrival ?? entry.report_date) + 'T00:00:00')) {
    throw new Error('New checkout date must be after the check-in date.');
  }

  // Check room availability for extended period (excluding this entry and its linked reservation)
  const roomKey = entry.room_no.trim().toLowerCase();
  const ci = (entry.arrival ?? entry.report_date).slice(0, 10);
  const co = params.newCheckOut.slice(0, 10);

  const { data: allActiveEntries } = await supabase
    .from('room_chart_entries')
    .select('id, room_no, arrival, departure, report_date, reservation_id')
    .eq('hotel_id', hotelId)
    .neq('id', params.entryId)
    .is('checked_out_at', null);

  const overlapEntry = (allActiveEntries ?? []).find(e => {
    if ((e.room_no || '').trim().toLowerCase() !== roomKey) return false;
    if (entry.reservation_id && e.reservation_id === entry.reservation_id) return false;
    const eCi = (e.arrival ?? e.report_date ?? '').slice(0, 10);
    const eCo = (e.departure ?? e.report_date ?? '').slice(0, 10);
    return isStayOverlapping(ci, co, eCi, eCo);
  });

  if (overlapEntry) {
    throw new Error('Room is not available for the extended period (overlap detected).');
  }

  // Also check reservations
  const { data: allActiveRes } = await supabase
    .from('reservations')
    .select('id, room_no, check_in_date, check_out_date, room_chart_entry_id')
    .eq('hotel_id', hotelId)
    .in('status', ['confirmed', 'checked_in']);
    
  const overlapRes = (allActiveRes ?? []).find(r => {
    if ((r.room_no || '').trim().toLowerCase() !== roomKey) return false;
    if (r.id === entry.reservation_id || r.room_chart_entry_id === params.entryId) return false;
    const rCi = (r.check_in_date ?? '').slice(0, 10);
    const rCo = (r.check_out_date ?? '').slice(0, 10);
    return isStayOverlapping(ci, co, rCi, rCo);
  });

  if (overlapRes) {
    throw new Error('Room has a confirmed reservation that conflicts with the extended stay.');
  }

  // Recalculate billing
  const newNights = calcStayNights(entry.arrival ?? entry.report_date, params.newCheckOut);
  const newSubtotal = toNum(entry.room_rate) * newNights;
  const afterDiscount = Math.max(0, newSubtotal - 0);
  const { taxable, gst, invoiceTotal } = calcGstFull(afterDiscount, entry.gst_type, entry.gst_slab);

  const splitReceived = toNum(entry.pay_cash) + toNum(entry.pay_upi) + toNum(entry.pay_card) + toNum(entry.pay_bank);
  const totalReceived = Math.max(toNum(entry.pay_advance), splitReceived);
  const newBalance = Math.max(0, invoiceTotal - totalReceived);

  const { data: updated, error } = await supabase
    .from('room_chart_entries')
    .update({
      departure: params.newCheckOut,
      nights: newNights,
      total: newSubtotal,
      taxable_amount: taxable,
      gst_amount: gst,
      invoice_total: invoiceTotal,
      pay_balance: newBalance,
    })
    .eq('id', params.entryId)
    .select('*')
    .single();
  if (error) throw error;
  const saved = updated as RoomChartEntry;

  // Update reservation if this entry is linked to one
  if (saved.reservation_id) {
    await supabase
      .from('reservations')
      .update({
        check_out_date: params.newCheckOut,
        updated_at: new Date().toISOString(),
      })
      .eq('id', saved.reservation_id);
  }

  await addTimelineEvent({
    entryId: params.entryId,
    eventType: 'stay_extended',
    description: `Stay extended to ${params.newCheckOut} (${newNights} nights)`,
    performedBy: params.performedBy,
    eventData: { new_checkout: params.newCheckOut, new_nights: newNights, new_total: invoiceTotal },
  });

  dispatchChannelEvent('STAY_EXTENDED', {
    startDate: saved.arrival || saved.report_date,
    endDate: params.newCheckOut,
    room_no: saved.room_no,
  }).catch(e => console.warn('[extendStay] Auto-sync warning:', e));

  return updated as RoomChartEntry;
};

// ── Folio Charges ──

export const getFolioCharges = async (entryId: string): Promise<FolioCharge[]> => {
  const { data, error } = await supabase
    .from('folio_charges')
    .select('*')
    .eq('entry_id', entryId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data as FolioCharge[]) ?? [];
};

export const addFolioCharge = async (input: FolioChargeInput, performedBy?: string): Promise<FolioCharge> => {
  const { data, error } = await supabase
    .from('folio_charges')
    .insert({
      hotel_id: getCurrentHotelId(),
      entry_id: input.entry_id,
      charge_type: input.charge_type,
      description: input.description,
      amount: input.amount,
      quantity: input.quantity ?? 1,
    })
    .select('*')
    .single();
  if (error) throw error;

  await addTimelineEvent({
    entryId: input.entry_id,
    eventType: 'extra_charge',
    description: `Extra charge: ${input.charge_type} — ${input.description}`,
    amount: input.amount * (input.quantity ?? 1),
    performedBy: performedBy,
  });

  return data as FolioCharge;
};

export const deleteFolioCharge = async (id: string): Promise<void> => {
  const { error } = await supabase.from('folio_charges').delete().eq('id', id);
  if (error) throw error;
};

// ── Housekeeping ──

export const updateRoomHousekeeping = async (
  roomNo: string,
  status: HousekeepingStatus,
  note?: string,
  allowOutOfOrderOverride = false,
): Promise<void> => {
  const hotelId = getCurrentHotelId();
  if (!allowOutOfOrderOverride && status !== 'Out Of Order') {
    const { data: existing } = await supabase
      .from('rooms')
      .select('housekeeping_status, room_status')
      .eq('hotel_id', hotelId)
      .eq('room_no', roomNo)
      .maybeSingle();
    const curHk = String((existing as any)?.housekeeping_status || '').toLowerCase();
    const curSt = String((existing as any)?.room_status || '').toLowerCase();
    if (curHk === 'out of order' || curSt === 'out of order') {
      // Out-of-order rooms must never become available automatically
      return;
    }
  }
  const roomStatus = status === 'Occupied' ? 'Occupied' : (status.startsWith('Vacant') ? 'Vacant' : status);
  const { error } = await supabase
    .from('rooms')
    .update({
      housekeeping_status: status,
      room_status: roomStatus,
      housekeeping_note: note ?? '',
      housekeeping_updated_at: new Date().toISOString(),
    })
    .eq('hotel_id', hotelId)
    .eq('room_no', roomNo);
  if (error) throw error;
};

export const getRoomShifts = async (entryId: string): Promise<RoomShift[]> => {
  const { data, error } = await supabase
    .from('room_shifts')
    .select('*')
    .eq('entry_id', entryId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data as RoomShift[]) ?? [];
};

// ── Validations ──

export const validateCheckIn = (params: CheckInParams): string | null => {
  if (!params.guestName?.trim()) return 'Guest name is required.';
  const cleanPhone = (params.phone || '').trim();
  if (!cleanPhone) return 'Mobile number is required.';
  const cleanEmail = (params.email || '').trim();
  if (!cleanEmail) return 'Guest email is required.';
  if (!isValidEmail(cleanEmail)) return 'Please enter a valid email address.';
  if (!params.roomNo?.trim()) return 'Room number is required.';
  if (!params.checkIn || !params.checkOut) return 'Check-in and check-out dates are required.';
  if (new Date(params.checkOut + 'T00:00:00') <= new Date(params.checkIn + 'T00:00:00')) {
    return 'Check-out must be after check-in.';
  }
  if (toNum(params.rate) < 0) return 'Rate cannot be negative.';
  return null;
};

export const validateExtendStay = (currentCheckIn: string, newCheckOut: string): string | null => {
  if (!newCheckOut) return 'New checkout date is required.';
  if (new Date(newCheckOut + 'T00:00:00') <= new Date(currentCheckIn + 'T00:00:00')) {
    return 'New checkout must be after check-in date.';
  }
  return null;
};

export const getVacantRooms = async (excludeRoomNo?: string): Promise<Room[]> => {
  const hotelId = getCurrentHotelId();
  const { data: rooms, error } = await supabase
    .from('rooms')
    .select('*')
    .eq('hotel_id', hotelId)
    .eq('is_active', true)
    .order('sort_order', { ascending: true });
  if (error) throw error;
  const allRooms = (rooms as Room[]) ?? [];

  // Get occupied room numbers
  const { data: occupied } = await supabase
    .from('room_chart_entries')
    .select('room_no')
    .eq('hotel_id', hotelId)
    .is('checked_out_at', null);
  const occupiedSet = new Set((occupied ?? []).map((r: { room_no: string }) => r.room_no.trim().toLowerCase()));

  // Get confirmed/checked_in reservation room numbers
  const { data: resRooms } = await supabase
    .from('reservations')
    .select('room_no')
    .eq('hotel_id', hotelId)
    .in('status', ['confirmed', 'checked_in']);
  const resSet = new Set((resRooms ?? []).map((r: { room_no: string }) => r.room_no.trim().toLowerCase()));

  return allRooms.filter((r) => {
    const key = r.room_no.trim().toLowerCase();
    return !occupiedSet.has(key) && !resSet.has(key) && key !== (excludeRoomNo ?? '').trim().toLowerCase();
  });
};
