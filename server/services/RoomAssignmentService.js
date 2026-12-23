/**
 * HOTEL MANTRI — RoomAssignmentService
 * 
 * Authoritative transactional execution for:
 * 1. Atomic reservation creation (single or multi-room)
 * 2. Room assignment & reassignment
 * 3. Moving reservations (dates and/or physical rooms)
 * 4. Stay extension
 * 5. Check-in validation
 */

import { supabaseServiceRole } from '../supabaseClient.js';
import {
  withRoomLock,
  checkRoomAvailability,
  checkCategoryCapacity,
  normalizePhysicalRoom,
  logBlockedConflict,
  getCategoryPhysicalRoomAvailability,
  findAvailablePhysicalRoomForCategory,
} from './ReservationConflictService.js';
import { checkManualDuplicate, withBookingLock } from './ReservationIdempotencyService.js';
import { isValidEmail } from './emailService.js';
import { wrapTenant } from './redisService.js';

/**
 * Authoritative set of PostgreSQL columns in the 'reservations' table.
 * Strips client-only flags (allowEmptyEmail), category hold markers (room_category_id),
 * and virtual/generated properties before executing Supabase/PostgREST queries.
 */
export const RESERVATION_DB_COLUMNS = new Set([
  'hotel_id',
  'room_id',
  'room_no',
  'guest_name',
  'guest_phone',
  'guest_email',
  'guest_address',
  'guest_type',
  'company_gst',
  'check_in_date',
  'check_out_date',
  'rate',
  'source_category',
  'source_name',
  'payment_mode',
  'advance_paid',
  'pay_cash',
  'pay_upi',
  'pay_card',
  'pay_bank',
  'payment_ref',
  'discount',
  'meal_plan',
  'gst_type',
  'gst_slab',
  'gst_amount',
  'taxable_amount',
  'invoice_total',
  'adults',
  'children',
  'extra_person_charge',
  'extra_person_details',
  'remarks',
  'internal_note',
  'created_by',
  'status',
  'room_chart_entry_id',
  'group_id',
  'rate_plan',
  'parent_reservation_id',
  'guest_id',
  'created_at',
  'updated_at',
]);

const RESERVATION_NUMERIC_COLUMNS = new Set([
  'rate',
  'advance_paid',
  'pay_cash',
  'pay_upi',
  'pay_card',
  'pay_bank',
  'discount',
  'gst_slab',
  'gst_amount',
  'taxable_amount',
  'invoice_total',
  'extra_person_charge',
]);

const RESERVATION_INTEGER_COLUMNS = new Set([
  'adults',
  'children',
]);

const RESERVATION_UUID_COLUMNS = new Set([
  'room_id',
  'room_chart_entry_id',
  'group_id',
  'parent_reservation_id',
  'guest_id',
]);

export const sanitizeReservationPayload = (raw) => {
  if (!raw || typeof raw !== 'object') return {};
  const clean = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!RESERVATION_DB_COLUMNS.has(key) || val === undefined) continue;

    if (RESERVATION_NUMERIC_COLUMNS.has(key)) {
      const n = Number(val);
      clean[key] = val === '' || val === null || !Number.isFinite(n) ? 0 : n;
    } else if (RESERVATION_INTEGER_COLUMNS.has(key)) {
      const n = Number(val);
      const minVal = key === 'adults' ? 1 : 0;
      clean[key] = val === '' || val === null || !Number.isFinite(n) ? minVal : Math.max(minVal, Math.round(n));
    } else if (RESERVATION_UUID_COLUMNS.has(key)) {
      clean[key] = typeof val === 'string' && val.trim() === '' ? null : val;
    } else {
      clean[key] = val;
    }
  }
  return clean;
};


/**
 * Upserts a guest in the PMS guests table.
 */
