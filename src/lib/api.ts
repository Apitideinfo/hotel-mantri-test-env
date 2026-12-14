import { supabase, isPlaceholderSupabase } from './supabase';

import type {
  HotelSettings, DailyReport, DailyReportInput, RoomChartEntry, RoomChartEntryInput,
  OtherDailyEntries, OtherDailyEntriesInput, CompanySource, SourceCategory, DerivedReport,
  RoomCategory, Room, RoomInput, PayMode, MealPlan, GstType, GstSlab,
} from './types';
import type { ExtraPersonChargesMap } from './extraPerson';
import { normalizePayMode } from './types';
import type { Reservation } from './types-reservations';
import { calcCashClosing, toNum, buildDerivedReport, aggregateRoomChart, buildMtdYtdFromDaily, buildCashFlow, calcTotalRevenue, aggregateDerived, getTodayLocal, calcStayNights, isStayOccupiedOnDate, addDays, reconcilePeriodFinances, daysInMonth, ytdDays } from './calc';
import { reconcilePaymentLedger, type PaymentTransaction } from './financialLedger';

import { getExpenseEntriesForDate, getExpenseEntriesForDateRange, getRevenueEntriesForDate, getRevenueEntriesForDateRange } from './api-finance';
import type { ExpenseEntry, RevenueEntry } from './types-finance';
import { classifyCompanyUnified } from './sourceClassification';

// The current user's hotel_id, set by the auth provider BEFORE any screen renders.
// Starts as null — no fallback to any hardcoded hotel. Screens are gated on
// profileLoaded so getCurrentHotelId() is never called before this is set.
let _currentHotelId: string | null = null;

export const setCurrentHotelId = (id: string | null) => {
  _currentHotelId = id;
};

export const getCurrentHotelId = (): string => {
  if (_currentHotelId) return _currentHotelId;

  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const stored = localStorage.getItem('hotel_mantri_selected_hotel_id');
      if (stored) {
        _currentHotelId = stored;
        return stored;
      }
    } catch {}
  }

  throw new Error('Hotel context is not initialized. Please ensure an active hotel is selected or assigned.');
};


import { queryClient, queryKeys, invalidateHotelSettings, invalidateCompanySources, invalidateRoomInventory, invalidateOperationalData } from './queryClient';

// Safe in-memory configuration cache for static reference data (backed by TanStack Query)
export const invalidateCompanySourcesCache = (hotelId?: string) => {
  const targetId = hotelId || _currentHotelId;
  if (targetId) invalidateCompanySources(targetId);
  else queryClient.invalidateQueries({ queryKey: ['hotel'] });
};

export const invalidateSettingsCache = (hotelId?: string) => {
  const targetId = hotelId || _currentHotelId;
  if (targetId) invalidateHotelSettings(targetId);
  else queryClient.invalidateQueries({ queryKey: ['hotel'] });
};

export const getSettings = async (forceRefresh = false): Promise<HotelSettings> => {
  const hotelId = getCurrentHotelId();
  if (forceRefresh) {
    await queryClient.invalidateQueries({ queryKey: queryKeys.hotelSettings(hotelId) });
  }

  return queryClient.fetchQuery({
    queryKey: queryKeys.hotelSettings(hotelId),
    queryFn: async () => {
      try {
        const { data, error } = await supabase
          .from('hotel_settings')
          .select('*')
          .eq('id', hotelId)
          .maybeSingle();
        if (data) {
          return data as HotelSettings;
        }

        const { data: hotelData } = await supabase
          .from('hotels')
          .select('hotel_name, total_rooms')
          .eq('id', hotelId)
          .maybeSingle();
        const hotelName = (hotelData as { hotel_name: string } | null)?.hotel_name ?? 'Hotel';
        const totalRooms = (hotelData as { total_rooms: number } | null)?.total_rooms ?? 20;

        const { data: created } = await supabase
          .from('hotel_settings')
          .upsert({
            id: hotelId,
            hotel_name: hotelName,
            total_rooms: totalRooms,
          })
          .select('*')
          .maybeSingle();
        if (created) {
          return created as HotelSettings;
        }
        return {
          id: hotelId,
          hotel_name: hotelName,
          total_rooms: totalRooms,
          opening_cash_balance: 0,
          financial_year: new Date().getFullYear(),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        } as unknown as HotelSettings;
      } catch {
        return {
          id: hotelId,
          hotel_name: 'Hotel',
          total_rooms: 20,
          opening_cash_balance: 0,
          financial_year: new Date().getFullYear(),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        } as unknown as HotelSettings;
      }
    },
    staleTime: 5 * 60_000, // 5 minutes
  });
};

export const updateSettings = async (patch: Partial<HotelSettings>): Promise<HotelSettings> => {
  const hotelId = getCurrentHotelId();
  const { data, error } = await supabase
    .from('hotel_settings')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', hotelId)
    .select('*')
    .single();
  if (error) throw error;
  invalidateSettingsCache(hotelId);
  return data as HotelSettings;
};

// ---- Company sources ----

export const getCompanySources = async (forceRefresh = false): Promise<CompanySource[]> => {
  const hotelId = getCurrentHotelId();
  if (forceRefresh) {
    await queryClient.invalidateQueries({ queryKey: queryKeys.companySources(hotelId) });
  }

  return queryClient.fetchQuery({
    queryKey: queryKeys.companySources(hotelId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from('company_sources')
        .select('*')
        .eq('hotel_id', hotelId)
        .order('name', { ascending: true });
      if (error) throw error;
      return (data as CompanySource[]) ?? [];
    },
    staleTime: 5 * 60_000, // 5 minutes
  });
};

export const upsertCompanySource = async (
  name: string, sourceCategory: SourceCategory, id?: string
): Promise<CompanySource> => {
  const hotelId = getCurrentHotelId();
  if (id) {
    // Update existing row by id (rename or category change)
    const { data, error } = await supabase
      .from('company_sources')
      .update({ name: name.trim(), source_category: sourceCategory })
      .eq('id', id)
      .select('*')
      .single();
    if (error) throw error;
    invalidateCompanySourcesCache(hotelId);
    return data as CompanySource;
  }
  const { data, error } = await supabase
    .from('company_sources')
    .upsert({ hotel_id: hotelId, name: name.trim(), source_category: sourceCategory })
    .select('*')
    .single();
  if (error) throw error;
  invalidateCompanySourcesCache(hotelId);
  return data as CompanySource;
};

export const deleteCompanySource = async (id: string): Promise<void> => {
  const hotelId = getCurrentHotelId();
  const { error } = await supabase.from('company_sources').delete().eq('id', id);
  if (error) throw error;
  invalidateCompanySourcesCache(hotelId);
};

// ---- Room categories ----

export const getRoomCategories = async (hotelId?: string, onlyActive: boolean = false): Promise<RoomCategory[]> => {
  const targetHotelId = hotelId || getCurrentHotelId();
  return queryClient.fetchQuery({
    queryKey: ['hotel', targetHotelId, 'categories', { onlyActive }],
    queryFn: async () => {
      try {
        let query = supabase
          .from('room_categories')
          .select('*')
          .eq('hotel_id', targetHotelId)
          .order('sort_order', { ascending: true });
        if (onlyActive) {
          query = query.eq('is_active', true);
        }
        const { data, error } = await query;
        if (!error && data) return data as RoomCategory[];
        if (error) console.warn('Error fetching room categories:', error.message);
      } catch (err: any) {
        console.warn('Failed to load room categories:', err?.message || err);
      }
      return [];
    },
    staleTime: 5 * 60_000,
  });
};

export const upsertRoomCategory = async (
  name: string, id?: string,
  defaults?: {
    default_tariff?: number;
    extra_bed_charge?: number;
    extra_person_charges?: ExtraPersonChargesMap;
    is_active?: boolean;
  }
): Promise<RoomCategory> => {
  const hotelId = getCurrentHotelId();
  const isMissingColError = (err: any) =>
    typeof err?.message === 'string' &&
    err.message.includes('extra_person_charges') &&
    (err.message.includes('schema cache') || err.message.includes('column'));

  if (id) {
    const patch: Record<string, unknown> = { name: name.trim() };
    if (defaults?.default_tariff !== undefined) patch.default_tariff = defaults.default_tariff;
    if (defaults?.extra_bed_charge !== undefined) patch.extra_bed_charge = defaults.extra_bed_charge;
    if (defaults?.extra_person_charges !== undefined) patch.extra_person_charges = defaults.extra_person_charges;
    if (defaults?.is_active !== undefined) patch.is_active = defaults.is_active;
    let { data, error } = await supabase
      .from('room_categories')
      .update(patch)
      .eq('id', id)
      .select('*')
      .single();
    if (error && isMissingColError(error)) {
      const { extra_person_charges: _omitted, ...fallbackPatch } = patch;
      const retry = await supabase
        .from('room_categories')
        .update(fallbackPatch)
        .eq('id', id)
        .select('*')
        .single();
      data = retry.data;
      error = retry.error;
    }
    if (error) throw error;
    await invalidateRoomInventory(hotelId);
    return data as RoomCategory;
  }
  const { data: existing } = await supabase
    .from('room_categories')
    .select('sort_order')
    .eq('hotel_id', hotelId)
    .order('sort_order', { ascending: false })
    .limit(1)
    .maybeSingle();
  const nextOrder = existing ? (existing as { sort_order: number }).sort_order + 1 : 1;
  const insertPayload: Record<string, unknown> = {
    hotel_id: hotelId,
    name: name.trim(),
    sort_order: nextOrder,
    default_tariff: defaults?.default_tariff ?? 0,
    extra_bed_charge: defaults?.extra_bed_charge ?? 0,
    extra_person_charges: defaults?.extra_person_charges ?? {},
    is_active: defaults?.is_active ?? true,
  };
  let { data, error } = await supabase
    .from('room_categories')
    .insert(insertPayload)
    .select('*')
    .single();
  if (error && isMissingColError(error)) {
    const { extra_person_charges: _omitted, ...fallbackPayload } = insertPayload;
    const retry = await supabase
      .from('room_categories')
      .insert(fallbackPayload)
      .select('*')
      .single();
    data = retry.data;
    error = retry.error;
  }
  if (error) throw error;
  await invalidateRoomInventory(hotelId);
  return data as RoomCategory;
};

export const toggleRoomCategoryStatus = async (id: string, isActive: boolean): Promise<RoomCategory> => {
  const hotelId = getCurrentHotelId();
  const { data, error } = await supabase
    .from('room_categories')
    .update({ is_active: isActive })
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;
  await invalidateRoomInventory(hotelId);
  return data as RoomCategory;
};

export const deleteRoomCategory = async (id: string): Promise<{ softDeleted: boolean }> => {
  const hotelId = getCurrentHotelId();
  // Check if any rooms use this category
  const { count: roomCount } = await supabase
    .from('rooms')
    .select('id', { count: 'exact', head: true })
    .eq('category_id', id);

  if (roomCount && roomCount > 0) {
    // Soft delete to protect room assignments, audit records and historical integrity
    const { error } = await supabase
      .from('room_categories')
      .update({ is_active: false })
      .eq('id', id);
    if (error) throw error;
    await invalidateRoomInventory(hotelId);
    return { softDeleted: true };
  }

  // Safe to attempt hard delete if no rooms are linked
  const { error } = await supabase.from('room_categories').delete().eq('id', id);
  if (error) {
    // Fallback to soft delete if constrained by historical restrictions or reservations
    const { error: softErr } = await supabase
      .from('room_categories')
      .update({ is_active: false })
      .eq('id', id);
    if (softErr) throw error;
    await invalidateRoomInventory(hotelId);
    return { softDeleted: true };
  }
  await invalidateRoomInventory(hotelId);
  return { softDeleted: false };
};

