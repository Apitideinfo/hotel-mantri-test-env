import { useState, useMemo, useEffect, useRef } from 'react';
import {
  X, Loader2, Calendar, BedDouble, ChevronDown, Check,
  Users, Wallet, Banknote, Smartphone, CreditCard, AlertCircle,
  User, Phone, Mail, MapPin, FileText, Settings,
  CheckCircle2, MessageCircle, Mail as MailIcon, PlusCircle, Lock, RefreshCw,
  Sparkles, ShieldCheck, Tag, ArrowRight, IndianRupee,
} from 'lucide-react';
import { CelebrationBurst } from './ui/CelebrationBurst';
import type {
  HotelSettings, CompanySource, RoomCategory, Room, SourceCategory,
  MealPlan, GstType, GstSlab,
} from '@/lib/types';
import { SOURCE_CATEGORIES, MEAL_PLANS, GST_TYPES, GST_SLABS, groupRoomsByCategory, compareRoomNo } from '@/lib/types';
import {
  getExtraPersonOptionsForCategory,
  getCategoryExtraPersonCharges,
  calcExtraPersonPerNightTotal,
  type ExtraPersonKey,
  type ExtraPersonSelection,
} from '@/lib/extraPerson';
import { isValidEmail, type ReservationInput } from '@/lib/types-reservations';
import { fmtMoney, fmtInt, toNum, calcGstFull, addDays, calcStayNights } from '@/lib/calc';
import { apiFetch } from '@/lib/api-fetch';
import { supabase } from '@/lib/supabase';
import { validateReservationForm, buildReservationInputs } from '@/lib/reservationFormHelpers';
import { formatBookingId, getHotelBookingPrefix, getHotelFileSlug } from '@/lib/bookingId';
import {
  ALL_SOURCE_TYPES,
  synchronizeSourceAndType,
  getCompatibleSourcesForType,
  getSourceTypeFromCategory,
  type SourceType,
} from '@/lib/sourceClassification';

interface NewBookingModalProps {
  rooms: Room[];
  categories: RoomCategory[];
  sources: CompanySource[];
  settings: HotelSettings | null;
  defaultDate: string;
  preselectRoom?: string;
  preselectCheckIn?: string;
  preselectCheckOut?: string;
  saving: boolean;
  onClose: () => void;
  onSave: (input: ReservationInput | ReservationInput[]) => Promise<any> | any;
}