export const upsertGuestMaster = async (hotelId, payload) => {
  const supabase = supabaseServiceRole;
  const cleanName = (payload.guest_name || '').trim();
  const cleanPhone = (payload.guest_phone || '').trim();
  const cleanEmail = (payload.guest_email || '').trim();
  const address = payload.guest_address || '';

  if (!hotelId || !cleanName) return null;

  try {
    let existingGuest = null;
    if (cleanPhone) {
      // Query phone and name concurrently to halve WAN lookup round-trips
      const [byPhone, byName] = await Promise.all([
        supabase
          .from('guests')
          .select('id')
          .eq('hotel_id', hotelId)
          .eq('mobile', cleanPhone)
          .maybeSingle(),
        supabase
          .from('guests')
          .select('id')
          .eq('hotel_id', hotelId)
          .ilike('name', cleanName)
          .maybeSingle(),
      ]);
      existingGuest = byPhone.data || byName.data || null;
    } else {
      const { data: g } = await supabase
        .from('guests')
        .select('id')
        .eq('hotel_id', hotelId)
        .ilike('name', cleanName)
        .maybeSingle();
      existingGuest = g;
    }

    if (existingGuest) {
      await supabase
        .from('guests')
        .update({
          mobile: cleanPhone || undefined,
          email: cleanEmail || undefined,
          address: address || undefined,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existingGuest.id);
      return existingGuest.id;
    } else {
      const { data: newG } = await supabase
        .from('guests')
        .insert({
          hotel_id: hotelId,
          name: cleanName,
          mobile: cleanPhone,
          email: cleanEmail,
          address,
        })
        .select('id')
        .single();
      return newG?.id || null;
    }
  } catch (err) {
    console.warn('[RoomAssignmentService] Guest upsert non-critical warning:', err.message);
    return null;
  }
};

/**
 * Creates reservations atomically.
 * If multiple rooms are requested, ALL must be verified and acquired together.
 * Never leaves a booking half-created.
 */
export const createReservationsAtomically = async ({
  hotelId,
  inputs,
  items,
  userId = null,
  allowEmptyEmail = false,
  allowBackdated = false,
  idempotencyKey = null,
}) => {
  if (!hotelId) {
    throw { status: 400, code: 'HOTEL_CONTEXT_REQUIRED', message: 'Hotel context is required.' };
  }

  const rawList = Array.isArray(inputs)
    ? inputs
    : Array.isArray(items)
    ? items
    : (inputs ? [inputs] : (items ? [items] : []));
  if (rawList.length === 0) {
    throw { status: 400, code: 'EMPTY_INPUT', message: 'No reservation inputs provided.' };
  }

  const firstItem = rawList[0] || {};
  const derivedIdempKey = String(idempotencyKey || firstItem.idempotency_key || firstItem.idempotencyKey || firstItem.client_reference || '').trim();
  const roomKeySummary = rawList.map((r) => r.room_no || 'any').join('-');
  const bookingLockKey = derivedIdempKey || `${firstItem.guest_phone || firstItem.guest_name || 'guest'}_${firstItem.check_in_date}_${roomKeySummary}`;

  // 1. Date and Room Integrity Check
  const assignedPhysicalRooms = new Set();
  const todayKolkata = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

  for (const item of rawList) {
    const ci = String(item.check_in_date || '').slice(0, 10);
    const co = String(item.check_out_date || '').slice(0, 10);

    if (!ci || !co) {
      throw { status: 400, code: 'INVALID_STAY_DATES', message: 'Check-in and check-out dates are required.' };
    }
    if (ci >= co) {
      throw {
        status: 400,
        code: 'INVALID_STAY_DATES',
        message: `Check-out date (${co}) must be strictly after check-in date (${ci}).`,
      };
    }

    const isBackdatedAllowed = Boolean(
      allowBackdated ||
      item.allowBackdated ||
      item.allow_backdated ||
      item.is_backdated ||
      item.source_category === 'Historical'
    );
    if (ci < todayKolkata && !isBackdatedAllowed) {
      throw {
        status: 400,
        code: 'PAST_CHECK_IN_DATE',
        message: `Check-in date (${ci}) cannot be in the past for new bookings (Current hotel business date: ${todayKolkata}) unless authorized as a backdated entry.`,
      };
    }

    const norm = normalizePhysicalRoom(item.room_no);
    if (norm) {
      const key = norm.toLowerCase();
      if (assignedPhysicalRooms.has(key)) {
        throw {
          status: 400,
          code: 'DUPLICATE_ROOM_IN_BOOKING',
          message: `Physical room ${norm} cannot be selected more than once in the same booking.`,
        };
      }
      assignedPhysicalRooms.add(key);
    }

    // Mandatory Guest Email Check for manual reservations
    const isOta = Boolean(item.is_ota || item.source_category === 'OTA');
    const cleanEmail = (item.guest_email || '').trim();
    if (!isOta && !allowEmptyEmail && !item.allowEmptyEmail) {
      if (!cleanEmail) {
        throw {
          status: 422,
          code: 'GUEST_EMAIL_REQUIRED',
          message: 'Guest email is required to create a reservation.',
        };
      }
      if (!isValidEmail(cleanEmail)) {
        throw {
          status: 422,
          code: 'INVALID_GUEST_EMAIL',
          message: 'Please provide a valid guest email address.',
        };
      }
    }
  }

  // 2. Lock rooms sequentially and validate
  const createdRecords = [];

  const lockAndExecute = async (index) => {
    if (index >= rawList.length) {
      return createdRecords;
    }

    const item = rawList[index];
    let norm = normalizePhysicalRoom(item.room_no);

    // Resolve room category if physical room is not provided or auto-assign requested
    let targetCategoryId = item.room_category_id || item.category_id || (item.roomDetails && item.roomDetails.categoryId) || null;
    let targetCategoryName = item.categoryName || (item.roomDetails && item.roomDetails.categoryName) || null;

    if (!targetCategoryId && (item.rate_plan || item.room_category)) {
      const resolved = await resolveHotelRoomCategory(hotelId, {
        roomCode: item.rate_plan || item.room_category,
        ratePlan: item.rate_plan,
        roomName: item.room_category,
      });
      if (resolved) {
        targetCategoryId = resolved.categoryId;
        targetCategoryName = resolved.categoryName;
      }
    }

    // Helper to perform the actual database insert and post-insert hooks
    const executeInsert = async ({ assignedRoomNo, assignedRoomId }) => {
      // Check manual duplicate and sync guest profile concurrently
      const dupeCheckPromise = checkManualDuplicate(hotelId, {
        ...item,
        idempotency_key: derivedIdempKey || item.idempotency_key,
      });

      const guestPromise = item.guest_id
        ? Promise.resolve(item.guest_id)
        : upsertGuestMaster(hotelId, item);

      const [dupeCheck, guestId] = await Promise.all([dupeCheckPromise, guestPromise]);

      if (dupeCheck.duplicate) {
        if (dupeCheck.code === 'RESERVATION_IDEMPOTENT_EXISTS' && dupeCheck.existing) {
          throw {
            status: 409,
            code: dupeCheck.code,
            message: dupeCheck.message,
            existingReservation: dupeCheck.existing,
            idempotentReplay: true,
          };
        }
        throw {
          status: 409,
          code: dupeCheck.code,
          message: dupeCheck.message,
          existingReservation: dupeCheck.existing || null,
        };
      }

      let internalNote = item.internal_note || '';
      if (derivedIdempKey && !internalNote.includes(`[CLIENT_IDEMP: ${derivedIdempKey}]`)) {
        internalNote = internalNote ? `${internalNote} [CLIENT_IDEMP: ${derivedIdempKey}]` : `[CLIENT_IDEMP: ${derivedIdempKey}]`;
      }

      const rawPayload = {
        ...item,
        hotel_id: hotelId,
        guest_email: item.guest_email || '',
        guest_phone: item.guest_phone || '',
        room_no: assignedRoomNo || 'Unassigned',
        room_id: assignedRoomId || null,
        guest_id: guestId || null,
        internal_note: internalNote,
        status: item.status || 'confirmed',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      // Strip PostgreSQL virtual / non-column fields via authoritative whitelist
      const payload = sanitizeReservationPayload(rawPayload);

      const { data: inserted, error: insertErr } = await supabaseServiceRole
        .from('reservations')
        .insert(payload)
        .select('*')
        .single();

      if (insertErr) {
        console.error('[RoomAssignmentService] Insert error:', {
          code: insertErr.code,
          message: insertErr.message,
          details: insertErr.details,
          hint: insertErr.hint,
        });
        if (insertErr.code === '23P01' || insertErr.message?.includes('INVALID_STAY_DATES')) {
          throw { status: 400, code: 'INVALID_STAY_DATES', message: 'Check-out date must be after check-in date.' };
        }
        if (insertErr.code === '23P02' || insertErr.message?.includes('ROOM_ALREADY_BOOKED')) {
          throw {
            status: 409,
            code: 'ROOM_ALREADY_BOOKED',
            message: `Room ${assignedRoomNo || 'selected'} is already booked for part of this stay. Please choose another room.`,
          };
        }
        if (insertErr.code === '22P02') {
          throw { status: 400, code: 'INVALID_FIELD_FORMAT', message: 'One or more reservation fields have an invalid format.' };
        }
        if (insertErr.code === '23503') {
          throw { status: 400, code: 'INVALID_REFERENCE', message: 'Referenced room, guest, or hotel record was not found.' };
        }
        if (insertErr.code === 'PGRST204') {
          throw { status: 500, code: 'SCHEMA_MISMATCH', message: 'Reservation schema mismatch detected. Please contact support.' };
        }
        throw { status: 500, code: 'RESERVATION_SAVE_FAILED', message: 'Failed to create reservation in database.' };
      }

      if (Number(inserted.advance_paid) > 0) {
        const todayDate = (new Date()).toISOString().slice(0, 10);
        try {
          await supabaseServiceRole.from('booking_timeline').insert({
            hotel_id: hotelId,
            reservation_id: inserted.id,
            event_type: 'advance_payment',
            event_description: `Advance payment for reservation: ${inserted.guest_name}`,
            event_amount: Number(inserted.advance_paid),
            event_data: {
              payment_date: todayDate,
              business_date: todayDate,
              payment_method: inserted.payment_mode || 'Cash',
              pay_cash: inserted.pay_cash || 0,
              pay_bank: inserted.pay_bank || 0,
              pay_upi: inserted.pay_upi || 0,
              pay_card: inserted.pay_card || 0,
            },
            performed_by: userId || 'STAFF',
          });
        } catch (err) {
          console.warn('[RoomAssignmentService] Timeline insert warning:', err?.message || err);
        }
      }

      if (assignedRoomNo && assignedRoomNo !== 'Unassigned') {
        assignedPhysicalRooms.add(assignedRoomNo.toLowerCase());
        if (assignedRoomId) assignedPhysicalRooms.add(String(assignedRoomId).toLowerCase());
      }

      createdRecords.push(inserted);
      return lockAndExecute(index + 1);
    };

    // BRANCH 1: Explicit physical room requested
    if (norm && !item.auto_assign) {
      return withRoomLock(hotelId, norm, async () => {
        const availCheck = await checkRoomAvailability({
          hotelId,
          roomNo: norm,
          checkIn: item.check_in_date,
          checkOut: item.check_out_date,
        });

        if (!availCheck.available) {
          await logBlockedConflict({
            hotelId,
            userId,
            roomNo: norm,
            operation: 'RESERVATION_CREATE_BLOCKED',
            reason: availCheck.message,
            details: { checkIn: item.check_in_date, checkOut: item.check_out_date, guest: item.guest_name },
          });

          throw {
            status: 409,
            code: availCheck.code,
            message: availCheck.message,
            conflictingReservation: availCheck.conflictingReservation,
          };
        }

        let assignedRoomId = item.room_id || availCheck.roomId || null;
        if (!assignedRoomId) {
          const { data: rObj } = await supabaseServiceRole
            .from('rooms')
            .select('id')
            .eq('hotel_id', hotelId)
            .eq('room_no', norm)
            .maybeSingle();
          assignedRoomId = rObj?.id || null;
        }

        return await executeInsert({ assignedRoomNo: norm, assignedRoomId });
      });
    }

    // BRANCH 2: Automatic physical room assignment requested or room_no is unassigned
    if (targetCategoryId) {
      const availInfo = await getCategoryPhysicalRoomAvailability({
        hotelId,
        categoryId: targetCategoryId,
        checkIn: item.check_in_date,
        checkOut: item.check_out_date,
        excludeRoomIds: Array.from(assignedPhysicalRooms),
      });

      if (availInfo.available && availInfo.availableRoomDetails.length > 0) {
        // Try candidate rooms in deterministic order inside room lock
        for (const candidate of availInfo.availableRoomDetails) {
          const candidateKey = candidate.roomNo.toLowerCase();
          if (assignedPhysicalRooms.has(candidateKey) || assignedPhysicalRooms.has(String(candidate.id).toLowerCase())) {
            continue;
          }

          const acquired = await withRoomLock(hotelId, candidate.roomNo, async () => {
            const recheck = await checkRoomAvailability({
              hotelId,
              roomNo: candidate.roomNo,
              checkIn: item.check_in_date,
              checkOut: item.check_out_date,
            });
            if (!recheck.available) return null;

            return await executeInsert({
              assignedRoomNo: candidate.roomNo,
              assignedRoomId: candidate.id,
            });
          });

          if (acquired) {
            return acquired;
          }
        }
      }
    }

    // If we reach here, no physical room could be automatically assigned
    if (item.allow_unassigned || item.status === 'waitlist') {
      // Explicit unassigned/waitlist workflow allowed
      return await executeInsert({ assignedRoomNo: 'Unassigned', assignedRoomId: null });
    }

    // Throw clear 409 conflict
    const catLabel = targetCategoryName || 'the selected category';
    throw {
      status: 409,
      code: 'CATEGORY_CAPACITY_EXCEEDED',
      message: `No rooms available for ${catLabel} from ${item.check_in_date} to ${item.check_out_date}.`,
    };
  };

  try {
    return await withBookingLock(hotelId, bookingLockKey, async () => {
      return await lockAndExecute(0);
    });
  } catch (err) {
    // If any item failed and some were already inserted, roll back inserted ones atomically
    if (createdRecords.length > 0) {
      const idsToDelete = createdRecords.map((r) => r.id);
      await supabaseServiceRole
        .from('reservations')
        .delete()
        .in('id', idsToDelete)
        .eq('hotel_id', hotelId);
    }
    throw err;
  }
};

/**
 * Updates a reservation atomically with conflict validation.
 */
export const updateReservationAtomically = async ({
  hotelId,
  reservationId,
  updates,
  userId = null,
}) => {
  if (!hotelId || !reservationId) {
    throw { status: 400, code: 'MISSING_PARAMS', message: 'Hotel ID and reservation ID are required.' };
  }

  // 1. Fetch current reservation
  const { data: current, error: fetchErr } = await supabaseServiceRole
    .from('reservations')
    .select('*')
    .eq('id', reservationId)
    .eq('hotel_id', hotelId)
    .maybeSingle();

  if (fetchErr || !current) {
    throw { status: 404, code: 'RESERVATION_NOT_FOUND', message: 'Reservation not found.' };
  }

  const newRoomNo = updates.room_no !== undefined ? updates.room_no : current.room_no;
  const newCheckIn = String(updates.check_in_date || current.check_in_date).slice(0, 10);
  const newCheckOut = String(updates.check_out_date || current.check_out_date).slice(0, 10);
  const newStatus = updates.status || current.status;

  if (newCheckIn >= newCheckOut) {
    throw { status: 400, code: 'INVALID_STAY_DATES', message: 'Check-out date must be strictly after check-in date.' };
  }

  let effectiveRoomNo = newRoomNo;
  let effectiveRoomId = updates.room_id !== undefined ? updates.room_id : current.room_id;
  let normRoom = normalizePhysicalRoom(effectiveRoomNo);

  const performUpdate = async () => {
    // If status is blocking and a physical room is assigned, verify availability
    if ((newStatus === 'confirmed' || newStatus === 'checked_in') && normRoom) {
      const availCheck = await checkRoomAvailability({
        hotelId,
        roomNo: normRoom,
        checkIn: newCheckIn,
        checkOut: newCheckOut,
        excludeReservationId: reservationId,
      });

      if (!availCheck.available) {
        // If staff didn't explicitly specify a new room_no, try auto-reassigning to an available room in the same category
        let reallocated = false;
        if (updates.room_no === undefined) {
          const { data: rm } = await supabaseServiceRole
            .from('rooms')
            .select('category_id')
            .eq('hotel_id', hotelId)
            .eq('room_no', normRoom)
            .maybeSingle();

          const catId = updates.room_category_id || rm?.category_id;
          if (catId) {
            const alt = await findAvailablePhysicalRoomForCategory({
              hotelId,
              categoryId: catId,
              checkIn: newCheckIn,
              checkOut: newCheckOut,
              excludeReservationId: reservationId,
            });
            if (alt) {
              normRoom = alt.roomNo;
              effectiveRoomNo = alt.roomNo;
              effectiveRoomId = alt.id;
              reallocated = true;
            }
          }
        }

        if (!reallocated) {
          await logBlockedConflict({
            hotelId,
            userId,
            reservationId,
            roomNo: normRoom,
            operation: 'RESERVATION_UPDATE_BLOCKED',
            reason: availCheck.message,
          });

          throw {
            status: 409,
            code: availCheck.code,
            message: availCheck.message,
            conflictingReservation: availCheck.conflictingReservation,
          };
        }
      }
    } else if ((newStatus === 'confirmed' || newStatus === 'checked_in') && !normRoom && updates.room_category_id) {
      // Unassigned reservation being assigned via category during update
      const alt = await findAvailablePhysicalRoomForCategory({
        hotelId,
        categoryId: updates.room_category_id,
        checkIn: newCheckIn,
        checkOut: newCheckOut,
        excludeReservationId: reservationId,
      });
      if (alt) {
        normRoom = alt.roomNo;
        effectiveRoomNo = alt.roomNo;
        effectiveRoomId = alt.id;
      }
    }

    const rawPayload = {
      ...updates,
      room_no: normRoom || 'Unassigned',
      room_id: normRoom ? effectiveRoomId : null,
      check_in_date: newCheckIn,
      check_out_date: newCheckOut,
      updated_at: new Date().toISOString(),
    };

    if (updates.payment_mode && updates.pay_cash === undefined && updates.pay_bank === undefined && updates.pay_upi === undefined && updates.pay_card === undefined) {
      const adv = Number(updates.advance_paid !== undefined ? updates.advance_paid : current.advance_paid) || 0;
      const m = updates.payment_mode;
      rawPayload.pay_cash = m === 'Cash' ? adv : 0;
      rawPayload.pay_bank = m === 'Bank' ? adv : 0;
      rawPayload.pay_upi = m === 'UPI' ? adv : 0;
      rawPayload.pay_card = m === 'Card' ? adv : 0;
    }

    const payload = sanitizeReservationPayload(rawPayload);
    delete payload.hotel_id;

    const { data: updated, error: updateErr } = await supabaseServiceRole
      .from('reservations')
      .update(payload)
      .eq('id', reservationId)
      .eq('hotel_id', hotelId)
      .select('*')
      .single();

    if (updateErr) {
      console.error('[RoomAssignmentService] Update error:', {
        code: updateErr.code,
        message: updateErr.message,
        details: updateErr.details,
      });
      if (updateErr.code === '23P01' || updateErr.message?.includes('INVALID_STAY_DATES')) {
        throw { status: 400, code: 'INVALID_STAY_DATES', message: 'Check-out date must be after check-in date.' };
      }
      if (updateErr.code === '23P02' || updateErr.message?.includes('ROOM_ALREADY_BOOKED')) {
        throw { status: 409, code: 'ROOM_ALREADY_BOOKED', message: `Room ${normRoom || 'selected'} is already booked for part of this stay.` };
      }
      if (updateErr.code === '22P02') {
        throw { status: 400, code: 'INVALID_FIELD_FORMAT', message: 'One or more reservation fields have an invalid format.' };
      }
      throw { status: 500, code: 'UPDATE_FAILED', message: 'Failed to update reservation in database.' };
    }

    return updated;
  };

  if (normRoom) {
    return withRoomLock(hotelId, normRoom, performUpdate);
  } else {
    return performUpdate();
  }
};

/**
 * Assigns or reassigns a physical room to a reservation.
 */
export const assignPhysicalRoom = async ({
  hotelId,
  reservationId,
  roomNo,
  roomId = null,
  userId = null,
}) => {
  const norm = normalizePhysicalRoom(roomNo);
  if (!norm) {
    // Setting back to unassigned
    return updateReservationAtomically({
      hotelId,
      reservationId,
      updates: { room_no: 'Unassigned', room_id: null },
      userId,
    });
  }

  // Fetch stay dates
  const { data: res } = await supabaseServiceRole
    .from('reservations')
    .select('check_in_date, check_out_date, status')
    .eq('id', reservationId)
    .eq('hotel_id', hotelId)
    .single();

  if (!res) throw { status: 404, code: 'RESERVATION_NOT_FOUND', message: 'Reservation not found.' };

  // Resolve room_id if not passed
  let resolvedRoomId = roomId;
  if (!resolvedRoomId) {
    const { data: rObj } = await supabaseServiceRole
      .from('rooms')
      .select('id')
      .eq('hotel_id', hotelId)
      .eq('room_no', norm)
      .maybeSingle();
    resolvedRoomId = rObj?.id || null;
  }

  return updateReservationAtomically({
    hotelId,
    reservationId,
    updates: { room_no: norm, room_id: resolvedRoomId },
    userId,
  });
};

/**
 * Extends stay dates atomically with room locking.
 */
export const extendReservationStay = async ({
  hotelId,
  reservationId,
  newCheckOut,
  userId = null,
}) => {
  const cleanOut = String(newCheckOut).slice(0, 10);

  const { data: current } = await supabaseServiceRole
    .from('reservations')
    .select('*')
    .eq('id', reservationId)
    .eq('hotel_id', hotelId)
    .maybeSingle();

  if (!current) throw { status: 404, code: 'RESERVATION_NOT_FOUND', message: 'Reservation not found.' };
  if (cleanOut <= current.check_in_date) {
    throw { status: 400, code: 'INVALID_STAY_DATES', message: 'New check-out date must be after check-in date.' };
  }

  // Calculate new stay duration and recalculate invoice total
  const inD = new Date(current.check_in_date + 'T00:00:00');
  const outD = new Date(cleanOut + 'T00:00:00');
  const newNights = Math.max(1, Math.round((outD - inD) / 86400000));
  const rate = Number(current.rate) || 0;
  const newSubtotal = rate * newNights;
  const discount = Number(current.discount) || 0;
  const netAmount = Math.max(0, newSubtotal - discount);

  let newTaxable = netAmount;
  let newGst = 0;
  let newInvoiceTotal = netAmount;

  if (current.gst_type && current.gst_type !== 'No Scope') {
    const slab = Number(current.gst_slab) || 0;
    if (slab > 0) {
      if (current.gst_type === 'Inclusive') {
        newTaxable = Math.round((netAmount / (1 + slab / 100)) * 100) / 100;
        newGst = Math.round((netAmount - newTaxable) * 100) / 100;
        newInvoiceTotal = netAmount;
      } else {
        newTaxable = netAmount;
        newGst = Math.round((netAmount * (slab / 100)) * 100) / 100;
        newInvoiceTotal = Math.round((newTaxable + newGst) * 100) / 100;
      }
    }
  }

  const updated = await updateReservationAtomically({
    hotelId,
    reservationId,
    updates: {
      check_out_date: cleanOut,
      room_no: current.room_no,
      room_id: current.room_id,
      taxable_amount: newTaxable,
      gst_amount: newGst,
      invoice_total: newInvoiceTotal,
    },
    userId,
  });

  // If in-house, also update room_chart_entries
  if (current.status === 'checked_in') {
    try {
      await supabaseServiceRole
        .from('room_chart_entries')
        .update({
          departure: cleanOut,
          nights: newNights,
          total: newInvoiceTotal,
          updated_at: new Date().toISOString(),
        })
        .eq('hotel_id', hotelId)
        .eq('room_no', current.room_no)
        .is('checked_out_at', null);
    } catch (e) {
      console.warn('[RoomAssignmentService] Room chart sync warning on extend:', e.message);
    }
  }

  return updated;
};

/**
 * Validates check-in for a reservation.
 * Ensures the physical room is assigned and is completely free of conflicting in-house guests.
 */
export const validateAndProcessCheckIn = async ({
  hotelId,
  reservationId,
  userId = null,
}) => {
  const { data: res } = await supabaseServiceRole
    .from('reservations')
    .select('*')
    .eq('id', reservationId)
    .eq('hotel_id', hotelId)
    .maybeSingle();

  if (!res) throw { status: 404, code: 'RESERVATION_NOT_FOUND', message: 'Reservation not found.' };
  if (res.status === 'checked_in') {
    return { success: true, message: 'Reservation is already checked in.', reservation: res };
  }
  if (res.status === 'checked_out' || res.status === 'cancelled') {
    throw { status: 400, code: 'INVALID_STATUS', message: `Cannot check in a ${res.status} reservation.` };
  }

  const norm = normalizePhysicalRoom(res.room_no);
  if (!norm) {
    throw {
      status: 400,
      code: 'UNASSIGNED_ROOM',
      message: 'Please assign a physical room before processing check-in.',
    };
  }

  return withRoomLock(hotelId, norm, async () => {
    // Check if room is available
    const availCheck = await checkRoomAvailability({
      hotelId,
      roomNo: norm,
      checkIn: res.check_in_date,
      checkOut: res.check_out_date,
      excludeReservationId: reservationId,
    });

    if (!availCheck.available) {
      await logBlockedConflict({
        hotelId,
        userId,
        reservationId,
        roomNo: norm,
        operation: 'CHECK_IN_BLOCKED',
        reason: availCheck.message,
      });

      throw {
        status: 409,
        code: availCheck.code,
        message: availCheck.message,
      };
    }

    // Update reservation status to checked_in
    const { data: updated, error } = await supabaseServiceRole
      .from('reservations')
      .update({
        status: 'checked_in',
        updated_at: new Date().toISOString(),
      })
      .eq('id', reservationId)
      .eq('hotel_id', hotelId)
      .select('*')
      .single();

    if (error) throw { status: 500, code: 'CHECK_IN_FAILED', message: 'Failed to update check-in status.' };
    return { success: true, message: 'Check-in successful.', reservation: updated };
  });
};

/**
 * Normalizes text for category matching:
 * Converts dashes/underscores to spaces, strips rate plan suffixes (e.g. -s-ep, -ep),
 * and removes all non-alphanumeric characters.
 */
const simplifyCategoryString = (str) => {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .replace(/[-_]/g, ' ')
    .replace(/\b(s\s*ep|d\s*ep|ep|cp|map|ap)\b/gi, '')
    .replace(/\b(room|rate|plan|standard)\b/gi, ' ')
    .replace(/[^a-z0-9]/g, '');
};

/**
 * Checks if automatic room assignment is enabled for this hotel.
 * Default is ON (true).
 */
export const isAutoAssignEnabled = async (hotelId) => {
  if (!hotelId) return true;
  try {
    const { data } = await supabaseServiceRole
      .from('system_settings')
      .select('value')
      .eq('key', `auto_assign_ota_${hotelId}`)
      .maybeSingle();

    if (data && typeof data.value === 'object' && data.value !== null) {
      return data.value.enabled !== false;
    }
    if (data && typeof data.value === 'boolean') {
      return data.value;
    }
    return true; // Default: ON
  } catch (err) {
    return true; // Default: ON
  }
};

/**
 * Sets automatic room assignment feature flag for this hotel.
 */
export const setAutoAssignEnabled = async (hotelId, enabled) => {
  if (!hotelId) throw new Error('hotelId is required');
  const key = `auto_assign_ota_${hotelId}`;
  const value = { enabled: Boolean(enabled), updated_at: new Date().toISOString() };

  const { data: existing } = await supabaseServiceRole
    .from('system_settings')
    .select('key')
    .eq('key', key)
    .maybeSingle();

  if (existing) {
    await supabaseServiceRole
      .from('system_settings')
      .update({ value, updated_at: new Date().toISOString() })
      .eq('key', key);
  } else {
    await supabaseServiceRole
      .from('system_settings')
      .insert({ key, value, updated_at: new Date().toISOString() });
  }

  return { success: true, hotelId, enabled: Boolean(enabled) };
};

/**
 * Normalizes category names for exact comparison:
 * Lowercase, stripped punctuation, common separators, and rate plan suffixes.
 */
export const normalizeCategoryToken = (str) => {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .replace(/[-_/\\.,|]/g, ' ')
    .replace(/\b(s\s*ep|d\s*ep|t\s*ep|q\s*ep|p\s*ep|ep|cp|map|ap)\b/gi, '')
    .replace(/\b(room|rate|plan|standard)\b/gi, ' ')
    .replace(/\s+/g, '')
    .trim();
};

/**
 * Authoritative room category resolution hierarchy for OTA reservations:
 * 
 * Level 1 — Existing explicit mapping (channel_room_mappings)
 * Level 2 — Existing channel mapping metadata (channel_rate_mappings, multi-room sibling inheritance, channel baseline)
 * Level 3 — Exact normalized category match
 * Level 4 — Known safe aliases (unambiguous, never crossing between Suite / Deluxe / Fourbed)
 */
export const resolveHotelRoomCategory = async (hotelId, {
  roomCode,
  roomName,
  ratePlan,
  reservationId = null,
  reservation = null,
}) => {
  if (!hotelId) return null;
  const supabase = supabaseServiceRole;

  const rawCandidates = [roomCode, ratePlan, roomName].filter(Boolean).map(s => String(s).trim());

  // Batch fetch & tenant-cache channel mappings and room categories (TTL 5 mins, fail-open)
  const [roomMappings, rateMappings, categories] = await Promise.all([
    wrapTenant(hotelId, 'channel_mappings', 'rooms', async () => {
      const { data } = await supabase
        .from('channel_room_mappings')
        .select('room_category_id, external_room_code')
        .eq('hotel_id', hotelId);
      return data || [];
    }, { ttlSeconds: 300 }),
    wrapTenant(hotelId, 'channel_mappings', 'rates', async () => {
      const { data } = await supabase
        .from('channel_rate_mappings')
        .select('room_category_id, external_room_code, external_rate_plan_code')
        .eq('hotel_id', hotelId);
      return data || [];
    }, { ttlSeconds: 300 }),
    wrapTenant(hotelId, 'metadata', 'room_categories', async () => {
      const { data } = await supabase
        .from('room_categories')
        .select('id, name, is_active')
        .eq('hotel_id', hotelId);
      return data || [];
    }, { ttlSeconds: 300 }),
  ]);

  const catMap = new Map((categories || []).map(c => [c.id, c.name]));

  // LEVEL 1 — Existing explicit mapping in channel_room_mappings
  for (const term of rawCandidates) {
    if (!term || term.toLowerCase() === 'ota') continue;
    const strippedTerm = term.replace(/[-_](s|d|t|q|p)?(ep|cp|map|ap)$/i, '');
    const searchTerms = [term.toLowerCase(), strippedTerm.toLowerCase()];

    for (const st of searchTerms) {
      const mapping = (roomMappings || []).find(m => (m.external_room_code || '').trim().toLowerCase() === st);
      if (mapping && mapping.room_category_id && catMap.has(mapping.room_category_id)) {
        return {
          categoryId: mapping.room_category_id,
          categoryName: catMap.get(mapping.room_category_id),
          source: 'channel_room_mapping',
        };
      }
    }
  }

  // LEVEL 2 — Existing channel mapping metadata & Multi-room sibling inheritance
  // 2a. Check channel_rate_mappings
  for (const term of rawCandidates) {
    if (!term || term.toLowerCase() === 'ota') continue;
    const strippedTerm = term.replace(/[-_](s|d|t|q|p)?(ep|cp|map|ap)$/i, '');
    const tLow = term.toLowerCase();
    const stLow = strippedTerm.toLowerCase();

    const rateMapping = (rateMappings || []).find(rm => {
      const codeLow = (rm.external_room_code || '').toLowerCase();
      const planLow = (rm.external_rate_plan_code || '').toLowerCase();
      return (
        codeLow.includes(tLow) ||
        planLow.includes(tLow) ||
        codeLow.includes(stLow) ||
        planLow.includes(stLow)
      );
    });

    if (rateMapping && rateMapping.room_category_id && catMap.has(rateMapping.room_category_id)) {
      return {
        categoryId: rateMapping.room_category_id,
        categoryName: catMap.get(rateMapping.room_category_id),
        source: 'channel_rate_mapping',
      };
    }
  }

  // 2b. Multi-room Sibling Inheritance:
  // When multiple rooms are booked under the same OTA booking ID (e.g. Manish Sharma Room 1 & Room 2),
  // if a sibling room has already been assigned a physical room, its room category is authoritative.
  let targetRes = reservation;
  if (!targetRes && reservationId) {
    const { data: resObj } = await supabase
      .from('reservations')
      .select('id, internal_note, remarks, source_name, hotel_id')
      .eq('id', reservationId)
      .maybeSingle();
    targetRes = resObj;
  }

  if (targetRes) {
    const noteText = `${targetRes.internal_note || ''} ${targetRes.remarks || ''}`;
    const otaMatch = noteText.match(/\[(?:OTA_BOOKING_ID|AIOSELL_BOOKING_ID):\s*([^\]]+)\]/i);
    if (otaMatch && otaMatch[1]) {
      const extBookingId = otaMatch[1].trim();
      const marker = `[OTA_BOOKING_ID: ${extBookingId}]`;
      const legacy = `[AIOSELL_BOOKING_ID: ${extBookingId}]`;

      const { data: siblings } = await supabase
        .from('reservations')
        .select('id, room_id, room_no, rate_plan')
        .eq('hotel_id', hotelId)
        .neq('id', targetRes.id)
        .or(`internal_note.ilike.%${marker}%,internal_note.ilike.%${legacy}%,remarks.ilike.%${marker}%,remarks.ilike.%${legacy}%`);

      if (siblings && siblings.length > 0) {
        const siblingWithRoom = siblings.find(s => s.room_id && s.room_no && s.room_no !== 'Unassigned' && s.room_no !== 'TBD');
        if (siblingWithRoom) {
          const { data: roomObj } = await supabase
            .from('rooms')
            .select('category_id, room_categories(id, name)')
            .eq('id', siblingWithRoom.room_id)
            .maybeSingle();

          if (roomObj && roomObj.room_categories) {
            return {
              categoryId: roomObj.category_id,
              categoryName: roomObj.room_categories.name,
              source: 'sibling_booking_inheritance',
            };
          }
        }
      }
    }
  }

  // 2c. Channel Baseline:
  // If the reservation comes from a known channel (e.g. travelguru) and other reservations from that channel
  // consistently map to an authoritative category in this hotel
  if (targetRes?.source_name) {
    const channelName = String(targetRes.source_name).toLowerCase().trim();
    if (channelName === 'travelguru') {
      const { data: channelReservations } = await supabase
        .from('reservations')
        .select('room_id')
        .eq('hotel_id', hotelId)
        .ilike('source_name', 'travelguru')
        .not('room_id', 'is', null)
        .limit(10);

      if (channelReservations && channelReservations.length > 0) {
        const roomIds = channelReservations.map(r => r.room_id).filter(Boolean);
        const { data: mappedRooms } = await supabase
          .from('rooms')
          .select('category_id, room_categories(id, name)')
          .in('id', roomIds);

        const categoryCounts = new Map();
        for (const mr of (mappedRooms || [])) {
          if (mr.category_id && mr.room_categories?.name) {
            categoryCounts.set(mr.category_id, {
              id: mr.category_id,
              name: mr.room_categories.name,
              count: (categoryCounts.get(mr.category_id)?.count || 0) + 1,
            });
          }
        }

        if (categoryCounts.size === 1) {
          const only = Array.from(categoryCounts.values())[0];
          return { categoryId: only.id, categoryName: only.name, source: 'channel_baseline_mapping' };
        }
      }
    }
  }

  if (!categories || categories.length === 0) {
    return null;
  }

  const activeCats = categories.filter(c => c.is_active !== false);

  // LEVEL 3 — Exact normalized category match
  for (const term of rawCandidates) {
    if (!term || term.toLowerCase() === 'ota') continue;
    const normTerm = normalizeCategoryToken(term);
    if (!normTerm) continue;

    const exact = activeCats.find(c => normalizeCategoryToken(c.name) === normTerm);
    if (exact) {
      return { categoryId: exact.id, categoryName: exact.name, source: 'exact_normalized' };
    }
  }

  // LEVEL 4 — Known safe aliases (unambiguous, never crossing between Suite / Deluxe / Fourbed)
  for (const term of rawCandidates) {
    if (!term || term.toLowerCase() === 'ota') continue;
    const norm = normalizeCategoryToken(term);

    // Deluxe AC safe alias
    if (norm.includes('deluxe') && !norm.includes('suite') && !norm.includes('four') && !norm.includes('4')) {
      const match = activeCats.find(c => normalizeCategoryToken(c.name).includes('deluxe'));
      if (match) return { categoryId: match.id, categoryName: match.name, source: 'safe_alias_deluxe' };
    }

    // Fourbed AC safe alias
    if ((norm.includes('fourbed') || norm.includes('four') || norm.includes('4bed') || norm.includes('4')) && !norm.includes('suite')) {
      const match = activeCats.find(c => normalizeCategoryToken(c.name).includes('fourbed'));
      if (match) return { categoryId: match.id, categoryName: match.name, source: 'safe_alias_fourbed' };
    }

    // Suite Room AC safe alias
    if (norm.includes('suite') && !norm.includes('deluxe') && !norm.includes('four') && !norm.includes('4')) {
      const match = activeCats.find(c => normalizeCategoryToken(c.name).includes('suite'));
      if (match) return { categoryId: match.id, categoryName: match.name, source: 'safe_alias_suite' };
    }
  }

  return null;
};

/**
 * Removes any [UNASSIGNED_REASON: ...] tag from an internal note string.
 */
export const stripUnassignedReason = (note) => {
  if (!note) return '';
  return String(note).replace(/\[UNASSIGNED_REASON:\s*[^\]]+\]/gi, '').trim();
};