export const reorderRoomCategories = async (
  ids: string[]
): Promise<void> => {
  const hotelId = getCurrentHotelId();
  const updates = ids.map((id, idx) =>
    supabase.from('room_categories').update({ sort_order: idx + 1 }).eq('id', id)
  );
  const results = await Promise.all(updates);
  const failed = results.find((r) => r.error);
  if (failed?.error) throw failed.error;
  await invalidateRoomInventory(hotelId);
};

// ---- Rooms (Property Master inventory) ----

export const getRooms = async (hotelId?: string): Promise<Room[]> => {
  const targetHotelId = hotelId || getCurrentHotelId();
  return queryClient.fetchQuery({
    queryKey: queryKeys.rooms(targetHotelId),
    queryFn: async () => {
      try {
        const { data, error } = await supabase
          .from('rooms')
          .select('*')
          .eq('hotel_id', targetHotelId)
          .order('sort_order', { ascending: true });
        if (!error && data) return data as Room[];
        if (error) console.warn('Error fetching rooms:', error.message);
      } catch (err: any) {
        console.warn('Failed to load rooms:', err?.message || err);
      }
      return [];
    },
    staleTime: 5 * 60_000,
  });
};

export const saveRoom = async (input: RoomInput, id?: string): Promise<Room> => {
  const hotelId = getCurrentHotelId();
  const payload = { ...input, hotel_id: hotelId };
  if (id) {
    const { data, error } = await supabase
      .from('rooms')
      .update(payload)
      .eq('id', id)
      .select('*')
      .single();
    if (error) throw error;
    await invalidateRoomInventory(hotelId);
    return data as Room;
  }
  const { data, error } = await supabase
    .from('rooms')
    .insert(payload)
    .select('*')
    .single();
  if (error) throw error;
  await invalidateRoomInventory(hotelId);
  return data as Room;
};

export const deleteRoom = async (id: string): Promise<void> => {
  const hotelId = getCurrentHotelId();
  const { error } = await supabase.from('rooms').delete().eq('id', id);
  if (error) throw error;
  await invalidateRoomInventory(hotelId);
};

export const bulkInsertRooms = async (rooms: RoomInput[]): Promise<Room[]> => {
  const hotelId = getCurrentHotelId();
  const payload = rooms.map((r) => ({ ...r, hotel_id: hotelId }));
  const { data, error } = await supabase
    .from('rooms')
    .insert(payload)
    .select('*');
  if (error) throw error;
  await invalidateRoomInventory(hotelId);
  return (data as Room[]) ?? [];
};

// Upload hotel logo to Supabase Storage and return the public URL.
export const uploadHotelLogo = async (file: File): Promise<string> => {
  const ext = file.name.split('.').pop() ?? 'jpg';
  const path = `${getCurrentHotelId()}/logo.${ext}`;
  const { error } = await supabase.storage
    .from('hotel-assets')
    .upload(path, file, { upsert: true, contentType: file.type });
  if (error) throw error;
  const { data } = supabase.storage.from('hotel-assets').getPublicUrl(path);
  // Bust cache with timestamp
  return `${data.publicUrl}?t=${Date.now()}`;
};

// ---- Room chart ----

export const classifyCompany = (
  name: string, sources: CompanySource[] = []
): SourceCategory => {
  return classifyCompanyUnified(name, sources);
};

// ---- Room chart & authoritative stay synthesis ----

export const reservationToRoomChartEntry = (
  r: Reservation,
  overrideBalance?: number,
  overrideAdvance?: number,
): RoomChartEntry => {
  const ci = (r.check_in_date ?? '').slice(0, 10);
  const co = (r.check_out_date ?? '').slice(0, 10);
  const n = Math.max(1, toNum(r.nights) || calcStayNights(ci, co));
  const rate = toNum(r.rate);
  const invTotal = toNum(r.invoice_total) || (rate * n);
  const isComplimentary = Boolean(
    (r as any).is_complimentary ||
    r.payment_mode === 'Complimentary' ||
    (r.remarks && r.remarks.toLowerCase().includes('complimentary'))
  );
  const splitPayments = toNum(r.pay_cash) + toNum(r.pay_upi) + toNum(r.pay_card) + toNum(r.pay_bank);
  const totalPaid = Math.max(toNum(r.advance_paid), splitPayments);
  const defaultBalance = isComplimentary ? 0 : Math.max(0, invTotal - totalPaid);

  return {
    id: r.id,
    hotel_id: r.hotel_id,
    report_date: ci,
    room_no: r.room_no || 'Unassigned',
    guest_name: r.guest_name,
    arrival: ci,
    departure: co,
    nights: n,
    room_rate: isComplimentary ? 0 : rate,
    total: isComplimentary ? 0 : invTotal,
    company: r.source_name || '',
    source_category: (r.source_category as SourceCategory) || 'Direct/Walking',
    pay_mode: normalizePayMode(r.payment_mode),
    description: '',
    is_complimentary: isComplimentary,
    meal_plan: (r.meal_plan as MealPlan) || 'EP',
    gst_mode: 'Exclusive',
    gst_type: (r.gst_type as GstType) || 'No Scope',
    gst_slab: (r.gst_slab as GstSlab) || 0,
    gst_amount: toNum(r.gst_amount),
    taxable_amount: toNum(r.taxable_amount),
    invoice_total: isComplimentary ? 0 : invTotal,
    revenue_category: 'Room Revenue',
    remarks: r.remarks || '',
    created_by: r.created_by ?? '',
    business_date: ci,
    room_category: (r as any).room_category || (r as any).rate_plan || 'Standard',
    pay_cash: toNum(r.pay_cash),
    pay_upi: toNum(r.pay_upi),
    pay_card: toNum(r.pay_card),
    pay_bank: toNum(r.pay_bank),
    pay_advance: overrideAdvance !== undefined ? overrideAdvance : toNum(r.advance_paid),
    pay_balance: overrideBalance !== undefined ? Math.max(0, overrideBalance) : defaultBalance,
    id_proof_type: '',
    id_proof_number: '',
    id_proof_verified: false,
    arrival_time: '',
    checkout_time: '',
    checked_in_at: null,
    checked_out_at: null,
    reservation_id: r.id,
  };
};

export const mergeReservationsWithRoomChart = (
  entries: RoomChartEntry[],
  reservations: Reservation[]
): RoomChartEntry[] => {
  const linkedResvIds = new Set(entries.map((e) => e.reservation_id).filter(Boolean));
  const linkedEntryIds = new Set(reservations.map((r) => r.room_chart_entry_id).filter(Boolean));

  const unlinkedResvs = reservations.filter((r) => {
    const status = (r.status || '').toLowerCase();
    if (status === 'cancelled' || status === 'no_show') return false;
    if (linkedResvIds.has(r.id)) return false;
    if (r.room_chart_entry_id && linkedEntryIds.has(r.room_chart_entry_id)) return false;
    return true;
  });

  // Reconcile group balances across all reservations (both linked and unlinked)
  // so group payments logged on a master room cover member room balances
  const getGroupKey = (r: Reservation): string => {
    if (r.group_id) return `grp_${r.group_id}`;
    if (r.parent_reservation_id) return `parent_${r.parent_reservation_id}`;
    const gName = (r.guest_name || '').trim().toLowerCase();
    const ci = (r.check_in_date || '').slice(0, 10);
    if (gName && ci) return `guest_${gName}_${ci}`;
    return `resv_${r.id}`;
  };

  const groupMap = new Map<string, Reservation[]>();
  for (const r of reservations) {
    const status = (r.status || '').toLowerCase();
    if (status === 'cancelled' || status === 'no_show') continue;
    const gk = getGroupKey(r);
    const list = groupMap.get(gk) ?? [];
    list.push(r);
    groupMap.set(gk, list);
  }

  const groupBalanceMap = new Map<string, number>();
  const groupPaidMap = new Map<string, number>();
  const groupStayMap = new Map<string, number>();

  for (const [, groupList] of groupMap.entries()) {
    if (groupList.length === 1) {
      // Single reservation - standard balance
      const r = groupList[0];
      const isComp = Boolean(
        (r as any).is_complimentary ||
        r.payment_mode === 'Complimentary' ||
        (r.remarks && r.remarks.toLowerCase().includes('complimentary'))
      );
      if (isComp) {
        groupBalanceMap.set(r.id, 0);
        groupPaidMap.set(r.id, 0);
        groupStayMap.set(r.id, 0);
        continue;
      }
      const ci = (r.check_in_date ?? '').slice(0, 10);
      const co = (r.check_out_date ?? '').slice(0, 10);
      const n = Math.max(1, toNum(r.nights) || calcStayNights(ci, co));
      const inv = toNum(r.invoice_total) || (toNum(r.rate) * n);
      const splitPaid = toNum(r.pay_cash) + toNum(r.pay_upi) + toNum(r.pay_card) + toNum(r.pay_bank);
      const totalPaid = Math.max(toNum(r.advance_paid), splitPaid);
      groupBalanceMap.set(r.id, Math.max(0, inv - totalPaid));
      groupPaidMap.set(r.id, totalPaid);
      groupStayMap.set(r.id, inv);
      continue;
    }

    // Multi-room group: pool invoices and payments across each room's rate * nights
    const totalGroupInvoice = groupList.reduce((sum, r) => {
      const isComp = Boolean(
        (r as any).is_complimentary ||
        r.payment_mode === 'Complimentary' ||
        (r.remarks && r.remarks.toLowerCase().includes('complimentary'))
      );
      if (isComp) return sum;
      const ci = (r.check_in_date ?? '').slice(0, 10);
      const co = (r.check_out_date ?? '').slice(0, 10);
      const n = Math.max(1, toNum(r.nights) || calcStayNights(ci, co));
      return sum + (toNum(r.invoice_total) || (toNum(r.rate) * n));
    }, 0);

    const totalGroupPaid = groupList.reduce((sum, r) => {
      const splitPaid = toNum(r.pay_cash) + toNum(r.pay_upi) + toNum(r.pay_card) + toNum(r.pay_bank);
      const adv = toNum(r.advance_paid);
      return sum + (adv > 0 ? adv : splitPaid);
    }, 0);

    const groupBalanceDue = Math.max(0, totalGroupInvoice - totalGroupPaid);

    for (const r of groupList) {
      const isComp = Boolean(
        (r as any).is_complimentary ||
        r.payment_mode === 'Complimentary' ||
        (r.remarks && r.remarks.toLowerCase().includes('complimentary'))
      );
      groupBalanceMap.set(r.id, isComp ? 0 : groupBalanceDue);
      groupPaidMap.set(r.id, isComp ? 0 : totalGroupPaid);
      groupStayMap.set(r.id, isComp ? 0 : totalGroupInvoice);
    }
  }

  // Update existing entries if they belong to a reconciled group
  const updatedEntries = entries.map((e) => {
    if (e.reservation_id && groupBalanceMap.has(e.reservation_id)) {
      return {
        ...e,
        pay_balance: groupBalanceMap.get(e.reservation_id)!,
        pay_advance: groupPaidMap.get(e.reservation_id) ?? e.pay_advance,
      };
    }
    return e;
  });

  const synthesized = unlinkedResvs.map((r) => {
    const overrideBal = groupBalanceMap.get(r.id);
    const overridePaid = groupPaidMap.get(r.id);
    return reservationToRoomChartEntry(r, overrideBal, overridePaid);
  });

  return [...updatedEntries, ...synthesized];
};