export const NewBookingModal = ({
  rooms, categories, sources, settings, defaultDate,
  preselectRoom, preselectCheckIn, preselectCheckOut,
  saving, onClose, onSave,
}: NewBookingModalProps) => {
  // Prevent background page from scrolling & handle Escape modal dismissal
  useEffect(() => {
    const originalStyle = window.getComputedStyle(document.body).overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmittingRef.current) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = originalStyle;
    };
  }, [onClose]);

  const initialRoomNos = useMemo<string[]>(() => {
    if (!preselectRoom || !preselectRoom.trim()) return [];
    return [preselectRoom.trim()];
  }, [preselectRoom]);

  const isSubmittingRef = useRef(false);
  const [roomNos, setRoomNos] = useState<string[]>(initialRoomNos);
  const [guestName, setGuestName] = useState('');
  const [phone, setPhone] = useState('');
  const [countryCode, setCountryCode] = useState('+91');
  const [email, setEmail] = useState('');
  const [checkIn, setCheckIn] = useState(preselectCheckIn ?? defaultDate);
  const [checkOut, setCheckOut] = useState(preselectCheckOut ?? addDays(preselectCheckIn ?? defaultDate, 1));
  const [rate, setRate] = useState<number | ''>('');
  const [roomRates, setRoomRates] = useState<Record<string, number>>({});
  const [sourceName, setSourceName] = useState('Direct');
  const [sourceType, setSourceType] = useState<SourceType>('Direct');
  const [sourceCat, setSourceCat] = useState<SourceCategory>('Direct/Walking');

  // Synchronized source/type handlers ensuring immediate bidirectional consistency
  const handleSourceNameChange = (newSource: string) => {
    const sync = synchronizeSourceAndType({
      source: newSource,
      type: sourceType,
      hotelSources: sources,
      changedField: 'source',
    });
    setSourceName(sync.source);
    setSourceType(sync.type);
    setSourceCat(sync.category);
  };

  const handleSourceTypeChange = (newType: SourceType) => {
    const sync = synchronizeSourceAndType({
      source: sourceName,
      type: newType,
      hotelSources: sources,
      changedField: 'type',
    });
    setSourceName(sync.source);
    setSourceType(sync.type);
    setSourceCat(sync.category);
  };

  const handleSourceCatChange = (newCat: SourceCategory) => {
    const compType = getSourceTypeFromCategory(newCat);
    const sync = synchronizeSourceAndType({
      source: sourceName,
      type: compType,
      hotelSources: sources,
      changedField: 'type',
    });
    setSourceName(sync.source);
    setSourceType(sync.type);
    setSourceCat(newCat);
  };

  const compatibleSources = useMemo(() => {
    return getCompatibleSourcesForType(sourceType, sources);
  }, [sourceType, sources]);
  const [payMode, setPayMode] = useState('Cash');
  const [payCash, setPayCash] = useState<number | ''>('');
  const [payUpi, setPayUpi] = useState<number | ''>('');
  const [payCard, setPayCard] = useState<number | ''>('');
  const [payBank, setPayBank] = useState<number | ''>('');
  const [paymentRef, setPaymentRef] = useState('');
  const [discount, setDiscount] = useState<number | ''>('');
  const [mealPlan, setMealPlan] = useState<MealPlan>('EP');
  const hasTouchedGstRef = useRef(false);
  const [allowGstExempt, setAllowGstExempt] = useState(false);
  const [gstType, setGstType] = useState<GstType>(() =>
    settings?.gst_registered ? ((settings.gst_mode as GstType) || 'Exclusive') : 'No Scope'
  );
  const [gstSlab, setGstSlab] = useState<GstSlab>(() =>
    settings?.gst_registered ? ((Number(settings.default_gst_slab) > 0 ? settings.default_gst_slab : 12) as GstSlab) : 0
  );
  useEffect(() => {
    if (!hasTouchedGstRef.current && settings?.gst_registered) {
      setGstType((settings.gst_mode as GstType) || 'Exclusive');
      setGstSlab((Number(settings.default_gst_slab) > 0 ? settings.default_gst_slab : 12) as GstSlab);
    }
  }, [settings]);
  const [adults, setAdults] = useState<number | ''>(1);
  const [children, setChildren] = useState<number | ''>(0);
  const [remarks, setRemarks] = useState('');
  const [internalNote, setInternalNote] = useState('');
  const [guestAddress, setGuestAddress] = useState('');
  const [guestType, setGuestType] = useState('');
  const [companyGst, setCompanyGst] = useState('');
  const [createdBy, setCreatedBy] = useState('');
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('all');
  const [selectedExtraPersons, setSelectedExtraPersons] = useState<Partial<Record<ExtraPersonKey, number>>>({});
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState<ReservationInput[] | null>(null);
  const [savedReservationId, setSavedReservationId] = useState<string | null>(null);
  const [confirmationToken, setConfirmationToken] = useState<string | null>(null);
  const [emailStatus, setEmailStatus] = useState<'EMAIL_SENT' | 'EMAIL_FAILED' | 'EMAIL_NOT_CONFIGURED' | null>(null);
  const [emailDelivery, setEmailDelivery] = useState<{ recipientEmail?: string; error?: string } | null>(null);

  const selectedRooms = useMemo(
    () => rooms.filter((r) => roomNos.some(n => (n || '').trim().toLowerCase() === (r.room_no || '').trim().toLowerCase())),
    [rooms, roomNos],
  );

  const activeExtraCategory = useMemo(() => {
    if (selectedCategoryFilter !== 'all') {
      return categories.find((c) => c.id === selectedCategoryFilter);
    }
    if (selectedRooms.length > 0) {
      return categories.find((c) => c.id === selectedRooms[0].category_id);
    }
    return undefined;
  }, [selectedCategoryFilter, selectedRooms, categories]);

  const activeExtraPersonOptions = useMemo(
    () => getExtraPersonOptionsForCategory(activeExtraCategory?.name),
    [activeExtraCategory],
  );

  const extraPersonDetails: ExtraPersonSelection[] = useMemo(() => {
    return activeExtraPersonOptions
      .filter((opt) => selectedExtraPersons[opt.key] !== undefined)
      .map((opt) => ({
        key: opt.key,
        label: opt.label,
        charge: toNum(selectedExtraPersons[opt.key]),
      }));
  }, [activeExtraPersonOptions, selectedExtraPersons]);

  const extraPersonPerNight = useMemo(
    () => calcExtraPersonPerNightTotal(extraPersonDetails),
    [extraPersonDetails],
  );

  const nights = useMemo(() => {
    return calcStayNights(checkIn, checkOut);
  }, [checkIn, checkOut]);

  const roomTariffSubtotal = roomNos.reduce((sum, no) => {
    const cleanNo = (no || '').trim();
    const rRate = roomRates[cleanNo] !== undefined ? roomRates[cleanNo] : toNum(rate);
    return sum + rRate * nights;
  }, 0);
  const extraPersonSubtotal = extraPersonPerNight * nights * Math.max(1, roomNos.length);
  const subtotal = roomTariffSubtotal + extraPersonSubtotal;
  const afterDiscount = Math.max(0, subtotal - toNum(discount));
  const { taxable: _taxable, gst, invoiceTotal } = calcGstFull(afterDiscount, gstType, gstSlab);
  const totalReceived = toNum(payCash) + toNum(payUpi) + toNum(payCard) + toNum(payBank);
  const balance = Math.max(0, invoiceTotal - totalReceived);

  const toggleRoom = (rawNo: string) => {
    const no = (rawNo || '').trim();
    if (!no) return;

    setRoomNos(prev => {
      const seen = new Set<string>();
      const cleanPrev: string[] = [];
      for (const n of prev) {
        const trimmed = (n || '').trim();
        const k = trimmed.toLowerCase();
        if (trimmed && !seen.has(k)) {
          seen.add(k);
          cleanPrev.push(trimmed);
        }
      }
      const isRemoving = cleanPrev.some(n => n.toLowerCase() === no.toLowerCase());
      const newNos = isRemoving
        ? cleanPrev.filter(n => n.toLowerCase() !== no.toLowerCase())
        : [...cleanPrev, no];

      if (isRemoving) {
        setRoomRates(rates => {
          const next = { ...rates };
          delete next[no];
          Object.keys(next).forEach(k => {
            if (k.toLowerCase() === no.toLowerCase()) delete next[k];
          });
          return next;
        });
      } else {
        const r = rooms.find((rm) => (rm.room_no || '').trim().toLowerCase() === no.toLowerCase());
        const cat = categories.find((c) => c.id === r?.category_id);
        const rTariff = toNum(rate) > 0 ? toNum(rate) : (cat?.default_tariff ?? r?.default_tariff ?? 0);
        if (newNos.length === 1 && rate === '') {
          setRate(rTariff);
        }
        setRoomRates(rates => ({ ...rates, [no]: rTariff }));
      }
      return newNos;
    });
  };

  const groupedRooms = useMemo(() => {
    const blocked = new Set(['out of order', 'maintenance', 'blocked', 'out of service']);
    const active = rooms.filter((r) => {
      if (!r.is_active) return false;
      const st = String(r.room_status || '').toLowerCase();
      const hk = String(r.housekeeping_status || '').toLowerCase();
      return !blocked.has(st) && !blocked.has(hk);
    });
    const sorted = [...active].sort((a, b) => compareRoomNo(a.room_no, b.room_no));
    return groupRoomsByCategory(sorted, categories);
  }, [rooms, categories]);

  const validateForm = (): boolean => {
    const res = validateReservationForm({
      guestName,
      email,
      roomNos,
      checkIn,
      checkOut,
    });
    if (!res.valid) {
      setError(res.error);
      setEmailError(res.emailError);
      return false;
    }
    setError(null);
    setEmailError(null);
    return true;
  };

  const buildInputs = (): ReservationInput[] => {
    return buildReservationInputs({
      roomNos,
      guestName,
      phone,
      countryCode,
      email,
      guestAddress,
      guestType,
      companyGst,
      checkIn,
      checkOut,
      nights,
      rate,
      roomRates,
      sourceCat,
      sourceName,
      payMode,
      payCash,
      payUpi,
      payCard,
      payBank,
      totalReceived,
      paymentRef,
      discount,
      mealPlan,
      gstType,
      gstSlab,
      adults,
      children,
      remarks,
      internalNote,
      createdBy,
      rooms,
      categories,
      extraPersonDetails,
    });
  };

  const [retryingEmail, setRetryingEmail] = useState(false);
  const [downloadingVoucher, setDownloadingVoucher] = useState(false);

  const handleDownloadVoucher = async () => {
    if (!savedReservationId) return;
    setDownloadingVoucher(true);
    try {
      let token: string | undefined;
      try {
        const { data: { session } } = await supabase.auth.getSession();
        token = session?.access_token;
      } catch {
        // ignore
      }

      const headers: HeadersInit = {};
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      } else if (confirmationToken) {
        headers['x-guest-token'] = confirmationToken;
      }

      // M6: Guest token is passed in X-Guest-Token header to prevent URL credential exposure
      const url = `/api/reservations/${savedReservationId}/confirmation/pdf`;
      const res = await fetch(url, { headers });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.message || `Failed to fetch voucher (${res.status})`);
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      const hotelSlug = getHotelFileSlug(settings?.hotel_name);
      const hotelPrefix = getHotelBookingPrefix(settings?.hotel_name);
      const downloadName = `${hotelSlug}-Voucher-${hotelPrefix}-${savedReservationId.slice(0, 8).toUpperCase()}.pdf`;
      a.download = downloadName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
    } catch (err: any) {
      console.error('[NewBookingModal] Download voucher error:', err);
      setError(err?.message || 'Failed to download reservation voucher.');
    } finally {
      setDownloadingVoucher(false);
    }
  };

  const handleRetryEmail = async () => {
    if (!savedReservationId) return;
    setRetryingEmail(true);
    try {
      const res = await apiFetch(`/api/reservations/${savedReservationId}/confirmation/send-email`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (res.success) {
        setEmailStatus('EMAIL_SENT');
        setEmailDelivery({ recipientEmail: email.trim() });
      } else {
        setEmailStatus('EMAIL_FAILED');
        setEmailDelivery({ recipientEmail: email.trim(), error: res.message });
      }
    } catch (err: any) {
      setEmailStatus('EMAIL_FAILED');
      setEmailDelivery({ recipientEmail: email.trim(), error: err?.message });
    } finally {
      setRetryingEmail(false);
    }
  };

  const handleConfirm = async () => {
    if (isSubmittingRef.current || submitting || saving) return;
    if (!validateForm()) return;
    isSubmittingRef.current = true;
    const inputs = buildInputs();
    setSubmitting(true);
    setError(null);
    try {
      const result = await onSave(inputs);
      const savedList = Array.isArray(result) ? result : [];
      const firstSaved = savedList[0];
      if (firstSaved?.id) setSavedReservationId(firstSaved.id);
      if (firstSaved?.confirmation_token || firstSaved?.confirmationToken) {
        setConfirmationToken(firstSaved.confirmation_token || firstSaved.confirmationToken);
      }
      if (firstSaved?._emailStatus) {
        setEmailStatus(firstSaved._emailStatus as any);
        setEmailDelivery(firstSaved._emailDelivery || { recipientEmail: email.trim() });
      }
      setSuccess(inputs);
    } catch (err: any) {
      console.error('[NewBookingModal] Save error:', err);
      setError(err?.message || 'Failed to create reservation. Please verify room availability.');
    } finally {
      setSubmitting(false);
      isSubmittingRef.current = false;
    }
  };

  // ── Success Modal View (Celebratory Congratulations Popup) ──
  if (success) {
    const bookingIdentifier = savedReservationId || success[0].group_id || '';
    const confirmNo = formatBookingId(bookingIdentifier, settings?.hotel_name, true);
    const recipientEmail = emailDelivery?.recipientEmail || email.trim();
    const isMultiRoom = success.length > 1;

    return (
      <>
        {/* Celebration Particle Fountains (Phuljhadiyan Effect) */}
        <CelebrationBurst active={true} durationMs={5000} />

        <div className="fixed inset-0 bg-slate-950/75 backdrop-blur-sm z-50 transition-opacity animate-in fade-in duration-200" onClick={onClose} />
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg pointer-events-auto overflow-hidden border border-slate-200/80 animate-in zoom-in-95 duration-200">
            {/* Top decorative gradient banner (Deep Navy + Blue Sapphire) */}
            <div className="bg-gradient-to-r from-slate-950 via-slate-900 to-blue-950 px-6 pt-7 pb-6 text-white text-center relative overflow-hidden">
              <div className="absolute top-0 right-0 -mr-6 -mt-6 w-32 h-32 rounded-full bg-blue-500/20 blur-2xl pointer-events-none" />
              <div className="absolute bottom-0 left-0 -ml-6 -mb-6 w-32 h-32 rounded-full bg-indigo-500/20 blur-2xl pointer-events-none" />
              
              <div className="w-16 h-16 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-500 border border-white/20 text-white flex items-center justify-center mx-auto mb-3 shadow-xl ring-4 ring-white/10 animate-bounce">
                <Sparkles className="w-8 h-8 text-amber-300 drop-shadow-md" />
              </div>
              
              <span className="px-3.5 py-1 rounded-full text-[11px] font-extrabold uppercase tracking-widest bg-blue-500/20 border border-blue-400/30 text-blue-200 inline-block mb-1.5 shadow-xs">
                {isMultiRoom ? `Multi-Room Group Booking (${success.length} Rooms)` : 'Confirmed Reservation'}
              </span>
              <h2 className="text-2xl font-black text-white tracking-tight">
                🎉 Congratulations!
              </h2>
              <p className="text-xs text-blue-100/90 font-medium mt-0.5">
                Reservation created and registered successfully in hotel records
              </p>
            </div>

            <div className="px-6 py-5 text-center">
              {confirmNo && (
                <div className="flex items-center justify-center gap-2 mb-3.5">
                  <span className="text-xs font-mono text-blue-700 font-extrabold bg-blue-50 border border-blue-200/80 px-3.5 py-1 rounded-xl shadow-xs">
                    Booking ID: {confirmNo}
                  </span>
                  {isMultiRoom && (
                    <span className="text-[11px] font-extrabold text-indigo-700 bg-indigo-50 border border-indigo-200/80 px-2.5 py-1 rounded-xl">
                      {success.length} Rooms
                    </span>
                  )}
                </div>
              )}

              {/* Email delivery status badge */}
              {emailStatus && (
                <div className={`mb-4 mx-auto max-w-sm rounded-xl px-3.5 py-2 text-xs font-bold flex items-center gap-2 text-left ${
                  emailStatus === 'EMAIL_SENT'
                    ? 'bg-emerald-50 border border-emerald-300 text-emerald-800'
                    : emailStatus === 'EMAIL_NOT_CONFIGURED'
                    ? 'bg-amber-50 border border-amber-300 text-amber-800'
                    : 'bg-rose-50 border border-rose-300 text-rose-800'
                }`}>
                  {emailStatus === 'EMAIL_SENT' ? (
                    <><CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" /><span>Confirmation email sent to {recipientEmail}</span></>
                  ) : emailStatus === 'EMAIL_NOT_CONFIGURED' ? (
                    <><AlertCircle className="w-4 h-4 shrink-0 text-amber-600" /><span>Email not configured — PDF voucher ready to download</span></>
                  ) : (
                    <><AlertCircle className="w-4 h-4 shrink-0 text-rose-600" /><span>Confirmation email could not be sent to {recipientEmail}</span></>
                  )}
                </div>
              )}

              <div className="bg-slate-50/80 rounded-2xl p-4 text-left space-y-2.5 border border-slate-200 text-xs shadow-inner">
                <SuccessRow label="Guest Name" value={success[0].guest_name} bold />
                <SuccessRow label="Allocated Rooms" value={success.map(s => `Room ${s.room_no}`).join(', ')} bold color="blue" />
                <SuccessRow label="Check-In" value={success[0].check_in_date} />
                <SuccessRow label="Check-Out" value={success[0].check_out_date} />
                <SuccessRow label="Stay Duration" value={`${nights} ${nights === 1 ? 'Night' : 'Nights'}`} />
                <SuccessRow label="Total Amount" value={`₹${fmtInt(invoiceTotal)}`} bold />
                <SuccessRow label="Advance Received" value={`₹${fmtInt(totalReceived)}`} color="emerald" />
                <SuccessRow label="Balance Due" value={`₹${fmtInt(balance)}`} color={balance > 0 ? 'amber' : 'slate'} bold />
              </div>

              <div className="mt-5 grid grid-cols-2 gap-2.5">
                {savedReservationId && (
                  <button
                    type="button"
                    onClick={handleDownloadVoucher}
                    disabled={downloadingVoucher}
                    className="flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-bold text-slate-700 bg-white border border-slate-200 rounded-xl hover:bg-slate-50 hover:border-slate-300 transition shadow-xs active:scale-95 cursor-pointer disabled:opacity-60"
                  >
                    {downloadingVoucher ? <Loader2 className="w-4 h-4 animate-spin text-blue-600" /> : <FileText className="w-4 h-4 text-blue-600" />}
                    <span>Download Voucher</span>
                  </button>
                )}
                {(emailStatus === 'EMAIL_FAILED' || emailStatus === 'EMAIL_NOT_CONFIGURED') && savedReservationId && (
                  <button
                    onClick={handleRetryEmail}
                    disabled={retryingEmail}
                    className="flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-bold text-rose-700 border border-rose-200 rounded-xl hover:bg-rose-50 transition disabled:opacity-60 shadow-xs cursor-pointer active:scale-95"
                  >
                    {retryingEmail ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                    {emailStatus === 'EMAIL_NOT_CONFIGURED' ? 'Configure Email' : 'Retry Email'}
                  </button>
                )}
                <button 
                  onClick={onClose}
                  className={`${savedReservationId ? '' : 'col-span-2'} flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-black text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-md transition active:scale-95 cursor-pointer`}
                >
                  <Check className="w-4 h-4" /> Done & View Board
                </button>
              </div>
            </div>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      {/* Backdrop */}
      <div 
        className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs z-50 transition-opacity" 
        onClick={onClose} 
      />

      {/* Centered Modal Dialog */}
      <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 pointer-events-none overflow-y-auto">
        <div className="bg-white rounded-3xl shadow-2xl w-full max-w-2xl max-h-[92vh] flex flex-col pointer-events-auto border border-slate-200/90 overflow-hidden animate-scale-in my-auto">
          
          {/* ── Modal Header ── */}
          <div className="px-6 py-4 bg-gradient-to-r from-slate-900 via-slate-850 to-slate-900 text-white flex items-center justify-between shrink-0 shadow-xs">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-indigo-600/30 text-indigo-300 border border-indigo-400/30 flex items-center justify-center shrink-0 shadow-inner">
                <PlusCircle className="w-5 h-5 text-indigo-400" />
              </div>
              <div>
                <h2 className="text-base font-black text-white leading-tight">Create New Reservation</h2>
                <p className="text-xs text-slate-300 font-medium">Quick front-desk booking entry & room allocation</p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-white/10 transition cursor-pointer shrink-0"
              title="Close modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* ── Scrollable Form Body ── */}
          <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4 bg-slate-50/40">
            
            {error && (
              <div className="bg-rose-50 border border-rose-300 text-rose-800 text-xs font-bold rounded-2xl p-3.5 flex items-center gap-2 shadow-2xs">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                <span>{error}</span>
              </div>
            )}

            {/* ── SECTION 1: Guest & Stay ── */}
            <div className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-2xs space-y-4">
              <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
                <User className="w-4 h-4 text-indigo-600" />
                <h3 className="text-xs font-black uppercase text-slate-700 tracking-wider">
                  <span className="text-indigo-600 font-black mr-1">1.</span> Guest & Stay Details
                </h3>
              </div>

              {/* Row 1: Guest Name & Mobile */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Guest Full Name <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={guestName}
                    onChange={(e) => setGuestName(e.target.value)}
                    placeholder="Enter guest name"
                    className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 transition font-semibold"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Mobile Number <span className="text-rose-500">*</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <select
                      value={countryCode}
                      onChange={(e) => setCountryCode(e.target.value)}
                      className="px-2.5 py-2.5 text-xs font-bold text-slate-900 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 shrink-0"
                    >
                      <option value="+91">+91 (IN)</option>
                      <option value="+1">+1 (US)</option>
                      <option value="+44">+44 (UK)</option>
                      <option value="+971">+971 (UAE)</option>
                    </select>
                    <input
                      type="text"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="10-digit mobile number"
                      className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 transition font-semibold"
                    />
                  </div>
                </div>
              </div>

              {/* Row 2: Guest Email — MANDATORY */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Guest Email <span className="text-rose-500">*</span>
                </label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      if (emailError) {
                        const v = e.target.value.trim();
                        if (v && isValidEmail(v)) setEmailError(null);
                      }
                    }}
                    onBlur={() => {
                      const v = email.trim();
                      if (!v) setEmailError('Guest email is required.');
                      else if (!isValidEmail(v)) setEmailError('Please enter a valid email address.');
                      else setEmailError(null);
                    }}
                    placeholder="guest@example.com"
                    className={`w-full pl-9 pr-3.5 py-2.5 text-xs text-slate-900 bg-white border ${
                      emailError ? 'border-rose-400 focus:ring-rose-400/30' : 'border-slate-200 focus:ring-indigo-500/30 focus:border-indigo-500'
                    } rounded-xl focus:outline-none focus:ring-2 transition font-semibold`}
                  />
                </div>
                {emailError && (
                  <p className="text-xs text-rose-600 mt-1 flex items-center gap-1 font-bold">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />{emailError}
                  </p>
                )}
              </div>

              {/* Row 3: Check-in, Check-out, Nights */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Check-in Date <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="date"
                    value={checkIn}
                    onChange={(e) => {
                      const newCi = e.target.value;
                      setCheckIn(newCi);
                      if (newCi) {
                        setCheckOut(addDays(newCi, nights));
                      }
                    }}
                    className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Check-out Date <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="date"
                    value={checkOut}
                    min={addDays(checkIn, 1)}
                    onChange={(e) => {
                      const newCo = e.target.value;
                      if (newCo && newCo <= checkIn) {
                        setCheckOut(addDays(checkIn, 1));
                      } else {
                        setCheckOut(newCo);
                      }
                    }}
                    className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                  />
                </div>

                {/* Auto Nights Display Card */}
                <div className="bg-indigo-50/80 border border-indigo-200 rounded-xl p-3 flex items-center justify-between h-[42px]">
                  <span className="text-xs font-bold text-indigo-900">Duration:</span>
                  <span className="text-sm font-black text-indigo-700">{nights} Night{nights > 1 ? 's' : ''}</span>
                </div>
              </div>

              {/* Row 4: Room Selection & Category */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-bold text-slate-700">
                      Select Room(s) <span className="text-rose-500">*</span>
                    </label>
                    {roomNos.length > 0 && (
                      <span className="text-[11px] font-black text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md border border-indigo-200">
                        {roomNos.length} Selected
                      </span>
                    )}
                  </div>

                  {/* Room pills grid */}
                  <div className="max-h-40 overflow-y-auto p-2 bg-slate-50 rounded-xl border border-slate-200 space-y-2">
                    {groupedRooms.map((group) => (
                      <div key={group.cat?.id ?? '__uncat'}>
                        <p className="text-[10px] font-black uppercase text-slate-400 tracking-wider mb-1">
                          {group.cat?.name ?? 'Uncategorized'} ({group.rooms.length})
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {group.rooms.map((r) => {
                            const isSelected = roomNos.some(n => (n || '').trim().toLowerCase() === (r.room_no || '').trim().toLowerCase());
                            return (
                              <button
                                key={r.id}
                                type="button"
                                onClick={() => toggleRoom(r.room_no)}
                                className={`px-3 py-1.5 text-xs rounded-xl border font-black transition cursor-pointer ${
                                  isSelected
                                    ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs scale-105'
                                    : 'bg-white text-slate-800 border-slate-200 hover:border-indigo-300 hover:bg-indigo-50/50'
                                }`}
                              >
                                {r.room_no}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Room Type / Category <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={selectedCategoryFilter}
                    onChange={(e) => setSelectedCategoryFilter(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold mb-3"
                  >
                    <option value="all">Select room category</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} (Default: ₹{fmtInt(c.default_tariff)}/night)
                      </option>
                    ))}
                  </select>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-bold text-slate-700">
                        {roomNos.length > 1 ? 'Default Rate / Night (₹)' : 'Rate / Night (₹)'}
                      </label>
                      {roomNos.length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            if (rate === '') return;
                            const r = toNum(rate);
                            setRoomRates(() => {
                              const next: Record<string, number> = {};
                              for (const no of roomNos) next[no] = r;
                              return next;
                            });
                          }}
                          className="px-2 py-0.5 text-[10px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-md transition cursor-pointer"
                        >
                          Apply to All Rooms
                        </button>
                      )}
                    </div>
                    <input
                      type="number"
                      step="any"
                      min={0}
                      value={rate}
                      onChange={(e) => {
                        const val = e.target.value === '' ? '' : Number(e.target.value);
                        setRate(val);
                        if (val !== '') {
                          const num = Number(val);
                          setRoomRates((prev) => {
                            const next = { ...prev };
                            for (const no of roomNos) {
                              next[no] = num;
                            }
                            return next;
                          });
                        }
                      }}
                      placeholder="Enter rate per night"
                      className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-black"
                    />
                  </div>

                  {activeExtraPersonOptions.length > 0 && (
                    <div className="mt-3 p-3 bg-indigo-50/60 border border-indigo-200/80 rounded-xl space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-bold text-indigo-900 uppercase tracking-wider">
                          Extra Adult Charges ({activeExtraCategory?.name})
                        </span>
                        {extraPersonPerNight > 0 && (
                          <span className="text-[11px] font-black text-indigo-700">
                            +₹{fmtInt(extraPersonPerNight)}/night
                          </span>
                        )}
                      </div>
                      <div className="space-y-2">
                        {activeExtraPersonOptions.map((opt) => {
                          const isChecked = selectedExtraPersons[opt.key] !== undefined;
                          const defaultCharges = getCategoryExtraPersonCharges(activeExtraCategory);
                          return (
                            <div key={opt.key} className="flex items-center justify-between gap-2 bg-white px-2.5 py-2 rounded-lg border border-indigo-100">
                              <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold text-slate-800">
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      setSelectedExtraPersons((prev) => ({
                                        ...prev,
                                        [opt.key]: defaultCharges[opt.key] ?? 0,
                                      }));
                                    } else {
                                      setSelectedExtraPersons((prev) => {
                                        const next = { ...prev };
                                        delete next[opt.key];
                                        return next;
                                      });
                                    }
                                  }}
                                  className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                                />
                                {opt.label}
                              </label>
                              {isChecked && (
                                <div className="flex items-center gap-1">
                                  <span className="text-[11px] text-slate-400 font-semibold">₹</span>
                                  <input
                                    type="number"
                                    min={0}
                                    step="any"
                                    value={selectedExtraPersons[opt.key] ?? 0}
                                    onChange={(e) => {
                                      const val = e.target.value === '' ? 0 : Math.max(0, Number(e.target.value));
                                      setSelectedExtraPersons((prev) => ({
                                        ...prev,
                                        [opt.key]: val,
                                      }));
                                    }}
                                    aria-label={`${opt.label} charge per night`}
                                    className="w-24 px-2 py-1 text-xs font-bold text-right text-slate-900 bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                                  />
                                  <span className="text-[10px] text-slate-400">/nt</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* ── SECTION 2: Source & Payment ── */}
            <div className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-2xs space-y-4">
              <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
                <CreditCard className="w-4 h-4 text-emerald-600" />
                <h3 className="text-xs font-black uppercase text-slate-700 tracking-wider">
                  <span className="text-emerald-600 font-black mr-1">2.</span> Channel Source & Advance Payment
                </h3>
              </div>

              {/* Row 1: Source & Meal Plan */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Booking Source <span className="text-rose-500">*</span>
                  </label>
                  <input
                    list="booking-sources-list"
                    value={sourceName}
                    onChange={(e) => handleSourceNameChange(e.target.value)}
                    placeholder="e.g. MakeMyTrip, Walk-In"
                    className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                  />
                  <datalist id="booking-sources-list">
                    {compatibleSources.map((s) => <option key={s} value={s} />)}
                  </datalist>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Source Type <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={sourceType}
                    onChange={(e) => handleSourceTypeChange(e.target.value as SourceType)}
                    className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                  >
                    {ALL_SOURCE_TYPES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Source Category <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={sourceCat}
                    onChange={(e) => handleSourceCatChange(e.target.value as SourceCategory)}
                    className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                  >
                    {SOURCE_CATEGORIES.map((s) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Meal Plan
                  </label>
                  <select
                    value={mealPlan}
                    onChange={(e) => setMealPlan(e.target.value as MealPlan)}
                    className="w-full px-3.5 py-2.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                  >
                    {MEAL_PLANS.map((m) => (
                      <option key={m.value} value={m.value}>{m.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Financial Calculation Summary Bar */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 grid grid-cols-2 sm:grid-cols-5 gap-3 text-left">
                <div>
                  <span className="block text-[11px] font-bold text-slate-500">Rooms & Nights</span>
                  <span className="text-xs font-black text-slate-800 mt-0.5 block">{roomNos.length || 1} Rooms · {nights} Nights</span>
                </div>
                <div>
                  <span className="block text-[11px] font-bold text-slate-500">Room Tariff</span>
                  <span className="text-xs font-black text-slate-900 mt-0.5 block">₹{fmtInt(roomTariffSubtotal)}</span>
                </div>
                <div>
                  <span className="block text-[11px] font-bold text-slate-500">Extra Adults</span>
                  <span className="text-xs font-black text-indigo-700 mt-0.5 block">₹{fmtInt(extraPersonSubtotal)}</span>
                </div>
                <div>
                  <span className="block text-[11px] font-bold text-slate-500">Stay Subtotal</span>
                  <span className="text-xs font-black text-slate-900 mt-0.5 block">₹{fmtInt(subtotal)}</span>
                </div>
                <div>
                  <span className="block text-[11px] font-bold text-slate-500">Balance Due</span>
                  <span className={`text-xs font-black mt-0.5 block ${balance > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                    ₹{fmtInt(balance)}
                  </span>
                </div>
              </div>

              {/* Split Payment Inputs */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-2">
                  Advance Payment Entry
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <SplitPayInput icon={Wallet} label="Cash" value={payCash} onChange={setPayCash} />
                  <SplitPayInput icon={Smartphone} label="UPI" value={payUpi} onChange={setPayUpi} />
                  <SplitPayInput icon={CreditCard} label="Card" value={payCard} onChange={setPayCard} />
                  <SplitPayInput icon={Banknote} label="Bank Transfer" value={payBank} onChange={setPayBank} />
                </div>
              </div>
            </div>

            {/* ── SECTION 3: Advanced Options Accordion ── */}
            <div className="bg-white border border-slate-200/90 rounded-2xl shadow-2xs overflow-hidden">
              <button
                type="button"
                onClick={() => setShowAdvanced(!showAdvanced)}
                className="w-full p-4 flex items-center justify-between hover:bg-slate-50 transition text-left cursor-pointer"
              >
                <div className="flex items-center gap-2">
                  <Settings className="w-4 h-4 text-slate-500" />
                  <div>
                    <h3 className="text-xs font-black text-slate-800 uppercase tracking-wider">
                      Additional Guest Details & GST Settings
                    </h3>
                  </div>
                </div>
                <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform duration-200 ${showAdvanced ? 'rotate-180' : ''}`} />
              </button>

              {showAdvanced && (
                <div className="p-5 border-t border-slate-100 bg-slate-50/50 space-y-3.5 text-xs">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Discount (₹)</label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={discount}
                        onChange={(e) => setDiscount(e.target.value === '' ? '' : Math.max(0, Number(e.target.value)))}
                        className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-bold"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Adults Count</label>
                      <input
                        type="number"
                        min={1}
                        value={adults}
                        onChange={(e) => setAdults(e.target.value === '' ? '' : Math.max(1, Number(e.target.value)))}
                        className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-bold"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Children Count</label>
                      <input
                        type="number"
                        min={0}
                        value={children}
                        onChange={(e) => setChildren(e.target.value === '' ? '' : Math.max(0, Number(e.target.value)))}
                        className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-bold"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Primary Pay Mode</label>
                      <select
                        value={payMode}
                        onChange={(e) => setPayMode(e.target.value)}
                        className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                      >
                        <option value="Cash">Cash</option>
                        <option value="UPI">UPI</option>
                        <option value="Card">Card</option>
                        <option value="Bank">Bank Transfer</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">GST Scope</label>
                      <select
                        value={gstType}
                        onChange={(e) => {
                          hasTouchedGstRef.current = true;
                          const next = e.target.value as GstType;
                          setGstType(next);
                          if (next === 'No Scope') setGstSlab(0);
                          else if (gstSlab === 0) setGstSlab((Number(settings?.default_gst_slab) > 0 ? settings!.default_gst_slab : 12) as GstSlab);
                        }}
                        className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                      >
                        {GST_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                      </select>
                    </div>
                    {gstType !== 'No Scope' ? (
                      <div>
                        <label className="block font-bold text-slate-700 mb-1">GST Rate</label>
                        <select
                          value={String(gstSlab)}
                          onChange={(e) => {
                            hasTouchedGstRef.current = true;
                            setGstSlab(Number(e.target.value) as GstSlab);
                          }}
                          className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                        >
                          {GST_SLABS.map((s) => <option key={s} value={String(s)}>{s}%</option>)}
                        </select>
                      </div>
                    ) : settings?.gst_registered ? (
                      <div className="flex items-end pb-2">
                        <label className="inline-flex items-center gap-1.5 text-[11px] font-bold text-amber-800 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allowGstExempt}
                            onChange={(e) => setAllowGstExempt(e.target.checked)}
                            className="rounded border-amber-400 text-amber-600 focus:ring-amber-500"
                          />
                          <span>Explicitly mark GST Exempt (0%)</span>
                        </label>
                      </div>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Company GSTIN</label>
                      <input
                        type="text"
                        value={companyGst}
                        onChange={(e) => setCompanyGst(e.target.value)}
                        placeholder="Company GSTIN"
                        className="w-full px-3.5 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Payment Reference / UTR</label>
                      <input
                        type="text"
                        value={paymentRef}
                        onChange={(e) => setPaymentRef(e.target.value)}
                        placeholder="UTR / transaction ref"
                        className="w-full px-3.5 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 font-semibold"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block font-bold text-slate-700 mb-1">Special Remarks / Requests</label>
                    <textarea
                      value={remarks}
                      onChange={(e) => setRemarks(e.target.value)}
                      rows={2}
                      placeholder="Add guest special requests or front-desk notes..."
                      className="w-full px-3.5 py-2 text-xs text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 resize-none font-medium"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* ── Modal Footer ── */}
          <div className="px-6 py-4 border-t border-slate-200/90 bg-white shrink-0 flex items-center justify-between gap-3 shadow-2xs">
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100 rounded-xl border border-slate-200 transition cursor-pointer"
            >
              Cancel
            </button>

            <button
              type="button"
              onClick={handleConfirm}
              disabled={saving || submitting}
              className="px-6 py-2.5 text-xs font-black text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-md transition flex items-center gap-2 disabled:opacity-60 active:scale-95 cursor-pointer"
            >
              {saving || submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <PlusCircle className="w-4 h-4" />
              )}
              {submitting ? 'Creating Reservation…' : 'Create Booking'}
            </button>
          </div>

        </div>
      </div>
    </>
  );
};

const SplitPayInput = ({ icon: Icon, label, value, onChange }: {
  icon: typeof Wallet; label: string; value: number | ''; onChange: (v: number | '') => void;
}) => (
  <div className="bg-slate-50 border border-slate-200 rounded-xl p-2.5">
    <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-600 mb-1">
      <Icon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
      <span className="truncate">{label}</span>
    </div>
    <div className="relative flex items-center bg-white border border-slate-200 rounded-lg px-2.5 py-1 focus-within:ring-2 focus-within:ring-indigo-500/30">
      <span className="text-xs font-bold text-slate-400 mr-1">₹</span>
      <input
        type="number"
        min={0}
        value={value}
        onChange={(e) => onChange(e.target.value === '' ? '' : Math.max(0, Number(e.target.value)))}
        placeholder="0.00"
        className="w-full text-xs font-black text-slate-900 bg-transparent focus:outline-none"
      />
    </div>
  </div>
);

const SuccessRow = ({ label, value, bold, color }: { label: string; value: string; bold?: boolean; color?: 'emerald' | 'amber' | 'slate' | 'blue' | 'indigo' }) => (
  <div className="flex items-center justify-between text-xs">
    <span className="text-slate-500 font-medium">{label}</span>
    <span className={`font-semibold ${
      bold ? 'font-black text-slate-900' : ''
    } ${
      color === 'emerald' ? 'text-emerald-700 font-black' : color === 'amber' ? 'text-amber-700 font-black' : color === 'blue' || color === 'indigo' ? 'text-indigo-700 font-black' : 'text-slate-800'
    }`}>
      {value}
    </span>
  </div>
);