/**
 * Appends or updates a [UNASSIGNED_REASON: <reason>] tag in an internal note.
 */
export const setUnassignedReason = (note, reason) => {
  const clean = stripUnassignedReason(note);
  const tag = `[UNASSIGNED_REASON: ${reason}]`;
  return clean ? `${clean}\n${tag}` : tag;
};

/**
 * Automatically assigns an eligible physical room to a reservation based on:
 * - Hotel setting (Automatic Room Assignment ON/OFF)
 * - Mapped room category
 * - Stay dates (check-in inclusive, check-out exclusive)
 * - Room status (active, not blocked, not under maintenance)
 * - Non-conflicting reservation / in-house stay
 * - Deterministic ordering: prefer vacant rooms, then room_no ascending
 * - Concurrency safety: atomic execution inside withRoomLock
 */
export const autoAssignPhysicalRoom = async ({
  hotelId,
  reservationId,
  preferredRoomNo = null,
  userId = null,
  dryRun = false,
  excludeRoomIds = [],
}) => {
  if (!hotelId || !reservationId) {
    throw { status: 400, code: 'MISSING_PARAMS', message: 'hotelId and reservationId are required.' };
  }

  const supabase = supabaseServiceRole;

  // 1. Check Hotel Setting
  const enabled = await isAutoAssignEnabled(hotelId);
  if (!enabled) {
    return {
      success: false,
      reason: 'AUTO_ASSIGN_DISABLED',
      message: 'Automatic room assignment is disabled in hotel settings.',
    };
  }

  // 2. Fetch reservation
  const { data: reservation, error: fetchErr } = await supabase
    .from('reservations')
    .select('*')
    .eq('id', reservationId)
    .eq('hotel_id', hotelId)
    .maybeSingle();

  if (fetchErr || !reservation) {
    throw { status: 404, code: 'RESERVATION_NOT_FOUND', message: 'Reservation not found.' };
  }

  if (reservation.status === 'cancelled' || reservation.status === 'checked_out') {
    return {
      success: false,
      reason: 'INVALID_STATUS',
      message: `Cannot assign room to a ${reservation.status} reservation.`,
    };
  }

  const checkIn = String(reservation.check_in_date).slice(0, 10);
  const checkOut = String(reservation.check_out_date).slice(0, 10);

  // 3. Resolve room category
  let category = await resolveHotelRoomCategory(hotelId, {
    roomCode: reservation.rate_plan,
    ratePlan: reservation.rate_plan,
    roomName: reservation.rate_plan,
    reservationId,
    reservation,
  });

  // If still not resolved, check channel_ota_reservations
  if (!category) {
    const { data: otaRow } = await supabase
      .from('channel_ota_reservations')
      .select('room_category, rate_plan')
      .eq('hotel_id', hotelId)
      .eq('reservation_id', reservationId)
      .maybeSingle();

    if (otaRow) {
      category = await resolveHotelRoomCategory(hotelId, {
        roomCode: otaRow.room_category,
        ratePlan: otaRow.rate_plan,
        reservationId,
        reservation,
      });
    }
  }

  // If room category could not be resolved reliably
  if (!category) {
    if (!dryRun) {
      const updatedNote = setUnassignedReason(reservation.internal_note, 'ROOM_CATEGORY_NOT_MAPPED');
      await supabase
        .from('reservations')
        .update({
          room_no: 'Unassigned',
          room_id: null,
          internal_note: updatedNote,
          updated_at: new Date().toISOString(),
        })
        .eq('id', reservationId);
    }

    console.warn(`[AUTO_ASSIGN] Reservation ${reservationId} unassigned: ROOM_CATEGORY_NOT_MAPPED`);
    return {
      success: false,
      reason: 'ROOM_CATEGORY_NOT_MAPPED',
      message: 'Room category mapping required. Could not map to a Hotel Mantri room category.',
    };
  }

  // 4. Check if existing room assignment is already valid and conflict-free
  const currentNorm = normalizePhysicalRoom(reservation.room_no);
  if (currentNorm) {
    // Check if the current room belongs to the target category
    const { data: curRoomObj } = await supabase
      .from('rooms')
      .select('id, room_no, category_id, is_active, room_status')
      .eq('hotel_id', hotelId)
      .eq('room_no', currentNorm)
      .maybeSingle();

    if (
      curRoomObj &&
      curRoomObj.is_active !== false &&
      curRoomObj.category_id === category.categoryId
    ) {
      const avail = await checkRoomAvailability({
        hotelId,
        roomNo: currentNorm,
        checkIn,
        checkOut,
        excludeReservationId: reservationId,
      });

      if (avail.available) {
        // Current room is already valid and conflict-free: KEEP IT!
        if (!dryRun) {
          const cleanedNote = stripUnassignedReason(reservation.internal_note);
          await supabase
            .from('reservations')
            .update({
              room_no: currentNorm,
              room_id: curRoomObj.id,
              internal_note: cleanedNote,
              updated_at: new Date().toISOString(),
            })
            .eq('id', reservationId);
        }

        console.log(`[AUTO_ASSIGN] Reservation ${reservationId}: kept existing valid room ${currentNorm}`);
        return {
          success: true,
          roomNo: currentNorm,
          roomId: curRoomObj.id,
          categoryName: category.categoryName,
          keptExisting: true,
          message: `Existing room ${currentNorm} is valid and conflict-free.`,
        };
      }
    }
  }

  // 5. Query all active physical rooms in the mapped category
  const { data: candidateRooms, error: roomsErr } = await supabase
    .from('rooms')
    .select('id, room_no, category_id, floor, room_status, housekeeping_status, is_active')
    .eq('hotel_id', hotelId)
    .eq('category_id', category.categoryId)
    .eq('is_active', true)
    .order('room_no', { ascending: true });

  if (roomsErr || !candidateRooms || candidateRooms.length === 0) {
    if (!dryRun) {
      const updatedNote = setUnassignedReason(reservation.internal_note, 'NO_ELIGIBLE_ROOM');
      await supabase
        .from('reservations')
        .update({
          room_no: 'Unassigned',
          room_id: null,
          internal_note: updatedNote,
          updated_at: new Date().toISOString(),
        })
        .eq('id', reservationId);
    }

    console.warn(`[AUTO_ASSIGN] Reservation ${reservationId}: NO_ELIGIBLE_ROOM for category ${category.categoryName}`);
    return {
      success: false,
      reason: 'NO_ELIGIBLE_ROOM',
      message: `No active physical rooms configured for category ${category.categoryName}.`,
    };
  }

  // Filter out rooms with explicit non-assignable statuses or already assigned in current multi-room batch
  const nonAssignableStatuses = new Set(['blocked', 'maintenance', 'out of service', 'out of order', 'outoforder']);
  const excludeSet = new Set((excludeRoomIds || []).map(String));
  const eligibleRooms = candidateRooms.filter(
    r => !excludeSet.has(String(r.id)) &&
         !nonAssignableStatuses.has(String(r.room_status || '').toLowerCase()) &&
         !nonAssignableStatuses.has(String(r.housekeeping_status || '').toLowerCase())
  );

  if (eligibleRooms.length === 0) {
    if (!dryRun) {
      const updatedNote = setUnassignedReason(reservation.internal_note, 'ROOM_BLOCKED');
      await supabase
        .from('reservations')
        .update({
          room_no: 'Unassigned',
          room_id: null,
          internal_note: updatedNote,
          updated_at: new Date().toISOString(),
        })
        .eq('id', reservationId);
    }

    return {
      success: false,
      reason: 'ROOM_BLOCKED',
      message: `All physical rooms in ${category.categoryName} are currently blocked or under maintenance.`,
    };
  }

  // 6. Deterministic ordering:
  // - Prefer preferredRoomNo if eligible
  // - Prefer vacant rooms (room_status === 'Vacant' or housekeeping_status === 'Vacant Clean')
  // - Deterministic tie-breaker: room_no ascending numerically
  const sortedCandidates = [...eligibleRooms].sort((a, b) => {
    if (preferredRoomNo) {
      if (a.room_no.toLowerCase() === preferredRoomNo.toLowerCase()) return -1;
      if (b.room_no.toLowerCase() === preferredRoomNo.toLowerCase()) return 1;
    }

    const aVacant = String(a.room_status || '').toLowerCase() === 'vacant' || String(a.housekeeping_status || '').toLowerCase() === 'vacant clean';
    const bVacant = String(b.room_status || '').toLowerCase() === 'vacant' || String(b.housekeeping_status || '').toLowerCase() === 'vacant clean';
    if (aVacant && !bVacant) return -1;
    if (!aVacant && bVacant) return 1;

    // Room number numerical or lexicographical sort
    const numA = parseInt(a.room_no, 10);
    const numB = parseInt(b.room_no, 10);
    if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
    return a.room_no.localeCompare(b.room_no);
  });

  // 7. Concurrency-Safe Transactional Check & Acquire using withRoomLock
  let assignedRoom = null;

  for (const candidate of sortedCandidates) {
    const acquireResult = await withRoomLock(hotelId, candidate.room_no, async () => {
      // Re-check room availability inside the mutex lock
      const availCheck = await checkRoomAvailability({
        hotelId,
        roomNo: candidate.room_no,
        checkIn,
        checkOut,
        excludeReservationId: reservationId,
      });

      if (!availCheck.available) {
        return null;
      }

      if (dryRun) {
        return { roomNo: candidate.room_no, roomId: candidate.id, dryRun: true };
      }

      // Commit the room assignment atomically
      const cleanedNote = stripUnassignedReason(reservation.internal_note);
      const { data: updated, error: updateErr } = await supabase
        .from('reservations')
        .update({
          room_no: candidate.room_no,
          room_id: candidate.id,
          internal_note: cleanedNote,
          updated_at: new Date().toISOString(),
        })
        .eq('id', reservationId)
        .select('*')
        .single();

      if (updateErr) {
        console.error(`[AUTO_ASSIGN] Error updating reservation ${reservationId}:`, updateErr);
        return null;
      }

      return { roomNo: candidate.room_no, roomId: candidate.id, updated };
    });

    if (acquireResult) {
      assignedRoom = acquireResult;
      break;
    }
  }

  // 8. Result reporting
  if (assignedRoom) {
    console.log(
      `[AUTO_ASSIGN_SUCCESS] OTA reservation: ${reservationId} | Category: ${category.categoryName} | Stay: ${checkIn} -> ${checkOut} | Assigned Room: ${assignedRoom.roomNo}`
    );
    return {
      success: true,
      roomNo: assignedRoom.roomNo,
      roomId: assignedRoom.roomId,
      categoryName: category.categoryName,
      message: `Assigned room ${assignedRoom.roomNo} successfully.`,
    };
  }

  // 9. If no eligible room could be assigned for the full stay
  if (!dryRun) {
    const updatedNote = setUnassignedReason(reservation.internal_note, 'NO_ROOM_FOR_FULL_STAY');
    await supabase
      .from('reservations')
      .update({
        room_no: 'Unassigned',
        room_id: null,
        internal_note: updatedNote,
        updated_at: new Date().toISOString(),
      })
      .eq('id', reservationId);
  }

  console.warn(
    `[AUTO_ASSIGN_FAILED] OTA reservation: ${reservationId} | Category: ${category.categoryName} | Stay: ${checkIn} -> ${checkOut} | Result: NO_ROOM_FOR_FULL_STAY`
  );

  return {
    success: false,
    reason: 'NO_ROOM_FOR_FULL_STAY',
    message: `No available physical rooms in category ${category.categoryName} for stay ${checkIn} to ${checkOut}.`,
  };
};