export const getRoomChart = async (date: string): Promise<RoomChartEntry[]> => {
  const hotelId = getCurrentHotelId();
  const lookbackDate = addDays(date, -180);
  const lookaheadDate = addDays(date, 30);
  const [chartRes, resvRes] = await Promise.all([
    supabase
      .from('room_chart_entries')
      .select('*')
      .eq('hotel_id', hotelId)
      .gte('report_date', lookbackDate)
      .lte('report_date', lookaheadDate)
      .order('created_at', { ascending: true }),
    supabase
      .from('reservations')
      .select('*')
      .eq('hotel_id', hotelId)
      .in('status', ['confirmed', 'checked_in', 'checked_out'])
      .lte('check_in_date', date)
      .gt('check_out_date', date),
  ]);
  if (chartRes.error) throw chartRes.error;
  const entries = (chartRes.data as RoomChartEntry[]) ?? [];
  const reservations = (resvRes.data as Reservation[]) ?? [];
  const combined = mergeReservationsWithRoomChart(entries, reservations);
  return combined.filter((e) => isStayOccupiedOnDate(e, date));
};

export const saveRoomChartRow = async (
  input: RoomChartEntryInput,
  sources: CompanySource[],
  existingId?: string,
): Promise<RoomChartEntry> => {
  const category = classifyCompany(input.company, sources);
  const nights = (input.arrival && input.departure)
    ? calcStayNights(input.arrival, input.departure)
    : Math.max(1, toNum(input.nights) || 1);
  const hotelId = getCurrentHotelId();
  const normalizedPayMode = normalizePayMode(input.pay_mode);
  const payload = {
    ...input,
    nights,
    hotel_id: hotelId,
    source_category: category,
    pay_mode: normalizedPayMode,
  };
  if (existingId) {
    const { data, error } = await supabase
      .from('room_chart_entries')
      .update({ ...payload, updated_at: new Date().toISOString() })
      .eq('id', existingId)
      .select('*')
      .single();
    if (error) throw error;
    await invalidateOperationalData(hotelId);
    return data as RoomChartEntry;
  }
  const { id: _id, ...rest } = payload as RoomChartEntryInput & { id?: string };
  void _id;
  const { data, error } = await supabase
    .from('room_chart_entries')
    .insert(rest)
    .select('*')
    .single();
  if (error) throw error;
  await invalidateOperationalData(hotelId);
  return data as RoomChartEntry;
};

export const deleteRoomChartRow = async (id: string): Promise<void> => {
  const hotelId = getCurrentHotelId();
  const { error } = await supabase.from('room_chart_entries').delete().eq('id', id);
  if (error) throw error;
  await invalidateOperationalData(hotelId);
};

export const getRoomChartForDateRange = async (fromDate: string, toDate: string): Promise<RoomChartEntry[]> => {
  const hotelId = getCurrentHotelId();
  return queryClient.fetchQuery({
    queryKey: queryKeys.roomChartRange(hotelId, fromDate, toDate),
    queryFn: async () => {
      // Fetch room chart entries bounded between lookback and lookahead window
      const lookbackDate = addDays(fromDate, -14);
      const lookaheadDate = addDays(toDate, 7);
      const { data, error } = await supabase
        .from('room_chart_entries')
        .select('*')
        .eq('hotel_id', hotelId)
        .gte('report_date', lookbackDate)
        .lte('report_date', lookaheadDate)
        .order('report_date', { ascending: true });
      if (error) {
        console.error('[getRoomChartForDateRange] Supabase error:', error);
        throw error;
      }

      const entries = (data as RoomChartEntry[]) ?? [];
      return entries.filter((e) => {
        const arr = (e.arrival && e.arrival.trim() !== '' ? e.arrival : e.report_date).slice(0, 10);
        const dep = (e.departure && e.departure.trim() !== '' ? e.departure : e.report_date).slice(0, 10);
        // Entry overlaps if arr <= toDate AND dep >= fromDate
        return arr <= toDate && dep >= fromDate;
      });
    },
    staleTime: 30_000,
  });
};

export const getRoomChartForMonth = async (year: number, month: number): Promise<RoomChartEntry[]> => {
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const end = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  const lookbackDate = addDays(start, -180);
  const lookaheadDate = addDays(end, 30);
  const { data, error } = await supabase
    .from('room_chart_entries')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .gte('report_date', lookbackDate)
    .lte('report_date', lookaheadDate)
    .order('report_date', { ascending: true });
  if (error) throw error;
  const entries = (data as RoomChartEntry[]) ?? [];
  return entries.filter((e) => {
    if (e.report_date >= start && e.report_date <= end) return true;
    const arr = (e.arrival && e.arrival.trim() !== '' ? e.arrival : e.report_date).slice(0, 10);
    const dep = (e.departure && e.departure.trim() !== '' ? e.departure : e.report_date).slice(0, 10);
    return arr <= end && dep >= start;
  });
};

// ---- Other daily entries ----

export const getOtherEntries = async (date: string): Promise<OtherDailyEntriesInput | null> => {
  const { data, error } = await supabase
    .from('other_daily_entries')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .eq('report_date', date)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { id: _id, hotel_id: _h, ...rest } = data as OtherDailyEntries;
  void _id; void _h;
  return rest;
};

export const saveOtherEntries = async (
  input: OtherDailyEntriesInput
): Promise<OtherDailyEntries> => {
  const { data: existing, error: qErr } = await supabase
    .from('other_daily_entries')
    .select('id')
    .eq('hotel_id', getCurrentHotelId())
    .eq('report_date', input.report_date)
    .maybeSingle();
  if (qErr) throw qErr;
  const payload = { ...input, hotel_id: getCurrentHotelId() };
  if (existing) {
    const { data, error } = await supabase
      .from('other_daily_entries')
      .update({ ...payload, updated_at: new Date().toISOString() })
      .eq('id', (existing as { id: string }).id)
      .select('*')
      .single();
    if (error) throw error;
    return data as OtherDailyEntries;
  }
  const { data, error } = await supabase
    .from('other_daily_entries')
    .insert(payload)
    .select('*')
    .single();
  if (error) throw error;
  return data as OtherDailyEntries;
};

// ---- Derived report (the single source of truth for MIS) ----

/**
 * Shared IST-safe POS collection fetcher for consistent Day Closing, Dashboard, MIS, MTD & YTD reporting.
 * Excludes 'post_to_room' (already billed on room folio) and voided bills.
 */
const toIstDateStr = (iso: string): string => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso));
  } catch {
    return String(iso || '').slice(0, 10);
  }
};

const fetchPosRevenueByDate = async (
  hotelId: string,
  startDate: string,
  endDate: string,
): Promise<Map<string, { category: string; amount: number; payment_mode?: string }[]>> => {
  const map = new Map<string, { category: string; amount: number; payment_mode?: string }[]>();
  try {
    const { data, error } = await supabase
      .from('pos_payments')
      .select('payment_mode, amount, created_at, pos_bills(status)')
      .eq('hotel_id', hotelId)
      .gte('created_at', `${startDate}T00:00:00+05:30`)
      .lte('created_at', `${endDate}T23:59:59.999+05:30`);

    let rows = (data as Array<{ payment_mode: string; amount: number; created_at: string; pos_bills?: { status?: string } | Array<{ status?: string }> | null }> | null) ?? [];
    if (error) {
      const fb = await supabase
        .from('pos_payments')
        .select('payment_mode, amount, created_at')
        .eq('hotel_id', hotelId)
        .gte('created_at', `${startDate}T00:00:00+05:30`)
        .lte('created_at', `${endDate}T23:59:59.999+05:30`);
      rows = (fb.data as any[]) ?? [];
    }

    for (const p of rows) {
      if (!p || p.payment_mode === 'post_to_room') continue;
      const billStatus = Array.isArray(p.pos_bills) ? p.pos_bills[0]?.status : p.pos_bills?.status;
      if (String(billStatus || '').toLowerCase() === 'void') continue;
      const ds = toIstDateStr(p.created_at);
      if (!ds || ds < startDate || ds > endDate) continue;
      const arr = map.get(ds) ?? [];
      arr.push({
        category: 'Restaurant POS',
        amount: Number(p.amount) || 0,
        payment_mode: p.payment_mode,
      });
      map.set(ds, arr);
    }
  } catch {
    // Non-fatal: return empty map if POS schema is absent on legacy hotels
  }
  return map;
};

export const getPrevCashClosingDerived = async (
  date: string, openingBalance: number
): Promise<number> => {
  const prevStr = addDays(date, -1);
  const hotelId = getCurrentHotelId();

  // If yesterday is already closed, respect the closed record's cash closing
  const closedPrev = await Promise.resolve(
    supabase.from('day_close_records').select('cash_closing')
      .eq('hotel_id', hotelId)
      .eq('business_date', prevStr)
      .eq('status', 'closed')
      .maybeSingle()
  ).then(({ data }) => data).catch(() => null);
  if (closedPrev && closedPrev.cash_closing !== undefined && closedPrev.cash_closing !== null) {
    return toNum(closedPrev.cash_closing);
  }

  // Batch-fetch all data from the start of the month (with a lookback for
  // cross-month stays) up to the previous day.
  const monthStart = `${prevStr.slice(0, 8)}01`;
  const lookbackForMonth = addDays(monthStart, -180);
  const settings = await getSettings();
  const totalRooms = settings.total_rooms;

  const [allEntries, allOther, allFinance, allRevenue, posByDate, timelineEvents, reservations] = await Promise.all([
    supabase.from('room_chart_entries').select('*')
      .eq('hotel_id', hotelId)
      .gte('report_date', lookbackForMonth).lte('report_date', prevStr)
      .order('report_date', { ascending: true }).then(({ data, error }) => {
        if (error) throw error;
        return (data as RoomChartEntry[]) ?? [];
      }),
    supabase.from('other_daily_entries').select('*')
      .eq('hotel_id', hotelId)
      .gte('report_date', monthStart).lte('report_date', prevStr)
      .then(({ data, error }) => {
        if (error) throw error;
        return data as OtherDailyEntries[] ?? [];
      }),
    getExpenseEntriesForDateRange(monthStart, prevStr),
    getRevenueEntriesForDateRange(monthStart, prevStr),
    fetchPosRevenueByDate(hotelId, monthStart, prevStr),
    Promise.resolve(
      supabase.from('booking_timeline')
        .select('id,hotel_id,reservation_id,entry_id,event_type,event_amount,event_data,status,event_description,performed_by,created_at')
        .eq('hotel_id', hotelId)
        .gte('created_at', lookbackForMonth)
        .lte('created_at', `${prevStr}T23:59:59Z`)
        .order('created_at', { ascending: false })
        .limit(500)
    ).then(({ data }) => data ?? []).catch(() => []),
    Promise.resolve(
      supabase.from('reservations')
        .select('*')
        .eq('hotel_id', hotelId)
        .gte('check_out_date', lookbackForMonth)
        .lte('check_in_date', prevStr)
    ).then(({ data }) => (data as Reservation[]) ?? []).catch(() => []),

  ]);

  const allCombined = mergeReservationsWithRoomChart(allEntries, reservations);

  const paymentTransactions = reconcilePaymentLedger({
    timelineEvents: timelineEvents as any[],
    reservations: reservations as Reservation[],
    roomChartEntries: allCombined,
    hotelId,
  });

  const otherByDate = new Map<string, OtherDailyEntries>();
  for (const o of allOther) {
    otherByDate.set(o.report_date, o);
  }
  const financeByDate = new Map<string, { category: string; amount: number; payment_mode?: string }[]>();
  for (const fe of allFinance) {
    const arr = financeByDate.get(fe.entry_date) ?? [];
    arr.push({ category: fe.category_name, amount: fe.amount, payment_mode: fe.payment_mode });
    financeByDate.set(fe.entry_date, arr);
  }
  const revenueByDate = new Map<string, { category: string; amount: number; payment_mode?: string }[]>();
  for (const re of allRevenue) {
    const arr = revenueByDate.get(re.entry_date) ?? [];
    arr.push({ category: re.revenue_head, amount: re.amount, payment_mode: (re as any).payment_mode });
    revenueByDate.set(re.entry_date, arr);
  }
  for (const [ds, posList] of posByDate.entries()) {
    const arr = revenueByDate.get(ds) ?? [];
    arr.push(...posList);
    revenueByDate.set(ds, arr);
  }
  const datesWithData: string[] = [];
  const maxDay = parseInt(prevStr.slice(8, 10), 10);
  for (let day = 1; day <= maxDay; day++) {
    const ds = `${prevStr.slice(0, 8)}${String(day).padStart(2, '0')}`;
    const hasDayEntries = allCombined.some((e) => isStayOccupiedOnDate(e, ds));
    const hasPayment = paymentTransactions.some((tx) => tx.payment_date === ds);
    const hasOther = otherByDate.has(ds);
    const hasFinance = financeByDate.has(ds);
    const hasRev = revenueByDate.has(ds);
    if (hasDayEntries || hasPayment || hasOther || hasFinance || hasRev) {
      datesWithData.push(ds);
    }
  }
  if (datesWithData.length === 0) return openingBalance;

  let runningClosing = openingBalance;
  for (const ds of datesWithData) {
    const dayEntries = allCombined.filter((e) => isStayOccupiedOnDate(e, ds));
    const other = otherByDate.get(ds) ?? {
      report_date: ds, kitchen: 0, other_income: 0, housekeeping_supply: 0,
      other_expense: 0, salary_advance: 0, maintenance_bill: 0,
      cash_handover_md: 0, bank_cash_deposit: 0,
    };
    const finance = financeByDate.get(ds);
    const revenue = revenueByDate.get(ds);
    const dr = buildDerivedReport(ds, dayEntries, other, runningClosing, totalRooms, finance, revenue, paymentTransactions);
    runningClosing = dr.cash_closing;
  }
  return runningClosing;
};

export const getDerivedReport = async (
  date: string, totalRooms: number, openingBalance: number
): Promise<DerivedReport> => {
  const hotelId = getCurrentHotelId();
  const [entries, other, prevClosing, financeEntries, revenueEntries, posPaymentsRes, closeRecord, timelineEvents, reservations] = await Promise.all([
    getRoomChart(date),
    getOtherEntries(date).then((o) => o ?? {
      report_date: date, kitchen: 0, other_income: 0, housekeeping_supply: 0,
      other_expense: 0, salary_advance: 0, maintenance_bill: 0,
      cash_handover_md: 0, bank_cash_deposit: 0,
    }),
    getPrevCashClosingDerived(date, openingBalance),
    getExpenseEntriesForDate(date),
    getRevenueEntriesForDate(date),
    fetchPosRevenueByDate(hotelId, date, date).then((m) => m.get(date) ?? []),
    Promise.resolve(
      supabase.from('day_close_records').select('status')
        .eq('hotel_id', hotelId)
        .eq('business_date', date)
        .eq('status', 'closed')
        .maybeSingle()
    ).then(({ data }) => data).catch(() => null),
    Promise.resolve(
      supabase.from('booking_timeline')
        .select('id,hotel_id,reservation_id,entry_id,event_type,event_amount,event_data,status,event_description,performed_by,created_at')
        .eq('hotel_id', hotelId)
        .gte('created_at', addDays(date, -30))
        .lte('created_at', `${date}T23:59:59Z`)
        .order('created_at', { ascending: false })
        .limit(200)
    ).then(({ data }) => data ?? []).catch(() => []),
    Promise.resolve(
      supabase.from('reservations')
        .select('*')
        .eq('hotel_id', hotelId)
        .gte('check_out_date', addDays(date, -30))
        .lte('check_in_date', date)
    ).then(({ data }) => (data as Reservation[]) ?? []).catch(() => []),

  ]);
  const financeAgg = (financeEntries as ExpenseEntry[]).map((e: ExpenseEntry) => ({ category: e.category_name, amount: e.amount, payment_mode: e.payment_mode }));
  const revenueAgg: { category: string; amount: number; payment_mode?: string }[] = (revenueEntries as RevenueEntry[]).map((e: RevenueEntry) => ({
    category: e.revenue_head,
    amount: e.amount,
    payment_mode: (e as any).payment_mode,
  }));

  // Incorporate POS collections (preserving exact payment_mode so UPI/Card/Bank never pollute Cash Drawer)
  for (const posP of posPaymentsRes) {
    revenueAgg.push({
      category: posP.category || 'Restaurant POS',
      amount: Number(posP.amount) || 0,
      payment_mode: posP.payment_mode,
    });
  }

  const paymentTransactions = reconcilePaymentLedger({
    timelineEvents: timelineEvents as any[],
    reservations: reservations as Reservation[],
    roomChartEntries: entries,
    hotelId,
  });
  const dr = buildDerivedReport(date, entries, other, prevClosing, totalRooms, financeAgg, revenueAgg, paymentTransactions);
  if (closeRecord) {
    dr.day_status = 'closed';
  }
  return dr;
};

export const getDerivedReportsForMonth = async (
  year: number, month: number, totalRooms: number, openingBalance: number
): Promise<DerivedReport[]> => {
  const hotelId = getCurrentHotelId();
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const end = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  const timelineStart = addDays(start, -30);
  const timelineEnd = addDays(end, 2);

  const [entries, financeEntries, revenueEntries, posByDate, otherEntries, closedRecords, monthReservations, timelineEntries] = await Promise.all([
    getRoomChartForMonth(year, month),
    getExpenseEntriesForDateRange(start, end),
    getRevenueEntriesForDateRange(start, end),
    fetchPosRevenueByDate(hotelId, start, end),
    supabase.from('other_daily_entries').select('*')
      .eq('hotel_id', hotelId)
      .gte('report_date', start).lte('report_date', end)
      .then(({ data, error }) => {
        if (error) throw error;
        return (data as OtherDailyEntries[]) ?? [];
      }),
    Promise.resolve(
      supabase.from('day_close_records').select('business_date')
        .eq('hotel_id', hotelId)
        .eq('status', 'closed')
        .gte('business_date', start).lte('business_date', end)
    ).then(({ data }) => (data as { business_date: string }[]) ?? []).catch(() => []),
    Promise.resolve(
      supabase.from('reservations').select('*')
        .eq('hotel_id', hotelId)
        .in('status', ['confirmed', 'checked_in', 'checked_out'])
        .lte('check_in_date', end)
        .gte('check_out_date', start)
    ).then(({ data }) => (data as Reservation[]) ?? []).catch(() => []),
    Promise.resolve(
      supabase.from('booking_timeline').select('*')
        .eq('hotel_id', hotelId)
        .gte('created_at', timelineStart)
        .lte('created_at', timelineEnd + 'T23:59:59.999Z')
    ).then(({ data }) => data ?? []).catch(() => []),
  ]);
  const closedDates = new Set(closedRecords.map((r: { business_date: string }) => r.business_date));
  const financeByDate = new Map<string, { category: string; amount: number; payment_mode?: string }[]>();
  for (const fe of financeEntries) {
    const arr = financeByDate.get(fe.entry_date) ?? [];
    arr.push({ category: fe.category_name, amount: fe.amount, payment_mode: fe.payment_mode });
    financeByDate.set(fe.entry_date, arr);
  }
  const revenueByDate = new Map<string, { category: string; amount: number; payment_mode?: string }[]>();
  for (const re of revenueEntries) {
    const arr = revenueByDate.get(re.entry_date) ?? [];
    arr.push({ category: re.revenue_head, amount: re.amount, payment_mode: (re as any).payment_mode });
    revenueByDate.set(re.entry_date, arr);
  }
  for (const [ds, posList] of posByDate.entries()) {
    const arr = revenueByDate.get(ds) ?? [];
    arr.push(...posList);
    revenueByDate.set(ds, arr);
  }
  const otherByDate = new Map<string, OtherDailyEntries>();
  for (const o of otherEntries) {
    otherByDate.set(o.report_date, o);
  }

  // Synthesize reservations that aren't already linked to a room_chart_entry
  const combinedEntries = mergeReservationsWithRoomChart(entries, monthReservations);

  const paymentTransactions = reconcilePaymentLedger({
    timelineEvents: timelineEntries as any[],
    reservations: monthReservations,
    roomChartEntries: combinedEntries,
    hotelId,
  });

  // Compute cash closing forward in a single pass instead of calling
  // getPrevCashClosingDerived for each day (which re-walked the whole month).
  let runningClosing = openingBalance;
  const reports: DerivedReport[] = [];
  for (let day = 1; day <= lastDay; day++) {
    const d = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const dayEntries = combinedEntries.filter((e) => isStayOccupiedOnDate(e, d));
    const hasOther = otherByDate.has(d);
    const hasPayments = paymentTransactions.some((tx) => tx.payment_date === d);
    const hasFinance = financeByDate.has(d);
    const hasRev = revenueByDate.has(d);
    if (dayEntries.length === 0 && !hasOther && !hasPayments && !hasFinance && !hasRev) continue;
    const other = otherByDate.get(d) ?? {
      report_date: d, kitchen: 0, other_income: 0, housekeeping_supply: 0,
      other_expense: 0, salary_advance: 0, maintenance_bill: 0,
      cash_handover_md: 0, bank_cash_deposit: 0,
    };
    const finance = financeByDate.get(d);
    const revenue = revenueByDate.get(d);
    const dr = buildDerivedReport(d, dayEntries, other, runningClosing, totalRooms, finance, revenue, paymentTransactions);
    if (closedDates.has(d)) {
      dr.day_status = 'closed';
    }
    runningClosing = dr.cash_closing;
    reports.push(dr);
  }
  (reports as any).combinedEntries = combinedEntries;
  return reports;
};