/**
 * Automatically processes and allocates physical rooms for all pending unassigned OTA reservations in a hotel.
 * Authoritative backend reconciliation service.
 */
export const processPendingRoomAllocations = async (hotelId) => {
  if (!hotelId) return { total: 0, assignedCount: 0, unassignedCount: 0, results: [] };
  const supabase = supabaseServiceRole;

  const { data: unassigned, error } = await supabase
    .from('reservations')
    .select('id, guest_name, check_in_date, check_out_date, status, rate_plan, room_no, room_id, source_name, source_category, internal_note')
    .eq('hotel_id', hotelId)
    .in('status', ['confirmed', 'checked_in'])
    .or('room_no.eq.Unassigned,room_no.eq.TBD,room_no.is.null,room_id.is.null')
    .order('check_in_date', { ascending: true });

  if (error || !unassigned || unassigned.length === 0) {
    return { total: 0, assignedCount: 0, unassignedCount: 0, results: [] };
  }

  const results = [];
  let assignedCount = 0;
  let unassignedCount = 0;

  for (const res of unassigned) {
    try {
      const outcome = await autoAssignPhysicalRoom({
        hotelId,
        reservationId: res.id,
      });

      if (outcome.success) {
        assignedCount++;
        results.push({
          id: res.id,
          guestName: res.guest_name,
          source: res.source_name,
          status: 'assigned',
          roomNo: outcome.roomNo,
          category: outcome.categoryName,
        });
      } else {
        unassignedCount++;
        results.push({
          id: res.id,
          guestName: res.guest_name,
          source: res.source_name,
          status: 'unassigned',
          reason: outcome.reason,
          message: outcome.message,
        });
      }
    } catch (err) {
      unassignedCount++;
      results.push({
        id: res.id,
        guestName: res.guest_name,
        source: res.source_name,
        status: 'unassigned',
        reason: 'ALLOCATION_ERROR',
        message: err.message,
      });
    }
  }

  return {
    total: unassigned.length,
    assignedCount,
    unassignedCount,
    results,
  };
};

export const batchAutoAssignReservations = processPendingRoomAllocations;
export const findAvailablePhysicalRoom = findAvailablePhysicalRoomForCategory;
export { findAvailablePhysicalRoomForCategory, getCategoryPhysicalRoomAvailability };

export default {
  upsertGuestMaster,
  createReservationsAtomically,
  updateReservationAtomically,
  assignPhysicalRoom,
  extendReservationStay,
  validateAndProcessCheckIn,
  isAutoAssignEnabled,
  setAutoAssignEnabled,
  resolveHotelRoomCategory,
  autoAssignPhysicalRoom,
  batchAutoAssignReservations,
  findAvailablePhysicalRoom,
  findAvailablePhysicalRoomForCategory,
  getCategoryPhysicalRoomAvailability,
};