export const getDerivedReportsForYear = async (
  year: number, totalRooms: number, openingBalance: number
): Promise<DerivedReport[]> => {
  const hotelId = getCurrentHotelId();
  // Fetch entire year in parallel queries
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const lookbackDate = addDays(start, -60);
  const lookaheadDate = addDays(end, 7);
  const [allEntries, allOther, allFinance, allRevenue, posByDateYear, closedRecords, timelineEntries, allReservations] = await Promise.all([
    supabase.from('room_chart_entries').select('*')
      .eq('hotel_id', hotelId)
      .gte('report_date', lookbackDate).lte('report_date', lookaheadDate)
      .order('report_date', { ascending: true })
      .then(({ data, error }) => { if (error) throw error; return (data as RoomChartEntry[]) ?? []; }),
    supabase.from('other_daily_entries').select('*')
      .eq('hotel_id', hotelId)
      .gte('report_date', start).lte('report_date', end)
      .then(({ data, error }) => { if (error) throw error; return (data as OtherDailyEntries[]) ?? []; }),
    getExpenseEntriesForDateRange(start, end),
    getRevenueEntriesForDateRange(start, end),
    fetchPosRevenueByDate(hotelId, start, end),
    Promise.resolve(
      supabase.from('day_close_records').select('business_date')
        .eq('hotel_id', hotelId)
        .eq('status', 'closed')
        .gte('business_date', start).lte('business_date', end)
    ).then(({ data }) => (data as { business_date: string }[]) ?? []).catch(() => []),
    Promise.resolve(
      supabase.from('booking_timeline').select('*')
        .eq('hotel_id', hotelId)
    ).then(({ data }) => data ?? []).catch(() => []),
    Promise.resolve(
      supabase.from('reservations').select('*')
        .eq('hotel_id', hotelId)
        .in('status', ['confirmed', 'checked_in', 'checked_out'])
    ).then(({ data }) => (data as Reservation[]) ?? []).catch(() => []),
  ]);
  const closedDatesYear = new Set(closedRecords.map((r: { business_date: string }) => r.business_date));

  const combinedEntries = mergeReservationsWithRoomChart(allEntries, allReservations);

  const paymentTransactions = reconcilePaymentLedger({
    timelineEvents: timelineEntries as any[],
    reservations: allReservations,
    roomChartEntries: combinedEntries,
    hotelId,
  });

  const otherByDate = new Map<string, OtherDailyEntries>();
  for (const o of allOther) otherByDate.set(o.report_date, o);
  const financeByDate = new Map<string, { category: string; amount: number; payment_mode?: string }[]>();
  for (const fe of allFinance) {
    const arr = financeByDate.get(fe.entry_date) ?? [];
    arr.push({ category: fe.category_name, amount: fe.amount, payment_mode: fe.payment_mode });
    financeByDate.set(fe.entry_date, arr);
  }
  const revenueByDate = new Map<string, { category: string; amount: number; payment_mode?: string }[]>();
  for (const re of allRevenue) {
    const arr = revenueByDate.get(re.entry_date) ?? [];
    arr.push({ category: re.revenue_head, amount: re.amount, payment_mode: (re as any).payment_mode });
    revenueByDate.set(re.entry_date, arr);
  }
  for (const [ds, posList] of posByDateYear.entries()) {
    const arr = revenueByDate.get(ds) ?? [];
    arr.push(...posList);
    revenueByDate.set(ds, arr);
  }

  // Walk forward from Jan 1, computing cash closing in a single pass
  let runningClosing = openingBalance;
  const reports: DerivedReport[] = [];
  for (let month = 1; month <= 12; month++) {
    const lastDay = new Date(year, month, 0).getDate();
    for (let day = 1; day <= lastDay; day++) {
      const d = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const dayEntries = combinedEntries.filter((e) => isStayOccupiedOnDate(e, d));
      const hasOther = otherByDate.has(d);
      const hasPayments = paymentTransactions.some((tx) => tx.payment_date === d);
      const hasFinance = financeByDate.has(d);
      const hasRev = revenueByDate.has(d);
      if (dayEntries.length === 0 && !hasOther && !hasPayments && !hasFinance && !hasRev) continue;
      const other = otherByDate.get(d) ?? {
        report_date: d, kitchen: 0, other_income: 0, housekeeping_supply: 0,
        other_expense: 0, salary_advance: 0, maintenance_bill: 0,
        cash_handover_md: 0, bank_cash_deposit: 0,
      };
      const dr = buildDerivedReport(d, dayEntries, other, runningClosing, totalRooms, financeByDate.get(d), revenueByDate.get(d), paymentTransactions);
      if (closedDatesYear.has(d)) {
        dr.day_status = 'closed';
      }
      runningClosing = dr.cash_closing;
      reports.push(dr);
    }
  }
  return reports;
};

// Company ledger: gather all entries for a company across a date range.
export const getCompanyLedger = async (
  name: string, fromDate: string, toDate: string
): Promise<RoomChartEntry[]> => {
  const { data, error } = await supabase
    .from('room_chart_entries')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .eq('company', name)
    .gte('report_date', fromDate)
    .lte('report_date', toDate)
    .order('report_date', { ascending: true });
  if (error) throw error;
  return (data as RoomChartEntry[]) ?? [];
};

// All distinct booking sources / channels with their revenue and booking counts.
// Revenue is computed as per-night rate (room_rate priority, then total÷nights)
// multiplied by the number of nights that fall within the requested date range.
// Integrates both room_chart_entries and active reservations without double-counting.
export const getCompanyRevenueRanking = async (
  fromDate: string,
  toDate: string,
  targetHotelId?: string
): Promise<{ name: string; category: SourceCategory; revenue: number; bookings: number; sharePercent?: number }[]> => {
  const hotelId = targetHotelId || getCurrentHotelId();
  if (!hotelId) return [];

  // Lookback to catch stays spanning into this window
  const lookback = addDays(fromDate, -180);
  const lookahead = addDays(toDate, 30);

  const [chartRes, resvRes] = await Promise.all([
    supabase
      .from('room_chart_entries')
      .select('id, reservation_id, company, source_category, total, room_rate, nights, arrival, departure, report_date, is_complimentary')
      .eq('hotel_id', hotelId)
      .gte('report_date', lookback)
      .lte('report_date', lookahead),
    supabase
      .from('reservations')
      .select('id, source_name, source_category, rate, invoice_total, nights, check_in_date, check_out_date, status, payment_mode, remarks')
      .eq('hotel_id', hotelId)
      .not('status', 'in', '("cancelled","no_show")')
      .lte('check_in_date', toDate)
      .gte('check_out_date', fromDate),
  ]);

  const chartRows = (chartRes.data ?? []) as any[];
  const resvRows = (resvRes.data ?? []) as any[];

  // Deduplicate linked reservations to prevent double-counting
  const linkedResvIds = new Set(chartRows.map((e) => e.reservation_id).filter(Boolean));
  const unlinkedResvs = resvRows.filter((r) => !linkedResvIds.has(r.id));

  // Synthesize unified stay objects
  const allStays = [
    ...chartRows.map((e) => ({
      id: e.id,
      resvId: e.reservation_id || e.id,
      name: (e.company || e.source_category || '').trim() || 'Unknown',
      category: (e.source_category || 'OTA') as SourceCategory,
      arr: (e.arrival && e.arrival.trim() ? e.arrival : e.report_date || '').slice(0, 10),
      dep: (e.departure && e.departure.trim() ? e.departure : e.report_date || '').slice(0, 10),
      room_rate: toNum(e.room_rate),
      total: toNum(e.total),
      nights: toNum(e.nights) || 1,
      is_complimentary: Boolean(e.is_complimentary),
    })),
    ...unlinkedResvs.map((r) => {
      const isComplimentary = Boolean(
        r.payment_mode === 'Complimentary' ||
        (r.remarks && typeof r.remarks === 'string' && r.remarks.toLowerCase().includes('complimentary'))
      );
      return {
        id: r.id,
        resvId: r.id,
        name: (r.source_name || r.source_category || '').trim() || 'Unknown',
        category: (r.source_category || 'OTA') as SourceCategory,
        arr: (r.check_in_date || '').slice(0, 10),
        dep: (r.check_out_date || '').slice(0, 10),
        room_rate: toNum(r.rate),
        total: toNum(r.invoice_total),
        nights: toNum(r.nights) || 1,
        is_complimentary: isComplimentary,
      };
    }),
  ];

  const sourceBookingMap = new Map<string, Set<string>>();
  const sourceRevenueMap = new Map<string, number>();
  const sourceCategoryMap = new Map<string, SourceCategory>();
  let totalPeriodRoomRevenue = 0;

  for (const s of allStays) {
    if (!s.arr) continue;
    const effectiveDep = s.dep && s.dep > s.arr ? s.dep : addDays(s.arr, 1);
    const stayNights = Math.max(1, calcStayNights(s.arr, effectiveDep));
    const nightlyRate = s.is_complimentary
      ? 0
      : s.room_rate > 0
      ? s.room_rate
      : s.total > 0
      ? s.total / stayNights
      : 0;

    // Overlapping nights with [fromDate, toDate]
    // Check-in date inclusive, check-out date exclusive
    const winStart = s.arr >= fromDate ? s.arr : fromDate;
    const nextAfterTo = addDays(toDate, 1);
    const winEnd = effectiveDep <= nextAfterTo ? effectiveDep : nextAfterTo;

    let nightsInPeriod = 0;
    if (winStart < winEnd) {
      nightsInPeriod = calcStayNights(winStart, winEnd);
    }

    if (nightsInPeriod <= 0) continue;

    const earnedAmt = nightlyRate * nightsInPeriod;
    totalPeriodRoomRevenue += earnedAmt;

    const key = s.name;
    const resvSet = sourceBookingMap.get(key) ?? new Set<string>();
    resvSet.add(s.resvId);
    sourceBookingMap.set(key, resvSet);

    sourceRevenueMap.set(key, (sourceRevenueMap.get(key) || 0) + earnedAmt);
    if (!sourceCategoryMap.has(key)) {
      sourceCategoryMap.set(key, s.category);
    }
  }

  const results = Array.from(sourceBookingMap.entries()).map(([name, resvSet]) => {
    const rev = Math.round((sourceRevenueMap.get(name) || 0) * 100) / 100;
    const sharePercent = totalPeriodRoomRevenue > 0 ? Math.round((rev / totalPeriodRoomRevenue) * 1000) / 10 : 0;
    return {
      name,
      category: sourceCategoryMap.get(name) || 'Direct/Walking',
      revenue: rev,
      bookings: resvSet.size,
      sharePercent,
    };
  });

  return results.sort((a, b) => b.revenue - a.revenue || b.bookings - a.bookings);
};

export const getTopBookingSources = getCompanyRevenueRanking;

// ---- Legacy daily_reports (kept for backward compat; derived report supersedes) ----

export const getReport = async (date: string): Promise<DailyReport | null> => {
  const { data, error } = await supabase
    .from('daily_reports')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .eq('report_date', date)
    .maybeSingle();
  if (error) throw error;
  return data as DailyReport | null;
};

export const getReportsForMonth = async (year: number, month: number): Promise<DailyReport[]> => {
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const end = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  const { data, error } = await supabase
    .from('daily_reports')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .gte('report_date', start)
    .lte('report_date', end)
    .order('report_date', { ascending: true });
  if (error) throw error;
  return (data as DailyReport[]) ?? [];
};

export const getReportsForYear = async (year: number): Promise<DailyReport[]> => {
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const { data, error } = await supabase
    .from('daily_reports')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .gte('report_date', start)
    .lte('report_date', end)
    .order('report_date', { ascending: true });
  if (error) throw error;
  return (data as DailyReport[]) ?? [];
};

export const getPrevCashClosing = async (date: string, openingBalance: number): Promise<number> => {
  const d = new Date(date + 'T00:00:00');
  const prev = new Date(d);
  prev.setDate(prev.getDate() - 1);
  const prevStr = prev.toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from('daily_reports')
    .select('cash_closing')
    .eq('hotel_id', getCurrentHotelId())
    .eq('report_date', prevStr)
    .maybeSingle();
  if (error) throw error;
  if (!data) return openingBalance;
  return toNum((data as { cash_closing: number }).cash_closing);
};

export const saveReport = async (
  input: DailyReportInput, openingBalance: number
): Promise<DailyReport> => {
  const prevClosing = await getPrevCashClosing(input.report_date, openingBalance);
  const cashClosing = calcCashClosing(prevClosing, input);
  const existing = await getReport(input.report_date);
  const payload = { ...input, hotel_id: getCurrentHotelId(), cash_closing: cashClosing };
  if (existing) {
    const { data, error } = await supabase
      .from('daily_reports')
      .update({ ...payload, updated_at: new Date().toISOString() })
      .eq('id', existing.id)
      .select('*')
      .single();
    if (error) throw error;
    return data as DailyReport;
  }
  const { data, error } = await supabase
    .from('daily_reports')
    .insert(payload)
    .select('*')
    .single();
  if (error) throw error;
  return data as DailyReport;
};

export const getMtdForDate = async (date: string): Promise<{ revenue: number; occupancy: number }> => {
  // Always compute MTD from live room-chart entries (authoritative, stay-date-based),
  // NOT from the daily_reports table (stale saved snapshots that may contain
  // incorrectly allocated revenue from report_date-based calculations).
  const d = new Date(date + 'T00:00:00');
  const year = d.getFullYear();
  const month = d.getMonth() + 1;
  const settings = await getSettings();
  const totalRooms = settings.total_rooms;
  try {
    const reports = await getDerivedReportsForMonth(year, month, totalRooms, settings.opening_cash_balance);
    let revenue = 0;
    let occupancy = 0;
    for (const r of reports) {
      if (r.report_date <= date) {
        revenue += toNum(r.room_sale_amount) + toNum(r.kitchen) + toNum(r.other_income);
        occupancy += toNum(r.rooms_occupied);
      }
    }
    return { revenue, occupancy };
  } catch {
    // Fallback to legacy daily_reports on API error (read-only, never for revenue computation)
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const { data, error } = await supabase
      .from('daily_reports')
      .select('room_sale_amount, kitchen, other_income, rooms_occupied')
      .eq('hotel_id', getCurrentHotelId())
      .gte('report_date', start)
      .lte('report_date', date);
    if (error) return { revenue: 0, occupancy: 0 };
    let revenue = 0; let occupancy = 0;
    for (const r of data ?? []) {
      revenue += toNum((r as { room_sale_amount: number }).room_sale_amount)
        + toNum((r as { kitchen: number }).kitchen)
        + toNum((r as { other_income: number }).other_income);
      occupancy += toNum((r as { rooms_occupied: number }).rooms_occupied);
    }
    return { revenue, occupancy };
  }
};

// Re-export aggregateRoomChart for convenience
export { aggregateRoomChart };

// ── Dashboard Summary (fast batch fetch) ─────────────────────────────────────
// Fetches all dashboard data in 5 parallel queries instead of ~145 sequential.
// Returns today's report, MTD aggregate, YTD aggregate, 7-day trend, and ranking.
export interface DashboardSummary {
  settings: HotelSettings;
  today: DerivedReport;
  mtd: {
    roomRevenue: number; totalRevenue: number; totalCollections: number; occ: number; arr: number; revpar: number; roomNights: number;
    cash: number; bank: number; totalExpenses: number; netIncome: number;
    payCash: number; payUpi: number; payCard: number; payBank: number;
    payAdvance: number; payBalance: number;
    currentInHouseDue: number;
    earnedRevenueCollected: number;
    earnedRevenueOutstanding: number;
    timingDifference: number;
    collectionsForOtherPeriods?: number;
    ota: number; direct: number; corp: number; phone: number;
    fbRevenue: number; miscRevenue: number; otherRevenue: number;
    expenseByCategory: { category: string; amount: number }[];
  };
  ytd: {
    roomRevenue: number; totalRevenue: number; totalCollections: number; occ: number; arr: number; revpar: number; roomNights: number;
    cash: number; bank: number; totalExpenses: number; netIncome: number;
    payCash: number; payUpi: number; payCard: number; payBank: number;
  };
  weekReports: DerivedReport[];
  lastClosedDate: string | null;
  ranking: { name: string; category: SourceCategory; revenue: number; bookings: number; sharePercent?: number }[];
  roomPreview: { categories: { name: string; total: number; occupied: number; reserved: number; blocked: number; maintenance: number; outOfOrder: number; available?: number }[] };
  opsToday: { arrivals: number; departures: number; inHouse: number; available: number; occupied: number; dueCheckouts: number; todayCheckins: number; inHouseDue?: number };
  cashFlow?: CashFlowData;
}

export const getOperationsBoardData = async (targetDate?: string): Promise<DashboardSummary> => {
  const todayStr = targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate) ? targetDate : getTodayLocal();
  let hotelId = '';
  try {
    hotelId = getCurrentHotelId();
  } catch {
    // If hotel context is not yet loaded
  }

  const s = await getSettings().catch(() => null) ?? {
    id: hotelId,
    hotel_name: 'Hotel Property',
    legal_name: '',
    total_rooms: 0,
    opening_cash_balance: 0,
    financial_year: new Date().getFullYear(),
    logo_url: '',
    address: '', city: '', state_name: '', pin_code: '', phone: '', whatsapp_number: '', email: '', website: '',
    created_at: '', updated_at: '',
    gst_number: '', pan_number: '', hotel_reg_number: '', cin_number: '',
    manager_name: '', manager_mobile: '', admin_name: '',
    bank_name: '', account_name: '', account_number: '', ifsc_code: '',
    gst_registered: false, gst_mode: 'Exclusive' as const, default_gst_slab: 12 as const,
    restaurant_pos_enabled: false,
  };

  if (isPlaceholderSupabase) {
    throw new Error('Database connection is unconfigured. A real database connection is required.');
  }

  const totalRooms = s.total_rooms || 20;
  const openingBalance = s.opening_cash_balance || 5000;
  const dateParts = todayStr.split('-').map(Number);
  const year = dateParts[0] || new Date().getFullYear();
  const month = dateParts[1] || (new Date().getMonth() + 1);


  try {
    const monthStart = `${year}-${String(month).padStart(2, '0')}-01`;
    const yearStart = `${year}-01-01`;

    const [todayEntries, todayOther, todayFinance, todayRevenue, todayPosEntries, monthReports, yearReports, ranking, closeRecords, allRooms, allCategories, todayReservations, todayBlocks, todayRestrictions, todayTimeline] = await Promise.all([
      getRoomChart(todayStr).catch(() => []),
      getOtherEntries(todayStr).catch(() => null),
      getExpenseEntriesForDate(todayStr).catch(() => []),
      getRevenueEntriesForDate(todayStr).catch(() => []),
      fetchPosRevenueByDate(hotelId, todayStr, todayStr).then((m) => m.get(todayStr) ?? []),
      getDerivedReportsForMonth(year, month, totalRooms, openingBalance).catch(() => []),
      getDerivedReportsForYear(year, totalRooms, openingBalance).catch(() => []),
      getCompanyRevenueRanking(yearStart, todayStr).catch(() => []),
      Promise.resolve(
        supabase.from('day_close_records')
          .select('business_date,status')
          .eq('hotel_id', getCurrentHotelId())
          .eq('status', 'closed')
          .gte('business_date', monthStart)
          .lte('business_date', todayStr)
          .order('business_date', { ascending: false })
          .limit(1)
      ).then(({ data }) => (data as { business_date: string; status: string }[]) ?? []).catch(() => []),
      getRooms().catch(() => []),
      getRoomCategories().catch(() => []),
      Promise.resolve(
        supabase.from('reservations')
          .select('id,room_no,check_in_date,check_out_date,status,invoice_total,rate,nights,advance_paid,pay_cash,pay_bank,pay_upi,pay_card,payment_mode,created_at')
          .eq('hotel_id', getCurrentHotelId())
          .in('status', ['confirmed', 'checked_in'])
          .or(`and(check_in_date.lte.${todayStr},check_out_date.gte.${todayStr})`)
      ).then(({ data }) => (data as { id: string; room_no: string; check_in_date: string; check_out_date: string; status: string; invoice_total?: number; rate?: number; nights?: number; advance_paid?: number; pay_cash?: number; pay_bank?: number; pay_upi?: number; pay_card?: number; payment_mode?: string; created_at?: string }[]) ?? []).catch(() => []),
      Promise.resolve(
        supabase.from('room_blocks')
          .select('room_no,block_type,start_date,end_date')
          .eq('hotel_id', getCurrentHotelId())
          .or(`and(start_date.lte.${todayStr},end_date.gte.${todayStr})`)
      ).then(({ data }) => (data as { room_no: string; block_type: string; start_date: string; end_date: string }[]) ?? []).catch(() => []),
      Promise.resolve(
        supabase.from('channel_inventory_restrictions')
          .select('room_category_id,availability,stop_sell')
          .eq('hotel_id', getCurrentHotelId())
          .eq('date', todayStr)
      ).then(({ data }) => (data as { room_category_id: string; availability: number; stop_sell: boolean }[]) ?? []).catch(() => []),
      Promise.resolve(
        supabase.from('booking_timeline')
          .select('id,hotel_id,reservation_id,entry_id,event_type,event_amount,event_data,status,event_description,performed_by,created_at')
          .eq('hotel_id', getCurrentHotelId())
          .order('created_at', { ascending: false })
          .limit(200)
      ).then(({ data }) => data ?? []).catch(() => []),
    ]);

    const prevStr = addDays(todayStr, -1);
    const prevReport = monthReports.find((r: DerivedReport) => r.report_date === prevStr);
    const prevClosing = prevReport ? prevReport.cash_closing : openingBalance;

    const otherDefault = todayOther ?? {
      report_date: todayStr, kitchen: 0, other_income: 0, housekeeping_supply: 0,
      other_expense: 0, salary_advance: 0, maintenance_bill: 0,
      cash_handover_md: 0, bank_cash_deposit: 0,
    };
    const todayPayments = reconcilePaymentLedger({
      timelineEvents: todayTimeline as any[],
      reservations: todayReservations as any[],
      roomChartEntries: todayEntries,
      hotelId: getCurrentHotelId(),
    });
    const todayReport = buildDerivedReport(
      todayStr, todayEntries, otherDefault, prevClosing, totalRooms,
      todayFinance.map((e: ExpenseEntry) => ({ category: e.category_name, amount: e.amount, payment_mode: e.payment_mode })),
      [
        ...todayRevenue.map((e: RevenueEntry) => ({ category: e.revenue_head, amount: e.amount, payment_mode: (e as any).payment_mode })),
        ...todayPosEntries,
      ],
      todayPayments,
    );

    const lastClosed = closeRecords.length > 0 ? closeRecords[0].business_date : null;

    // Authoritative Single Source of Truth: include all operational days up to todayStr
    // (never discard unclosed active days just because one historical day was closed)
    const activeRoomsList = allRooms.filter((r: Room) => r.is_active);
    const oooByRoomStatus = new Set(
      activeRoomsList
        .filter((r: Room) => {
          const hk = String(r.housekeeping_status || '').toLowerCase();
          const st = String(r.room_status || '').toLowerCase();
          return hk === 'out of order' || st === 'out of order';
        })
        .map((r: Room) => r.room_no.trim().toLowerCase()),
    );
    const oooRoomNos = new Set([
      ...oooByRoomStatus,
      ...todayBlocks.filter((b: { block_type: string; room_no: string }) => b.block_type === 'OutOfOrder').map((b: { room_no: string }) => b.room_no.trim().toLowerCase()),
    ]);
    const oooCount = oooRoomNos.size;
    const todayDateObj = new Date(todayStr + 'T00:00:00');
    const currentCalendarStr = getTodayLocal();
    const isViewingCurrentMonth = todayStr.slice(0, 7) === currentCalendarStr.slice(0, 7);
    const mtdPeriodDays = isViewingCurrentMonth
      ? Math.max(1, parseInt(todayStr.slice(8, 10), 10) || 1)
      : daysInMonth(year, month);
    const ytdPeriodDays = ytdDays(todayDateObj);

    const mtdReportsToUse = monthReports.filter((r: DerivedReport) => r.report_date <= todayStr);
    const mtdAgg = aggregateDerived(mtdReportsToUse, totalRooms, mtdPeriodDays, oooCount * mtdPeriodDays);

    const ytdReportsToUse = yearReports.filter((r: DerivedReport) => r.report_date <= todayStr);
    const ytdAgg = aggregateDerived(ytdReportsToUse, totalRooms, ytdPeriodDays, oooCount * ytdPeriodDays);

    const weekReports: DerivedReport[] = [];
    for (let i = 6; i >= 0; i--) {
      const wStr = addDays(todayStr, -i);
      const wr = monthReports.find((r: DerivedReport) => r.report_date === wStr)
        ?? (wStr === todayStr ? todayReport : null);
      if (wr) {
        weekReports.push(wr);
      } else {
        weekReports.push({
          report_date: wStr,
          day_status: 'open',
          report_version: 1,
          rooms_occupied: 0,
          complimentary_room: 0,
          room_sale_amount: 0,
          ota: 0,
          direct_walking: 0,
          corporate_agent: 0,
          phonebook: 0,
          kitchen: 0,
          other_income: 0,
          housekeeping_supply: 0,
          other_expense: 0,
          salary_advance: 0,
          maintenance_bill: 0,
          cash_handover_md: 0,
          bank_cash_deposit: 0,
          cash_closing: 0,
          cash: 0,
          bank: 0,
          pay_cash: 0,
          pay_bank: 0,
          pay_upi: 0,
          pay_card: 0,
          pay_advance: 0,
          pay_balance: 0,
          taxable_revenue: 0,
          gst_collected: 0,
          cgst: 0,
          sgst: 0,
          igst: 0,
          net_revenue: 0,
          invoice_total: 0,
          room_revenue: 0,
          fb_revenue: 0,
          misc_revenue: 0,
          finance_expenses: 0,
          finance_expense_by_category: [],
          other_revenue_entries: 0,
          other_revenue_by_category: [],
          departure: 0,
          expected_arrival: 0,
          expected_arr: 0,
        });
      }
    }

    const activeRooms = activeRoomsList;
    const occupiedRoomNos = new Set(todayEntries.map((e: RoomChartEntry) => e.room_no.trim().toLowerCase()));
    const reservedRoomNos = new Set(todayReservations.filter((r: { status: string; room_no: string }) => r.status === 'confirmed').map((r: { room_no: string }) => r.room_no.trim().toLowerCase()));
    const blockedRoomNos = new Set(todayBlocks.filter((b: { block_type: string; room_no: string }) => b.block_type === 'Blocked').map((b: { room_no: string }) => b.room_no.trim().toLowerCase()));
    const maintenanceRoomNos = new Set(todayBlocks.filter((b: { block_type: string; room_no: string }) => b.block_type === 'HouseUse').map((b: { room_no: string }) => b.room_no.trim().toLowerCase()));
    const roomPreview = {
      categories: allCategories.map((cat: RoomCategory) => {
        const catRooms = activeRooms.filter((r: Room) => r.category_id === cat.id);
        const catRoomNos = new Set(catRooms.map((r: Room) => r.room_no.trim().toLowerCase()));
        let occupied = 0, reserved = 0, blocked = 0, maintenance = 0, outOfOrder = 0;
        for (const rn of catRoomNos) {
          if (occupiedRoomNos.has(rn)) occupied++;
          else if (reservedRoomNos.has(rn)) reserved++;
          else if (blockedRoomNos.has(rn)) blocked++;
          else if (maintenanceRoomNos.has(rn)) maintenance++;
          else if (oooRoomNos.has(rn)) outOfOrder++;
        }
        const calcAvail = Math.max(0, catRooms.length - occupied - reserved - blocked - maintenance - outOfOrder);
        const restr = todayRestrictions.find((r: { room_category_id: string }) => r.room_category_id === cat.id);
        let manualAvailable = calcAvail;
        if (restr) {
          if (restr.stop_sell) manualAvailable = 0;
          else if (restr.availability !== undefined && restr.availability !== null && String(restr.availability) !== '') {
            const mVal = Number(restr.availability);
            if (!isNaN(mVal)) manualAvailable = Math.max(0, mVal);
          }
        }
        return { name: cat.name, total: catRooms.length, occupied, reserved, blocked, maintenance, outOfOrder, available: manualAvailable };
      }),
    };

    const arrivals = todayReservations.filter((r: { check_in_date: string; status: string }) => r.check_in_date === todayStr && r.status === 'confirmed').length;
    const departures = todayReservations.filter((r: { check_out_date: string; status: string }) => r.check_out_date === todayStr && r.status !== 'cancelled' && r.status !== 'no_show').length;
    const inHouse = todayEntries.length;
    const totalAuthoritativeAvailable = roomPreview.categories.reduce((sum: number, c: { available?: number }) => sum + (c.available ?? 0), 0);
    const available = roomPreview.categories.length > 0
      ? totalAuthoritativeAvailable
      : Math.max(0, activeRooms.length - inHouse - oooCount);

    // Live in-house folio due across currently active reservations & in-house room chart entries
    const inHouseResvDue = todayReservations.reduce((sum: number, r: { invoice_total?: number; rate?: number; nights?: number; advance_paid?: number; pay_cash?: number; pay_bank?: number; pay_upi?: number; pay_card?: number }) => {
      const inv = toNum(r.invoice_total) || (toNum(r.rate) * Math.max(1, toNum(r.nights) || 1));
      const paid = toNum(r.advance_paid) + toNum(r.pay_cash) + toNum(r.pay_bank) + toNum(r.pay_upi) + toNum(r.pay_card);
      return sum + Math.max(0, inv - paid);
    }, 0);
    const inHouseEntryDue = todayEntries.reduce((sum: number, e: RoomChartEntry) => {
      return sum + toNum(e.pay_balance);
    }, 0);
    const currentInHouseDue = Math.max(inHouseResvDue, inHouseEntryDue);

    const opsToday = {
      arrivals,
      departures,
      inHouse,
      available,
      occupied: inHouse,
      dueCheckouts: departures,
      todayCheckins: arrivals,
      inHouseDue: currentInHouseDue,
    };

    const combinedEntries: RoomChartEntry[] = (monthReports as unknown as { combinedEntries?: RoomChartEntry[] }).combinedEntries ?? [];
    const recon = reconcilePeriodFinances(
      combinedEntries,
      { start: monthStart, end: todayStr },
      currentInHouseDue,
      { fb: mtdAgg.fbRevenue, misc: mtdAgg.miscRevenue, other: mtdAgg.otherRevenueEntries }
    );

    const totalMtdCollections = (mtdAgg.payCash ?? 0) + (mtdAgg.payBank ?? 0) + (mtdAgg.payUpi ?? 0) + (mtdAgg.payCard ?? 0);
    const totalYtdCollections = (ytdAgg.payCash ?? 0) + (ytdAgg.payBank ?? 0) + (ytdAgg.payUpi ?? 0) + (ytdAgg.payCard ?? 0);

    return {
      settings: s,
      today: todayReport,
      mtd: {
        roomRevenue: mtdAgg.roomRevenue,
        totalRevenue: mtdAgg.totalRevenue,
        totalCollections: totalMtdCollections,
        occ: mtdAgg.occ,
        arr: mtdAgg.arr,
        revpar: mtdAgg.revpar,
        roomNights: mtdAgg.roomsSold,
        cash: mtdAgg.cash,
        bank: mtdAgg.bank,
        totalExpenses: mtdAgg.totalExpenses,
        netIncome: mtdAgg.totalRevenue - mtdAgg.totalExpenses,
        payCash: mtdAgg.payCash,
        payUpi: mtdAgg.payUpi,
        payCard: mtdAgg.payCard,
        payBank: mtdAgg.payBank,
        payAdvance: mtdAgg.payAdvance,
        payBalance: mtdAgg.payBalance,
        currentInHouseDue,
        earnedRevenueCollected: recon.earnedRevenueCollected,
        earnedRevenueOutstanding: recon.earnedRevenueOutstanding,
        timingDifference: recon.timingDifference,
        collectionsForOtherPeriods: recon.collectionsForOtherPeriods,
        ota: mtdAgg.ota,
        direct: mtdAgg.direct,
        corp: mtdAgg.corp,
        phone: mtdAgg.phone,
        fbRevenue: mtdAgg.fbRevenue,
        miscRevenue: mtdAgg.miscRevenue,
        otherRevenue: mtdAgg.otherRevenueEntries,
        expenseByCategory: mtdAgg.financeExpenseByCategory,
      },
      ytd: {
        roomRevenue: ytdAgg.roomRevenue,
        totalRevenue: ytdAgg.totalRevenue,
        totalCollections: totalYtdCollections,
        occ: ytdAgg.occ,
        arr: ytdAgg.arr,
        revpar: ytdAgg.revpar,
        roomNights: ytdAgg.roomsSold,
        cash: ytdAgg.cash,
        bank: ytdAgg.bank,
        totalExpenses: ytdAgg.totalExpenses,
        netIncome: ytdAgg.totalRevenue - ytdAgg.totalExpenses,
        payCash: ytdAgg.payCash,
        payUpi: ytdAgg.payUpi,
        payCard: ytdAgg.payCard,
        payBank: ytdAgg.payBank,
      },
      weekReports,
      lastClosedDate: lastClosed,
      ranking,
      roomPreview,
      opsToday,
    };
  } catch (err) {
    console.error('[getOperationsBoardData] Real dashboard data fetch failed:', err);
    throw err;
  }
};

export const getDashboardSummary = async (targetDate?: string, forceRefresh = false): Promise<DashboardSummary> => {
  let hotelId = '';
  try {
    hotelId = getCurrentHotelId();
  } catch {
    // Hotel context may still be resolving
  }
  const date = targetDate || getTodayLocal();
  const cacheKey = ['hotel', hotelId, 'dashboardSummary', date] as const;

  if (forceRefresh) {
    queryClient.removeQueries({ queryKey: cacheKey });
  }

  return queryClient.fetchQuery({
    queryKey: cacheKey,
    queryFn: () => getOperationsBoardData(date),
    staleTime: 30_000,
  });
};




// ── Close Day Engine ──────────────────────────────────────────────────────────

import type {
  DayCloseRecord, DayCloseAuditLog, DailyReportSnapshot,
  MtdYtdData, CashFlowData, CloseDayResult,
} from './types';

// Get the day close record for a business date
export const getDayCloseRecord = async (businessDate: string): Promise<DayCloseRecord | null> => {
  const { data, error } = await supabase
    .from('day_close_records')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .eq('business_date', businessDate)
    .maybeSingle();
  if (error) throw error;
  return data as DayCloseRecord | null;
};

// Validate entries before closing the day
export const validateDayForClose = async (businessDate: string): Promise<string[]> => {
  const warnings: string[] = [];
  const entries = await getRoomChart(businessDate);
  for (const e of entries) {
    if (e.is_complimentary) continue;
    if (!e.guest_name?.trim()) warnings.push(`Room ${e.room_no}: Missing guest name`);
    if (toNum(e.room_rate) <= 0 && toNum(e.total) <= 0) warnings.push(`Room ${e.room_no}: No tariff entered`);
    if (!e.company?.trim()) warnings.push(`Room ${e.room_no}: Missing booking source`);
    if (!e.pay_mode?.trim()) warnings.push(`Room ${e.room_no}: Missing payment mode`);
    if (!e.gst_type) warnings.push(`Room ${e.room_no}: Missing GST type`);
  }
  return warnings;
};

// Close Day: freeze, generate report, MTD/YTD, cash flow, snapshot
export const closeDay = async (
  businessDate: string, performedBy: string,
): Promise<CloseDayResult> => {
  const hotelId = getCurrentHotelId();
  const settings = await getSettings();
  const totalRooms = settings.total_rooms;

  // Check if already closed
  const existing = await getDayCloseRecord(businessDate);
  if (existing?.status === 'closed') {
    throw new Error('This business date is already closed. Reopen it first.');
  }

  // Validate
  const warnings = await validateDayForClose(businessDate);

  // Generate the daily report
  const report = await getDerivedReport(businessDate, totalRooms, settings.opening_cash_balance);

  // Get previous day's MTD/YTD
  const prevDate = new Date(businessDate + 'T00:00:00');
  prevDate.setDate(prevDate.getDate() - 1);
  const prevStr = prevDate.toISOString().slice(0, 10);

  const prevMtdYtd = await getMtdYtd(prevStr);
  const prevMtd = prevMtdYtd?.mtd_data ?? null;
  const prevYtd = prevMtdYtd?.ytd_data ?? null;

  // Calculate MTD days (days from start of month to this date)
  const monthStart = `${businessDate.slice(0, 8)}01`;
  const mtdDays = Math.max(1, Math.round(
    (new Date(businessDate).getTime() - new Date(monthStart).getTime()) / 86400000
  ) + 1);

  // Calculate YTD days (days from Jan 1 to this date)
  const yearStart = `${businessDate.slice(0, 4)}-01-01`;
  const ytdDays = Math.max(1, Math.round(
    (new Date(businessDate).getTime() - new Date(yearStart).getTime()) / 86400000
  ) + 1);

  const { mtd, ytd } = buildMtdYtdFromDaily(report, prevMtd, prevYtd, totalRooms, mtdDays, ytdDays);

  // Cash flow
  const openingCash = report.cash_closing - toNum(report.pay_cash) + toNum(report.housekeeping_supply) + toNum(report.other_expense) + toNum(report.maintenance_bill) + toNum(report.finance_expenses) + toNum(report.salary_advance) + toNum(report.cash_handover_md) + toNum(report.bank_cash_deposit);
  const cashFlow = buildCashFlow(openingCash, report);
  cashFlow.cash_closing = report.cash_closing;

  // Report version
  const reportVersion = (existing?.report_version ?? 0) + 1;

  // 1. Upsert day_close_records
  const closePayload = {
    hotel_id: hotelId,
    business_date: businessDate,
    status: 'closed' as const,
    closed_by: performedBy,
    closed_at: new Date().toISOString(),
    report_version: reportVersion,
    cash_closing: report.cash_closing,
    opening_cash_next_day: report.cash_closing,
  };
  if (existing) {
    const { error } = await supabase
      .from('day_close_records')
      .update({ ...closePayload, updated_at: new Date().toISOString(), reopened_by: null, reopened_at: null, reopen_reason: null })
      .eq('id', existing.id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('day_close_records').insert(closePayload);
    if (error) throw error;
  }

  // 2. Insert audit log
  const { error: auditErr } = await supabase.from('day_close_audit_log').insert({
    hotel_id: hotelId,
    business_date: businessDate,
    action: 'close',
    performed_by: performedBy,
    old_values: existing ? { status: existing.status, report_version: existing.report_version } : null,
    new_values: { status: 'closed', report_version: reportVersion },
    report_version: reportVersion,
  });
  if (auditErr) throw auditErr;

  // 3. Upsert daily_report_snapshot
  const snapshotPayload = {
    hotel_id: hotelId,
    business_date: businessDate,
    report_version: reportVersion,
    report_data: report,
    mtd_data: mtd,
    ytd_data: ytd,
    cash_flow_data: cashFlow,
    generated_by: performedBy,
  };
  // Delete old snapshots for this date (keep only latest version)
  await supabase.from('daily_report_snapshots')
    .delete()
    .eq('hotel_id', hotelId)
    .eq('business_date', businessDate)
    .lt('report_version', reportVersion);
  const { error: snapErr } = await supabase.from('daily_report_snapshots').insert(snapshotPayload);
  if (snapErr) throw snapErr;

  // 4. Upsert MTD/YTD store
  const mtdYtdPayload = {
    hotel_id: hotelId,
    business_date: businessDate,
    mtd_data: mtd,
    ytd_data: ytd,
    updated_at: new Date().toISOString(),
  };
  const { data: existingMtd } = await supabase
    .from('mtd_ytd_store')
    .select('id')
    .eq('hotel_id', hotelId)
    .eq('business_date', businessDate)
    .maybeSingle();
  if (existingMtd) {
    await supabase.from('mtd_ytd_store').update(mtdYtdPayload).eq('id', (existingMtd as { id: string }).id);
  } else {
    await supabase.from('mtd_ytd_store').insert(mtdYtdPayload);
  }

  // 5. Upsert cash flow store
  const cashFlowPayload = {
    hotel_id: hotelId,
    business_date: businessDate,
    ...cashFlow,
    updated_at: new Date().toISOString(),
  };
  const { data: existingCash } = await supabase
    .from('cash_flow_store')
    .select('id')
    .eq('hotel_id', hotelId)
    .eq('business_date', businessDate)
    .maybeSingle();
  if (existingCash) {
    await supabase.from('cash_flow_store').update(cashFlowPayload).eq('id', (existingCash as { id: string }).id);
  } else {
    await supabase.from('cash_flow_store').insert(cashFlowPayload);
  }

  return {
    success: true,
    business_date: businessDate,
    report,
    mtd,
    ytd,
    cash_flow: cashFlow,
    report_version: reportVersion,
    warnings,
  };
};

// Reopen Day: unlock, audit, regenerate
export const reopenDay = async (
  businessDate: string, performedBy: string, reason: string,
): Promise<CloseDayResult> => {
  const hotelId = getCurrentHotelId();
  const existing = await getDayCloseRecord(businessDate);
  if (!existing || existing.status !== 'closed') {
    throw new Error('This business date is not closed.');
  }
  if (!reason.trim()) throw new Error('A reason is required to reopen a closed day.');

  // Capture old values for audit
  const oldValues = {
    status: existing.status,
    report_version: existing.report_version,
    cash_closing: existing.cash_closing,
  };

  // Update status to reopened
  const { error: updateErr } = await supabase
    .from('day_close_records')
    .update({
      status: 'reopened',
      reopened_by: performedBy,
      reopened_at: new Date().toISOString(),
      reopen_reason: reason.trim(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', existing.id);
  if (updateErr) throw updateErr;

  // Insert audit log
  const { error: auditErr } = await supabase.from('day_close_audit_log').insert({
    hotel_id: hotelId,
    business_date: businessDate,
    action: 'reopen',
    performed_by: performedBy,
    reason: reason.trim(),
    old_values: oldValues,
    new_values: { status: 'reopened' },
    report_version: existing.report_version,
  });
  if (auditErr) throw auditErr;

  // Regenerate report, MTD, YTD
  const result = await closeDay(businessDate, performedBy);
  return result;
};

// Dynamically compute MTD and YTD from authoritative month & year reports up to businessDate
export const computeDynamicMtdYtd = async (
  businessDate: string
): Promise<{ mtd_data: MtdYtdData; ytd_data: MtdYtdData } | null> => {
  const settings = await getSettings();
  const totalRooms = settings.total_rooms;
  const openingBalance = settings.opening_cash_balance;

  const year = parseInt(businessDate.slice(0, 4), 10);
  const month = parseInt(businessDate.slice(5, 7), 10);

  const [monthReports, yearReports] = await Promise.all([
    getDerivedReportsForMonth(year, month, totalRooms, openingBalance),
    getDerivedReportsForYear(year, totalRooms, openingBalance),
  ]);

  const mtdRelevant = (monthReports || []).filter((r) => r.report_date <= businessDate);
  const ytdRelevant = (yearReports || []).filter((r) => r.report_date <= businessDate);
  if (mtdRelevant.length === 0 && ytdRelevant.length === 0) {
    return null;
  }

  const mtdDaysCount = Math.max(1, parseInt(businessDate.slice(8, 10), 10) || 1);
  const ytdDaysCount = ytdDays(new Date(businessDate + 'T00:00:00'));

  const buildFromAgg = (reportsList: DerivedReport[], pDays: number): MtdYtdData => {
    const agg = aggregateDerived(reportsList, totalRooms, pDays);
    return {
      total_rooms: totalRooms,
      rooms_sold: agg.roomsSold,
      complimentary: agg.complimentary,
      day_use: agg.dayUseRoom,
      room_revenue: agg.roomRevenue,
      fb_revenue: agg.fbRevenue + toNum(agg.otherRevenueEntries),
      misc_revenue: agg.miscRevenue,
      total_revenue: agg.totalRevenue,
      cash_collection: agg.payCash,
      upi: agg.payUpi,
      card: agg.payCard,
      bank: agg.payBank,
      ota: agg.ota,
      corporate: agg.corp,
      phone_booking: agg.phone,
      expenses: agg.totalExpenses,
      gst: agg.gstCollected,
      electricity_units: 0,
      arr: agg.arr,
      occupancy: agg.occ,
      revpar: agg.revpar,
    };
  };

  return {
    mtd_data: buildFromAgg(mtdRelevant, mtdDaysCount),
    ytd_data: buildFromAgg(ytdRelevant, ytdDaysCount),
  };
};

// Get MTD/YTD dynamically reconciled from authoritative source of truth (never stale closed snapshots alone)
export const getMtdYtd = async (businessDate: string): Promise<{ mtd_data: MtdYtdData; ytd_data: MtdYtdData } | null> => {
  const dynamic = await computeDynamicMtdYtd(businessDate);
  if (dynamic) return dynamic;
  const { data, error } = await supabase
    .from('mtd_ytd_store')
    .select('mtd_data, ytd_data')
    .eq('hotel_id', getCurrentHotelId())
    .eq('business_date', businessDate)
    .maybeSingle();
  if (error) throw error;
  return data ? (data as { mtd_data: MtdYtdData; ytd_data: MtdYtdData }) : null;
};

// Get daily report snapshot
export const getDailyReportSnapshot = async (businessDate: string): Promise<DailyReportSnapshot | null> => {
  const { data, error } = await supabase
    .from('daily_report_snapshots')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .eq('business_date', businessDate)
    .order('report_version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data as DailyReportSnapshot | null;
};

// Get audit log for a business date
export const getDayCloseAuditLog = async (businessDate: string): Promise<DayCloseAuditLog[]> => {
  const { data, error } = await supabase
    .from('day_close_audit_log')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .eq('business_date', businessDate)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return (data as DayCloseAuditLog[]) ?? [];
};

// ---- GST report export audit ----

export const logGstExport = async (
  selectedMonth: string,
  exportType: 'pdf' | 'excel' | 'print',
  bookingCount: number,
): Promise<void> => {
  const { data: userData } = await supabase.auth.getUser();
  const userId = userData.user?.id ?? null;
  const userEmail = userData.user?.email ?? null;
  const { error } = await supabase.from('gst_report_exports').insert({
    hotel_id: getCurrentHotelId(),
    selected_month: selectedMonth,
    export_type: exportType,
    performed_by: userId,
    performed_by_email: userEmail,
    booking_count: bookingCount,
  });
  if (error) throw error;
};

// Get cash flow from store
export const getCashFlow = async (businessDate: string): Promise<CashFlowData | null> => {
  const { data, error } = await supabase
    .from('cash_flow_store')
    .select('*')
    .eq('hotel_id', getCurrentHotelId())
    .eq('business_date', businessDate)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const d = data as Record<string, number | string>;
  return {
    opening_cash: toNum(d.opening_cash),
    cash_collection: toNum(d.cash_collection),
    cash_expenses: toNum(d.cash_expenses),
    salary_advance: toNum(d.salary_advance),
    cash_handover: toNum(d.cash_handover),
    bank_deposit: toNum(d.bank_deposit),
    cash_closing: toNum(d.cash_closing),
  };
};

export const getEnabledHotelFeatures = async (): Promise<Record<string, boolean>> => {
  const hotelId = getCurrentHotelId();
  if (!hotelId) return {};
  try {
    const { data, error } = await supabase
      .from('hotel_features')
      .select('module_key, is_enabled')
      .eq('hotel_id', hotelId);
    if (error) return {};
    const map: Record<string, boolean> = {};
    for (const r of data ?? []) {
      map[r.module_key] = Boolean(r.is_enabled);
    }
    return map;
  } catch {
    return {};
  }
};

export * from './api-revenue';


