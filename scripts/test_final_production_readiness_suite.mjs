/**
 * HotelMantri — Final Production Readiness & Regression Test Suite
 *
 * Exercises real frontend (compiled via esbuild) and backend (Express app + services)
 * modules strictly offline against an in-memory PostgREST/Supabase & Auth emulator.
 *
 * Guarantees:
 * - Zero calls leave this process or touch production Supabase / external Aiosell APIs.
 * - Restores globalThis.fetch and test hooks in finally blocks.
 * - Zero skipped or relaxed assertions.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Duplex, PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

// ─── Synthetic Non-Secret Offline Env Setup ───────────────────────────────────
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const SYNTH_SERVICE_JWT = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ role: 'service_role', iss: 'offline-test' })}.sig`;
const SYNTH_ANON_JWT = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ role: 'anon', iss: 'offline-test' })}.sig`;

const HOTEL_A = '11111111-1111-4111-8111-111111111111';
const HOTEL_B = '22222222-2222-4222-8222-222222222222';
const CAT_DLX_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CAT_SUITE_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const MOCK_SUPABASE_ORIGIN = 'https://mock-supabase.local.invalid';
process.env.NODE_ENV = 'test';
process.env.SUPABASE_URL = MOCK_SUPABASE_ORIGIN;
process.env.VITE_SUPABASE_URL = MOCK_SUPABASE_ORIGIN;
process.env.SUPABASE_SERVICE_ROLE_KEY = SYNTH_SERVICE_JWT;
process.env.SUPABASE_ANON_KEY = SYNTH_ANON_JWT;
process.env.VITE_SUPABASE_ANON_KEY = SYNTH_ANON_JWT;
process.env.HOTEL_ID = HOTEL_A;
process.env.HOTEL_PUBLIC_SLUG = 'hotel-mantri-test';
process.env.AIOSELL_WEBHOOK_ENABLED = 'true';
process.env.AIOSELL_WEBHOOK_USERNAME = 'aiosell-test-user';
process.env.AIOSELL_WEBHOOK_PASSWORD = 'aiosell-test-secret-pw';
process.env.CONFIRMATION_TOKEN_SECRET = 'offline-test-confirmation-hmac-secret-key';

// ─── In-Memory Supabase & Auth Store ──────────────────────────────────────────
function createInitialDb() {
  return {
    hotels: [
      { id: HOTEL_A, hotel_name: 'Hotel Mantri Grand', city: 'Jaipur', state: 'Rajasthan', address: '12 MI Road', mobile: '9876500001', is_active: true },
      { id: HOTEL_B, hotel_name: 'Hotel Rival Palace', city: 'Udaipur', state: 'Rajasthan', address: '99 Lake Rd', mobile: '9876500002', is_active: true },
    ],
    hotel_settings: [
      {
        id: HOTEL_A,
        hotel_id: HOTEL_A,
        hotel_name: 'Hotel Mantri Grand',
        owner_name: 'Vikram Singh',
        phone: '9876500001',
        mobile: '9876500001',
        email: 'owner@hotelmantri.test',
        address: '12 MI Road',
        city: 'Jaipur',
        state_name: 'Rajasthan',
        gst_registered: true,
        gstin: '08AABCH1234F1Z5',
        gst_mode: 'Exclusive',
        default_gst_slab: 12,
      },
      {
        id: HOTEL_B,
        hotel_id: HOTEL_B,
        hotel_name: 'Hotel Rival Palace',
        phone: '9876500002',
        email: 'rival@hotelmantri.test',
        gst_registered: false,
      },
    ],
    hotel_branding: [
      { hotel_id: HOTEL_A, hotel_name: 'Hotel Mantri Grand', city: 'Jaipur', phone: '9876500001', logo_url: null },
    ],
    hotel_admins: [
      { id: 'ha-1', hotel_id: HOTEL_A, user_id: '00000000-0000-4000-8000-000000000001', role: 'hotel_admin', staff_role: 'Owner', status: 'Active', permissions: ['all'], mobile: '9876500001' },
      { id: 'ha-2', hotel_id: HOTEL_A, user_id: '00000000-0000-4000-8000-000000000002', role: 'manager', staff_role: 'Manager', status: 'Active', permissions: ['operations'], mobile: null },
      { id: 'ha-3', hotel_id: HOTEL_B, user_id: '00000000-0000-4000-8000-000000000099', role: 'hotel_admin', staff_role: 'Owner', status: 'Active', permissions: ['all'], mobile: '9876500099' },
    ],
    housekeeping_staff: [
      { id: 'hk-1', hotel_id: HOTEL_A, name: null, mobile: null, floor: '1st Floor', shift: 'Morning', status: 'Active' },
      { id: 'hk-2', hotel_id: HOTEL_A, name: 'Ramesh', mobile: '9811122233', floor: '2nd Floor', shift: 'Evening', status: 'Active' },
    ],
    room_categories: [
      { id: CAT_DLX_A, hotel_id: HOTEL_A, name: 'Deluxe Room', default_tariff: 3000, is_active: true, sort_order: 1 },
      { id: CAT_SUITE_A, hotel_id: HOTEL_A, name: 'Executive Suite', default_tariff: 5500, is_active: true, sort_order: 2 },
    ],
    rooms: [
      { id: 'rm-101', hotel_id: HOTEL_A, room_no: '101', category_id: CAT_DLX_A, room_category: 'Deluxe Room', floor: '1', room_status: 'Available', housekeeping_status: 'Vacant Clean', is_active: true },
      { id: 'rm-102', hotel_id: HOTEL_A, room_no: '102', category_id: CAT_DLX_A, room_category: 'Deluxe Room', floor: '1', room_status: 'Occupied', housekeeping_status: 'Occupied Clean', is_active: true },
      { id: 'rm-103', hotel_id: HOTEL_A, room_no: '103', category_id: CAT_DLX_A, room_category: 'Deluxe Room', floor: '1', room_status: 'Available', housekeeping_status: 'Vacant Dirty', is_active: true },
      { id: 'rm-104', hotel_id: HOTEL_A, room_no: '104', category_id: CAT_DLX_A, room_category: 'Deluxe Room', floor: '1', room_status: 'Available', housekeeping_status: 'Out Of Order', is_active: true },
      { id: 'rm-201', hotel_id: HOTEL_A, room_no: '201', category_id: CAT_SUITE_A, room_category: 'Executive Suite', floor: '2', room_status: 'Available', housekeeping_status: 'Vacant Clean', is_active: true },
    ],
    reservations: [
      {
        id: '33333333-3333-4333-8333-333333333301',
        hotel_id: HOTEL_A,
        guest_name: 'Aarav Sharma',
        guest_phone: null,
        guest_email: null,
        room_no: '102',
        room_category: 'Deluxe Room',
        category_id: CAT_DLX_A,
        check_in_date: '2026-11-10',
        check_out_date: '2026-11-12',
        rate: -500,
        invoice_total: 'NaN',
        advance_paid: 1000,
        status: 'confirmed',
        source_category: 'Direct',
        source_name: 'Direct',
        remarks: '',
        internal_note: '',
        adults: 2,
        children: 0,
        created_at: '2026-11-01T10:00:00Z',
      },
      {
        id: '33333333-3333-4333-8333-333333333302',
        hotel_id: HOTEL_A,
        guest_name: 'OTA Guest Booking',
        guest_phone: '9999988888',
        guest_email: null,
        room_no: 'Unassigned',
        room_category: 'Deluxe Room',
        category_id: CAT_DLX_A,
        check_in_date: '2026-11-15',
        check_out_date: '2026-11-17',
        rate: 3000,
        invoice_total: 6000,
        advance_paid: 0,
        status: 'confirmed',
        source_category: 'OTA',
        source_name: 'MakeMyTrip',
        remarks: '[OTA_BOOKING_ID: MMT-778899]',
        internal_note: '',
        adults: 2,
        children: 0,
        created_at: '2026-11-02T10:00:00Z',
      },
      {
        id: '33333333-3333-4333-8333-333333333399',
        hotel_id: HOTEL_B,
        guest_name: 'Cross Tenant Secret Guest',
        guest_phone: '9000000099',
        guest_email: 'secret@hotelb.test',
        room_no: '901',
        room_category: 'Royal',
        check_in_date: '2026-11-10',
        check_out_date: '2026-11-12',
        rate: 9000,
        invoice_total: 18000,
        advance_paid: 5000,
        status: 'confirmed',
        created_at: '2026-11-01T10:00:00Z',
      },
    ],
    reservation_documents: [],
    room_chart_entries: [
      {
        id: 'rce-inhouse-1',
        hotel_id: HOTEL_A,
        room_no: '102',
        guest_name: 'InHouse Patron',
        arrival: '2026-11-10',
        departure: '2026-11-13',
        report_date: '2026-11-10',
        checked_out_at: null,
        invoice_total: 6000,
        pay_advance: 1000,
        pay_cash: 0,
        pay_upi: 0,
        pay_card: 0,
        pay_bank: 0,
        pay_balance: 5000,
      },
      {
        id: 'rce-checkedout-1',
        hotel_id: HOTEL_A,
        room_no: '101',
        guest_name: 'Departed Guest',
        arrival: '2026-11-08',
        departure: '2026-11-10',
        report_date: '2026-11-08',
        checked_out_at: '2026-11-10T11:00:00Z',
        invoice_total: 3000,
        pay_advance: 0,
        pay_cash: 3000,
        pay_upi: 0,
        pay_card: 0,
        pay_bank: 0,
        pay_balance: 0,
      },
    ],
    room_blocks: [],
    booking_holds: [],
    channel_inventory_restrictions: [
      { hotel_id: HOTEL_A, room_category_id: CAT_SUITE_A, date: '2026-12-01', stop_sell: true },
    ],
    channel_settings: [
      { hotel_id: HOTEL_A, aiosell_hotel_code: 'HM_TEST_01', active: true, auto_sync: true },
    ],
    channel_connections: [
      { hotel_id: HOTEL_A, channel: 'aiosell', external_hotel_code: 'HM_TEST_01', status: 'connected' },
    ],
    channel_room_mappings: [
      { hotel_id: HOTEL_A, channel: 'aiosell', external_room_code: 'DLX', ota_room_name: 'Deluxe Room', room_category_id: CAT_DLX_A, internal_category: 'Deluxe Room', status: 'mapped', is_active: true },
    ],
    channel_rate_mappings: [
      { hotel_id: HOTEL_A, channel: 'aiosell', external_room_code: 'DLX', external_rate_plan_code: 'EP-SINGLE', room_category_id: CAT_DLX_A, rate_plan_name: 'Room Only', status: 'mapped', is_active: true },
    ],
    channel_sync_logs: [],
    channel_sync_jobs: [],
    guests: [
      { id: 'g-1', hotel_id: HOTEL_A, name: 'आर्यन शर्मा', mobile: '9876543210', email: 'aryan@test.in', tags: null, loyalty_points: 1200, updated_at: '2026-11-10T10:00:00Z' },
      { id: 'g-2', hotel_id: HOTEL_A, name: null, mobile: null, email: null, tags: 'VIP', loyalty_points: 'bad', updated_at: '2026-11-09T10:00:00Z' },
      { id: 'g-b1', hotel_id: HOTEL_B, name: 'Other Hotel Guest', mobile: '9111111111', email: 'b@test.in', tags: ['VIP'], updated_at: '2026-11-08T10:00:00Z' },
    ],
    folio_charges: [],
    pos_orders: [{ id: 'ord-1', hotel_id: HOTEL_A, is_test_data: true }],
    pos_order_items: [{ id: 'oi-1', hotel_id: HOTEL_A, order_id: 'ord-1', is_test_data: true }],
    pos_kots: [{ id: 'kot-1', hotel_id: HOTEL_A, order_id: 'ord-1', is_test_data: true }],
    pos_bills: [{ id: 'bill-real', hotel_id: HOTEL_A, order_id: 'ord-real', status: 'paid', is_test_data: false }],
    pos_payments: [
      { id: 'pp-rev-1', hotel_id: HOTEL_A, bill_id: 'bill-real', payment_mode: 'upi', amount: 850, created_at: '2026-11-10T14:00:00+05:30', is_test_data: false },
    ],
    pos_tables: [],
    pos_areas: [],
    pos_items: [],
    pos_categories: [],
    pos_daily_summaries: [],
    daily_reports: [],
    other_daily_entries: [],
    finance_expenses: [],
    daily_revenue_entries: [],
    housekeeping_timeline: [],
    housekeeping_assignments: [],
    audit_logs: [],
    timeline_events: [],
    reservation_timeline: [],
    profiles: [],
  };
}

function createMockSupabaseFetch(db, authUsers, options = {}) {
  const compareVal = (a, b) => {
    if (a === b) return 0;
    if (a === null || a === undefined) return -1;
    if (b === null || b === undefined) return 1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b));
  };

  const matchCondition = (row, col, rawCond) => {
    const val = row[col];
    if (rawCond.startsWith('not.')) {
      return !matchCondition(row, col, rawCond.slice(4));
    }
    if (rawCond === 'is.null') return val === null || val === undefined;
    if (rawCond === 'is.true') return val === true;
    if (rawCond === 'is.false') return val === false;
    if (rawCond.startsWith('eq.')) {
      const target = rawCond.slice(3);
      if (val === true && target === 'true') return true;
      if (val === false && target === 'false') return true;
      return String(val ?? '') === target;
    }
    if (rawCond.startsWith('neq.')) {
      const target = rawCond.slice(4);
      if (val === true && target === 'true') return false;
      if (val === false && target === 'false') return false;
      return String(val ?? '') !== target;
    }
    if (rawCond.startsWith('gt.')) {
      const target = rawCond.slice(3);
      if (val === null || val === undefined) return false;
      return typeof val === 'number' && !isNaN(Number(target)) ? val > Number(target) : String(val) > target;
    }
    if (rawCond.startsWith('gte.')) {
      const target = rawCond.slice(4);
      if (val === null || val === undefined) return false;
      return typeof val === 'number' && !isNaN(Number(target)) ? val >= Number(target) : String(val) >= target;
    }
    if (rawCond.startsWith('lt.')) {
      const target = rawCond.slice(3);
      if (val === null || val === undefined) return false;
      return typeof val === 'number' && !isNaN(Number(target)) ? val < Number(target) : String(val) < target;
    }
    if (rawCond.startsWith('lte.')) {
      const target = rawCond.slice(4);
      if (val === null || val === undefined) return false;
      return typeof val === 'number' && !isNaN(Number(target)) ? val <= Number(target) : String(val) <= target;
    }
    if (rawCond.startsWith('ilike.')) {
      const pat = rawCond.slice(6).toLowerCase();
      const hay = String(val ?? '').toLowerCase();
      const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*');
      return new RegExp(`^${escaped}$`).test(hay);
    }
    if (rawCond.startsWith('in.(') && rawCond.endsWith(')')) {
      const inner = rawCond.slice(4, -1);
      const list = inner
        .split(',')
        .map((s) => s.trim().replace(/^"(.*)"$/, '$1'))
        .filter(Boolean);
      return list.includes(String(val ?? ''));
    }
    return true;
  };

  const splitTopLevelComma = (expr) => {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (let i = 0; i < expr.length; i++) {
      const ch = expr[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        parts.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur) parts.push(cur);
    return parts;
  };

  const matchOrExpr = (row, orExpr) => {
    const inner = orExpr.startsWith('(') && orExpr.endsWith(')') ? orExpr.slice(1, -1) : orExpr;
    const clauses = splitTopLevelComma(inner);
    return clauses.some((clause) => {
      if (clause.startsWith('and(') && clause.endsWith(')')) {
        const sub = clause.slice(4, -1);
        return splitTopLevelComma(sub).every((c) => {
          const dotIdx = c.indexOf('.');
          return dotIdx > 0 ? matchCondition(row, c.slice(0, dotIdx), c.slice(dotIdx + 1)) : true;
        });
      }
      const dotIdx = clause.indexOf('.');
      if (dotIdx <= 0) return true;
      return matchCondition(row, clause.slice(0, dotIdx), clause.slice(dotIdx + 1));
    });
  };

  const applyFilters = (rows, urlObj) => {
    let result = [...rows];
    for (const [key, val] of urlObj.searchParams.entries()) {
      if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) continue;
      if (key === 'or') {
        result = result.filter((r) => matchOrExpr(r, val));
      } else {
        result = result.filter((r) => matchCondition(r, key, val));
      }
    }
    const orderParam = urlObj.searchParams.get('order');
    if (orderParam) {
      const parts = orderParam.split(',')[0].split('.');
      const col = parts[0];
      const desc = parts[1] === 'desc';
      result.sort((a, b) => (desc ? -1 : 1) * compareVal(a[col], b[col]));
    }
    const offset = Number(urlObj.searchParams.get('offset') || 0);
    const limitParam = urlObj.searchParams.get('limit');
    const totalCount = result.length;
    if (offset > 0) result = result.slice(offset);
    if (limitParam !== null) result = result.slice(0, Number(limitParam));
    return { rows: result, totalCount };
  };

  const makeJsonResp = (body, status = 200, extraHeaders = {}) =>
    new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
    });

  return async function offlineMockFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const urlObj = new URL(rawUrl);

    if (urlObj.origin !== MOCK_SUPABASE_ORIGIN) {
      throw new Error(`OFFLINE_SANDBOX_VIOLATION: External network call blocked in tests -> ${rawUrl}`);
    }

    const method = String(init.method || 'GET').toUpperCase();
    const headersObj = {};
    if (init.headers) {
      if (typeof init.headers.forEach === 'function') {
        init.headers.forEach((v, k) => { headersObj[k.toLowerCase()] = v; });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headersObj[k.toLowerCase()] = v;
      } else {
        for (const [k, v] of Object.entries(init.headers)) headersObj[k.toLowerCase()] = v;
      }
    }
    const acceptHeader = String(headersObj['accept'] || '');
    const preferHeader = String(headersObj['prefer'] || '');
    const bodyText = typeof init.body === 'string' ? init.body : '';
    const parsedBody = bodyText ? JSON.parse(bodyText) : null;

    // ── Supabase Auth Admin Mock ──
    if (urlObj.pathname.startsWith('/auth/v1/')) {
      if (urlObj.pathname === '/auth/v1/admin/users' && method === 'GET') {
        return makeJsonResp({ users: authUsers, aud: 'authenticated' });
      }
      if (urlObj.pathname === '/auth/v1/admin/users' && method === 'POST') {
        const newUser = {
          id: crypto.randomUUID(),
          email: parsedBody.email,
          email_confirmed_at: new Date().toISOString(),
          app_metadata: parsedBody.app_metadata || {},
          user_metadata: parsedBody.user_metadata || {},
          created_at: new Date().toISOString(),
        };
        authUsers.push(newUser);
        return makeJsonResp({ user: newUser });
      }
      if (urlObj.pathname.startsWith('/auth/v1/admin/users/') && method === 'PUT') {
        const uid = urlObj.pathname.split('/').pop();
        const u = authUsers.find((x) => x.id === uid);
        if (!u) return makeJsonResp({ message: 'User not found' }, 404);
        Object.assign(u, parsedBody);
        return makeJsonResp({ user: u });
      }
      if (urlObj.pathname.startsWith('/auth/v1/admin/users/') && method === 'DELETE') {
        const uid = urlObj.pathname.split('/').pop();
        const idx = authUsers.findIndex((x) => x.id === uid);
        if (idx >= 0) authUsers.splice(idx, 1);
        return makeJsonResp({ user: null });
      }
      return makeJsonResp({ user: authUsers[0] || null });
    }

    // ── Supabase Storage Upload Mock ──
    if (urlObj.pathname.startsWith('/storage/v1/object/')) {
      return makeJsonResp({ Key: urlObj.pathname.slice('/storage/v1/object/'.length) }, 200);
    }

    // ── PostgREST RPC Mock ──
    if (urlObj.pathname.startsWith('/rest/v1/rpc/')) {
      const rpcName = urlObj.pathname.split('/').pop();
      if (rpcName === 'claim_channel_sync_job') {
        return makeJsonResp(db.channel_sync_jobs.filter((j) => j.status === 'pending').slice(0, 1));
      }
      return makeJsonResp([]);
    }

    // ── PostgREST Table CRUD ──
    if (urlObj.pathname.startsWith('/rest/v1/')) {
      const table = urlObj.pathname.slice('/rest/v1/'.length);
      if (typeof options.onTableRequest === 'function') {
        const injected = options.onTableRequest(table, method, parsedBody);
        if (injected) return makeJsonResp(injected.body, injected.status || 400);
      }

      if (!db[table]) db[table] = [];
      const rows = db[table];

      if (method === 'GET' || method === 'HEAD') {
        const { rows: matched, totalCount } = applyFilters(rows, urlObj);
        const contentRange = totalCount > 0 ? `0-${Math.max(0, matched.length - 1)}/${totalCount}` : `*/0`;
        if (acceptHeader.includes('vnd.pgrst.object+json')) {
          if (matched.length === 0) {
            return makeJsonResp(
              { code: 'PGRST116', details: 'The result contains 0 rows', hint: null, message: 'JSON object requested, multiple (or no) rows returned' },
              406,
              { 'Content-Range': contentRange }
            );
          }
          if (matched.length > 1) {
            return makeJsonResp(
              { code: 'PGRST116', details: `Results contain ${matched.length} rows`, message: 'JSON object requested, multiple (or no) rows returned' },
              406
            );
          }
          return makeJsonResp(method === 'HEAD' ? null : matched[0], 200, { 'Content-Range': contentRange });
        }
        return makeJsonResp(method === 'HEAD' ? null : matched, 200, { 'Content-Range': contentRange });
      }

      if (method === 'POST') {
        const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
        const inserted = items.map((item) => {
          const rec = {
            id: item.id || crypto.randomUUID(),
            created_at: item.created_at || new Date().toISOString(),
            ...item,
          };
          rows.push(rec);
          return rec;
        });
        if (preferHeader.includes('return=representation')) {
          if (acceptHeader.includes('vnd.pgrst.object+json')) {
            return makeJsonResp(inserted[0], 201);
          }
          return makeJsonResp(inserted, 201);
        }
        return makeJsonResp(null, 201);
      }

      if (method === 'PATCH') {
        const { rows: matched } = applyFilters(rows, urlObj);
        for (const m of matched) Object.assign(m, parsedBody);
        if (preferHeader.includes('return=representation')) {
          if (acceptHeader.includes('vnd.pgrst.object+json')) {
            return matched[0]
              ? makeJsonResp(matched[0], 200)
              : makeJsonResp({ code: 'PGRST116', details: 'The result contains 0 rows' }, 406);
          }
          return makeJsonResp(matched, 200);
        }
        return makeJsonResp(null, 204);
      }

      if (method === 'DELETE') {
        const { rows: matched } = applyFilters(rows, urlObj);
        const idsToRemove = new Set(matched);
        db[table] = rows.filter((r) => !idsToRemove.has(r));
        if (preferHeader.includes('return=representation')) {
          return makeJsonResp(matched, 200);
        }
        return makeJsonResp(null, 204);
      }
    }

    throw new Error(`UNHANDLED_MOCK_FETCH_PATH: ${method} ${urlObj.pathname}`);
  };
}

// ─── In-Memory Express Request/Response Dispatcher ───────────────────────────
function dispatchExpress(app, { method = 'GET', url, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const bodyBuf = body === null || body === undefined
      ? null
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) { cb(); },
    });
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new PassThrough();
    req.method = method.toUpperCase();
    req.url = url;
    req.originalUrl = url;
    req.httpVersion = '1.1';
    req.socket = socket;
    req.connection = socket;

    const lcHeaders = { host: '127.0.0.1:5000' };
    for (const [k, v] of Object.entries(headers)) lcHeaders[k.toLowerCase()] = v;
    if (bodyBuf && !lcHeaders['content-type']) lcHeaders['content-type'] = 'application/json';
    if (bodyBuf) lcHeaders['content-length'] = String(bodyBuf.length);
    req.headers = lcHeaders;

    const res = new EventEmitter();
    const resHeaders = new Map();
    const chunks = [];
    let ended = false;

    res.statusCode = 200;
    res.statusMessage = 'OK';
    res.headersSent = false;
    res.socket = socket;
    res.locals = {};
    res.setHeader = (name, value) => { resHeaders.set(String(name).toLowerCase(), value); };
    res.getHeader = (name) => resHeaders.get(String(name).toLowerCase());
    res.getHeaders = () => Object.fromEntries(resHeaders.entries());
    res.getHeaderNames = () => Array.from(resHeaders.keys());
    res.hasHeader = (name) => resHeaders.has(String(name).toLowerCase());
    res.removeHeader = (name) => { resHeaders.delete(String(name).toLowerCase()); };
    res.writeHead = (code, reasonOrHdrs, maybeHdrs) => {
      res.statusCode = code;
      const hdrs = typeof reasonOrHdrs === 'object' ? reasonOrHdrs : maybeHdrs;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) res.setHeader(k, v);
      }
      res.headersSent = true;
      return res;
    };
    res.write = (chunk) => {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return true;
    };
    res.end = (chunk) => {
      if (ended) return res;
      ended = true;
      if (chunk !== undefined && chunk !== null) res.write(chunk);
      res.headersSent = true;
      const rawBuf = Buffer.concat(chunks);
      const text = rawBuf.toString('utf8');
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      res.emit('finish');
      resolve({ status: res.statusCode, headers: res.getHeaders(), text, json, buffer: rawBuf });
      return res;
    };

    try {
      app(req, res);
      if (bodyBuf) req.push(bodyBuf);
      req.push(null);
    } catch (err) {
      reject(err);
    }
  });
}

// ─── Test Runner ──────────────────────────────────────────────────────────────
const results = [];
async function runGroup(name, fn) {
  const start = Date.now();
  try {
    const checks = await fn();
    const durationMs = Date.now() - start;
    results.push({ name, status: 'PASS', checks, durationMs });
    console.log(`[PASS] ${name} (${checks} assertions, ${durationMs}ms)`);
  } catch (err) {
    const durationMs = Date.now() - start;
    results.push({ name, status: 'FAIL', error: err.stack || err.message, durationMs });
    console.error(`[FAIL] ${name}: ${err.message}`);
  }
}

async function compileTsModule(entryRelPath, stubMap = {}) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-audit-ts-'));
  const outFile = path.join(outDir, 'bundle.mjs');
  const stubPlugin = {
    name: 'hm-test-stubs',
    setup(build) {
      for (const [specifier, code] of Object.entries(stubMap)) {
        build.onResolve({ filter: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }, () => ({
          path: specifier,
          namespace: 'hm-stub',
        }));
        build.onLoad({ filter: /.*/, namespace: 'hm-stub' }, (args) => {
          if (args.path === specifier) return { contents: code, loader: 'ts', resolveDir: ROOT };
        });
      }
    },
  };

  await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelPath)],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    plugins: Object.keys(stubMap).length ? [stubPlugin] : [],
    define: {
      'import.meta.env.VITE_API_URL': JSON.stringify(''),
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(MOCK_SUPABASE_ORIGIN),
      'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify(SYNTH_ANON_JWT),
    },
    logLevel: 'silent',
  });
  const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
  return { mod, cleanup: () => fs.rmSync(outDir, { recursive: true, force: true }) };
}

async function main() {
  const originalFetch = globalThis.fetch;
  const db = createInitialDb();
  const authUsers = [
    { id: '00000000-0000-4000-8000-000000000001', email: 'owner@hotelmantri.test', user_metadata: { name: 'Vikram' }, app_metadata: { role: 'hotel_admin', hotel_id: HOTEL_A } },
    { id: '00000000-0000-4000-8000-000000000002', email: null, user_metadata: {}, app_metadata: { role: 'manager', hotel_id: HOTEL_A } },
    { id: '00000000-0000-4000-8000-000000000099', email: 'rival@hotelb.test', user_metadata: { name: 'Rival' }, app_metadata: { role: 'hotel_admin', hotel_id: HOTEL_B } },
  ];

  let injectPosPaymentFailure = false;
  let injectSyncInventoryFailure = false;

  globalThis.fetch = createMockSupabaseFetch(db, authUsers, {
    onTableRequest: (table, method) => {
      if (table === 'pos_payments' && method === 'POST' && injectPosPaymentFailure) {
        return { status: 500, body: { message: 'SIMULATED_POS_PAYMENT_INSERT_ERROR' } };
      }
      return null;
    },
  });

  // Dynamically load server modules AFTER mock fetch & mock env are active
  const { default: app } = await import('../server/index.js');
  const { setHotelResolverForTesting } = await import('../server/middleware/auth.js');
  const { generateReservationPdfBuffer, calculateNights, fmtRs } = await import('../server/services/reservationPdfService.js');
  const { checkRoomAvailability, getCategoryPhysicalRoomAvailability } = await import('../server/services/ReservationConflictService.js');
  const { calculateAuthoritativeInventory } = await import('../server/routes/aiosell.js');
  const { timingSafeWebhookCompare } = await import('../server/services/integrations/aiosell/AiosellWebhookController.js');
  const { processAiosellReservation } = await import('../server/services/integrations/aiosell/AiosellReservationService.js');
  const { default: RevenueCalculationService } = await import('../server/services/RevenueCalculationService.js');
  const { initializeHotelTenant, setConfiguredHotelForTesting } = await import('../chatbot-booking-api/src/services/hotelConfigService.js');
  const { checkLiveAvailability } = await import('../chatbot-booking-api/src/services/availabilityService.js');

  setConfiguredHotelForTesting(db.hotels[0], db.hotel_settings[0]);

  let currentAuthContext = {
    success: true,
    status: 200,
    userId: '00000000-0000-4000-8000-000000000001',
    role: 'hotel_admin',
    isSuperAdmin: false,
    hotelId: HOTEL_A,
    hotel: db.hotels[0],
    user: authUsers[0],
    permissions: ['all'],
  };
  setHotelResolverForTesting(async () => currentAuthContext);

  const compiledCleanups = [];

  try {
    // ── GROUP 1: Guest Directory, Guest360 & Indian Mobile Normalization ──
    await runGroup('1. Guest Directory, Search Sanitization & Phone Normalization', async () => {
      let c = 0;
      const phoneBundle = await compileTsModule('src/lib/phone.ts');
      compiledCleanups.push(phoneBundle.cleanup);
      const { normalizeIndianMobile, buildWhatsAppLink } = phoneBundle.mod;

      assert.equal(normalizeIndianMobile(null), ''); c++;
      assert.equal(normalizeIndianMobile(''), ''); c++;
      assert.equal(normalizeIndianMobile('9876543210'), '919876543210'); c++;
      assert.equal(normalizeIndianMobile('+91 98765 43210'), '919876543210'); c++;
      assert.equal(normalizeIndianMobile('09876543210'), '919876543210'); c++;
      assert.equal(normalizeIndianMobile('++919109876543210'), '919876543210'); c++;
      assert.equal(buildWhatsAppLink(null), null); c++;
      const waUrl = buildWhatsAppLink('9876543210', 'Hello Namaste');
      assert.ok(waUrl.startsWith('https://wa.me/919876543210?text=Hello'), `Unexpected WA URL: ${waUrl}`); c++;
      assert.ok(!waUrl.includes('++91'), 'Double prefix must never happen'); c++;

      // Compile api-crm.ts with mocked supabase client targeting our global mock fetch or memory store
      const crmBundle = await compileTsModule('src/lib/api-crm.ts', {
        './supabase': `
          import { createClient } from '@supabase/supabase-js';
          export const supabase = createClient('${MOCK_SUPABASE_ORIGIN}', '${SYNTH_ANON_JWT}', { auth: { persistSession: false } });
        `,
        './api': `export const getCurrentHotelId = () => '${HOTEL_A}';`,
        './queryClient': `
          export const queryClient = {
            fetchQuery: ({ queryFn }) => queryFn(),
            invalidateQueries: () => {},
          };
          export const queryKeys = { guests: (h, k) => ['guests', h, k] };
          export const STALE_TIMES = { STATIC_REF: 0 };
        `,
      });
      compiledCleanups.push(crmBundle.cleanup);
      const { normalizeGuestRecord, sanitizeGuestSearchFilter, searchGuests, getGuests, getGuestById } = crmBundle.mod;

      // Original undefined.length crash regression
      const normalizedNull = normalizeGuestRecord(null);
      assert.deepEqual(normalizedNull.tags, []); c++;
      assert.equal(normalizedNull.loyalty_level, 'Silver'); c++;
      assert.equal(normalizedNull.tags.length, 0); c++;
      const normalizedStrTags = normalizeGuestRecord({ tags: 'VIP', loyalty_points: 'bad' });
      assert.ok(Array.isArray(normalizedStrTags.tags) && normalizedStrTags.tags.length === 0); c++;
      assert.equal(normalizedStrTags.loyalty_points, 0); c++;

      // PostgREST filter syntax sanitization
      assert.equal(sanitizeGuestSearchFilter('Sharma,(vip)*\\'), 'Sharma vip'); c++;

      // Live normalized guest directory listing + Unicode search + Tenant isolation
      const guestsA = await getGuests();
      assert.equal(guestsA.length, 2); c++;
      assert.ok(guestsA.every((g) => Array.isArray(g.tags) && typeof g.name === 'string')); c++;

      const unicodeMatch = await searchGuests('आर्यन');
      assert.equal(unicodeMatch.length, 1); c++;
      assert.equal(unicodeMatch[0].id, 'g-1'); c++;

      const crossTenantGuest = await getGuestById('g-b1');
      assert.equal(crossTenantGuest, null, 'Cross-tenant guest must not resolve'); c++;
      return c;
    });

    // ── GROUP 2: Reservation Confirmation, PDF Vouchers & Mojibake Scan ──
    await runGroup('2. Reservation Confirmation Endpoint, PDF Generation & UTF-8 Check', async () => {
      let c = 0;

      // Unauthenticated 401
      currentAuthContext = { success: false, status: 401, code: 'NO_TOKEN', message: 'Unauthorized' };
      const r401 = await dispatchExpress(app, { method: 'GET', url: '/api/reservations/33333333-3333-4333-8333-333333333301/confirmation' });
      assert.equal(r401.status, 401); c++;

      // Valid Hotel A user
      currentAuthContext = {
        success: true, status: 200, userId: authUsers[0].id, role: 'hotel_admin', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: authUsers[0], permissions: ['all'],
      };

      // Cross-tenant isolation (Hotel B reservation queried by Hotel A user)
      const rCross = await dispatchExpress(app, { method: 'GET', url: '/api/reservations/33333333-3333-4333-8333-333333333399/confirmation' });
      assert.equal(rCross.status, 404); c++;
      assert.ok(!rCross.text.includes('Cross Tenant Secret Guest')); c++;

      // Null guest fields + negative rate + NaN invoice total -> should return 200 without HTTP 500
      const rNull = await dispatchExpress(app, { method: 'GET', url: '/api/reservations/33333333-3333-4333-8333-333333333301/confirmation' });
      assert.equal(rNull.status, 200, `Expected 200, got ${rNull.status}: ${rNull.text}`); c++;
      assert.equal(rNull.json.success, true); c++;
      assert.ok(rNull.json.whatsappDirectUrl.startsWith('https://wa.me/91'), 'Should fall back to owner WA'); c++;
      assert.ok(!rNull.json.whatsappDirectUrl.includes('++91'), 'No ++91 allowed'); c++;

      // Real PDF generation with edge monetary/date inputs
      assert.equal(calculateNights('invalid-date', 'also-invalid'), 1); c++;
      assert.equal(fmtRs(NaN), 'Rs.0'); c++;
      assert.equal(fmtRs(Infinity), 'Rs.0'); c++;

      const pdfBuf = await generateReservationPdfBuffer({
        reservation: {
          id: '44444444-4444-4444-8444-444444444401',
          hotel_id: HOTEL_A,
          guest_name: 'Rohan Deshmukh',
          guest_phone: null,
          guest_email: null,
          room_no: '101',
          room_category: 'Deluxe Room',
          check_in_date: '2026-11-20',
          check_out_date: 'invalid',
          rate: null,
          invoice_total: 'NaN',
          advance_paid: 500,
          adults: 2,
          children: 0,
        },
        hotel: db.hotels[0],
        settings: db.hotel_settings[0],
      });
      const pdfStr = pdfBuf.toString('latin1');
      assert.ok(pdfStr.startsWith('%PDF-1.'), 'Valid PDF header required'); c++;
      assert.ok(pdfBuf.length > 2000, `PDF too small: ${pdfBuf.length}`); c++;
      assert.ok(!pdfStr.includes('NaN') && !pdfStr.includes('Infinity'), 'PDF must never contain NaN/Infinity'); c++;

      // Whole repo mojibake scan across src/ and server/
      const badSeqs = ['â‚¹', 'â€”', 'â€“', 'â€¢', 'ðŸ'];
      const scanDir = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) scanDir(full);
          else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
            const content = fs.readFileSync(full, 'utf8');
            for (const seq of badSeqs) {
              assert.ok(!content.includes(seq), `Mojibake "${seq}" found in ${full}`);
            }
          }
        }
      };
      scanDir(path.join(ROOT, 'src'));
      scanDir(path.join(ROOT, 'server'));
      c++;
      return c;
    });

    // ── GROUP 3: Staff & Roles (/api/users) & apiFetch 15s Timeout Guard ──
    await runGroup('3. Staff & Roles API (/api/users), Null Safety & 15s Fetch Timeout', async () => {
      let c = 0;

      // Forbidden roles
      currentAuthContext = {
        success: true, status: 200, userId: 'u-rec', role: 'reception', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: { id: 'u-rec', email: 'rec@test.in' }, permissions: [],
      };
      const rRec = await dispatchExpress(app, { method: 'GET', url: '/api/users' });
      assert.equal(rRec.status, 403); c++;

      // Manager allowed to list users; housekeeping_staff has name: null & mobile: null
      currentAuthContext = {
        success: true, status: 200, userId: authUsers[1].id, role: 'manager', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: authUsers[1], permissions: ['operations'],
      };
      const rList = await dispatchExpress(app, { method: 'GET', url: '/api/users' });
      assert.equal(rList.status, 200, `GET /api/users failed: ${rList.text}`); c++;
      assert.equal(rList.json.success, true); c++;
      assert.ok(Array.isArray(rList.json.users) && rList.json.users.length >= 2); c++;
      assert.ok(!rList.json.users.some((u) => u.hotel_id === HOTEL_B), 'Hotel B users leaked'); c++;

      // Manager blocked from creating hotel_admin (privilege escalation protection)
      const rEscalate = await dispatchExpress(app, {
        method: 'POST',
        url: '/api/users',
        body: { name: 'Bad Admin', username: 'esc.admin', email: 'esc@test.in', password: 'StrongPassword#2026', role: 'hotel_admin' },
      });
      assert.equal(rEscalate.status, 403); c++;

      // Hotel admin rejected weak password
      currentAuthContext = {
        success: true, status: 200, userId: authUsers[0].id, role: 'hotel_admin', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: authUsers[0], permissions: ['all'],
      };
      const rWeakPw = await dispatchExpress(app, {
        method: 'POST',
        url: '/api/users',
        body: { name: 'Staff', email: 'staff@test.in', password: 'password1234', role: 'reception' },
      });
      assert.equal(rWeakPw.status, 400); c++;

      // Cross-tenant user deactivation blocked (404/403)
      const rCrossPut = await dispatchExpress(app, {
        method: 'PUT',
        url: `/api/users/${authUsers[2].id}`,
        body: { status: 'Inactive' },
      });
      assert.ok([403, 404].includes(rCrossPut.status), `Cross-tenant PUT returned ${rCrossPut.status}`); c++;

      // Compile api-fetch.ts and verify 15s default AbortController timeout + abort error normalization
      const apiFetchSrc = fs.readFileSync(path.join(ROOT, 'src/lib/api-fetch.ts'), 'utf8');
      assert.ok(apiFetchSrc.includes('15000') && apiFetchSrc.includes('AbortController'), '15s AbortController required'); c++;

      const fetchBundle = await compileTsModule('src/lib/api-fetch.ts', {
        './supabase': `export const supabase = { auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }), refreshSession: async () => ({ data: { session: null }, error: null }) } };`,
        './api': `export const getCurrentHotelId = () => '${HOTEL_A}';`,
      });
      compiledCleanups.push(fetchBundle.cleanup);
      const { apiFetch } = fetchBundle.mod;

      const savedFetch = globalThis.fetch;
      try {
        const extAbort = new AbortController();
        globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
          const makeAbortErr = () => {
            const e = new Error('The operation was aborted');
            e.name = 'AbortError';
            return e;
          };
          if (opts?.signal?.aborted) {
            reject(makeAbortErr());
            return;
          }
          opts?.signal?.addEventListener('abort', () => reject(makeAbortErr()), { once: true });
        });
        const callPromise = apiFetch('/api/users', { signal: extAbort.signal });
        setTimeout(() => extAbort.abort(), 5);
        await assert.rejects(callPromise, (err) => err && err.code === 'ERR_REQUEST_TIMEOUT' && err.error === 'TIMEOUT_ERROR');
        c++;
      } finally {
        globalThis.fetch = savedFetch;
      }
      return c;
    });

    // ── GROUP 4: Destructive Controls & Super Admin Audit Isolation ──
    await runGroup('4. Destructive Bulk Delete Controls & Super Admin Audit Gate', async () => {
      let c = 0;

      // Normal hotel_admin denied
      currentAuthContext = {
        success: true, status: 200, userId: authUsers[0].id, role: 'hotel_admin', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: authUsers[0], permissions: ['all'],
      };
      const rDelAdmin = await dispatchExpress(app, {
        method: 'POST', url: '/api/reservations/delete-all',
        body: { confirmation: 'DELETE ALL RESERVATIONS' },
      });
      assert.equal(rDelAdmin.status, 403); c++;

      const rPosAdmin = await dispatchExpress(app, {
        method: 'POST', url: '/api/pos/remove-test-data',
        body: { confirmation: 'REMOVE POS TEST DATA' },
      });
      assert.equal(rPosAdmin.status, 403); c++;

      // Non-admin company_user ('sales_executive' / isSuperAdmin=false) denied
      currentAuthContext = {
        success: true, status: 200, userId: 'u-comp', role: 'company_user', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: { id: 'u-comp', email: 'sales@mantri.in' }, permissions: [],
      };
      const rDelComp = await dispatchExpress(app, {
        method: 'POST', url: '/api/reservations/delete-all',
        body: { confirmation: 'DELETE ALL RESERVATIONS' },
      });
      assert.equal(rDelComp.status, 403); c++;

      // Verify UI source files strictly gate on super_admin
      const resBoardSrc = fs.readFileSync(path.join(ROOT, 'src/screens/reservations/ReservationBoard.tsx'), 'utf8');
      assert.ok(resBoardSrc.includes("const canDeleteAll = role === 'super_admin'"), 'ReservationBoard must gate Delete All on super_admin'); c++;
      const posDashSrc = fs.readFileSync(path.join(ROOT, 'src/screens/pos/PosDashboard.tsx'), 'utf8');
      assert.ok(posDashSrc.includes("role === 'super_admin'"), 'PosDashboard must gate Remove Test Data on super_admin'); c++;

      // Actual super_admin missing phrase -> 400
      currentAuthContext = {
        success: true, status: 200, userId: 'u-sa', role: 'super_admin', isSuperAdmin: true,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: { id: 'u-sa', email: 'sa@hotelmantri.in' }, permissions: ['all'],
      };
      const rMissingPhrase = await dispatchExpress(app, {
        method: 'POST', url: '/api/pos/remove-test-data',
        body: { confirmation: 'WRONG' },
      });
      assert.equal(rMissingPhrase.status, 400); c++;

      // Actual super_admin WITH confirmation deletes ONLY test data in Hotel A & writes critical audit log
      const rPosClean = await dispatchExpress(app, {
        method: 'POST', url: '/api/pos/remove-test-data',
        body: { confirmation: 'REMOVE POS TEST DATA' },
      });
      assert.equal(rPosClean.status, 200, `Expected 200, got ${rPosClean.text}`); c++;
      assert.equal(db.pos_orders.length, 0); c++;
      assert.equal(db.pos_payments.length, 1, 'Non-test POS payment must be preserved'); c++;
      assert.ok(db.audit_logs.some((l) => l.action === 'POS_REMOVE_TEST_DATA' && l.severity === 'critical')); c++;

      // Actual super_admin WITH confirmation hard-deletes single reservation & logs critical audit entry
      const resCountBefore = db.reservations.length;
      const rHardDel = await dispatchExpress(app, {
        method: 'DELETE',
        url: '/api/reservations/33333333-3333-4333-8333-333333333302?hardDelete=true',
        body: { confirmation: 'HARD DELETE RESERVATION', reason: 'Duplicate test booking' },
      });
      assert.equal(rHardDel.status, 200, `Hard delete failed: ${rHardDel.text}`); c++;
      assert.equal(db.reservations.length, resCountBefore - 1); c++;
      assert.ok(db.audit_logs.some((l) => l.action === 'HARD_DELETE_RESERVATION' && l.severity === 'critical')); c++;

      // Actual super_admin WITH confirmation executes bulk delete-all scoped to HOTEL_A and leaves HOTEL_B intact
      const rBulkDel = await dispatchExpress(app, {
        method: 'POST',
        url: '/api/reservations/delete-all',
        body: { confirmation: 'DELETE ALL RESERVATIONS' },
      });
      assert.equal(rBulkDel.status, 200, `Delete all failed: ${rBulkDel.text}`); c++;
      assert.equal(db.reservations.filter((r) => r.hotel_id === HOTEL_A).length, 0); c++;
      assert.equal(db.reservations.filter((r) => r.hotel_id === HOTEL_B).length, 1, 'Hotel B reservations must remain untouched'); c++;
      assert.ok(db.audit_logs.some((l) => l.action === 'DELETE_ALL_RESERVATIONS' && l.severity === 'critical')); c++;
      // Restore seed reservations for downstream Groups 5-7
      db.reservations = createInitialDb().reservations;
      return c;
    });

    // ── GROUP 5: Room Lifecycle, Housekeeping OOO Protection & Operations UI Guards ──
    await runGroup('5. Room Status Workflow, OOO Protection & Operations Board Guards', async () => {
      let c = 0;
      currentAuthContext = {
        success: true, status: 200, userId: authUsers[0].id, role: 'hotel_admin', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: authUsers[0], permissions: ['all'],
      };

      // OOO room 104 blocked from start-cleaning / complete-cleaning / approve-inspection
      for (const ep of ['/api/housekeeping/start-cleaning', '/api/housekeeping/complete-cleaning', '/api/housekeeping/approve-inspection']) {
        const rOoo = await dispatchExpress(app, { method: 'POST', url: ep, body: { roomNo: '104' } });
        assert.equal(rOoo.status, 409, `${ep} must reject OOO room with 409, got ${rOoo.status}`); c++;
        assert.equal(rOoo.json.code, 'OUT_OF_ORDER_PROTECTED'); c++;
      }

      // Dirty room 103 transitions: Start Cleaning -> Complete Cleaning -> Approve Inspection (role-gated)
      const rStart = await dispatchExpress(app, { method: 'POST', url: '/api/housekeeping/start-cleaning', body: { roomNo: '103' } });
      assert.equal(rStart.status, 200); c++;

      const rComplete = await dispatchExpress(app, { method: 'POST', url: '/api/housekeeping/complete-cleaning', body: { roomNo: '103' } });
      assert.equal(rComplete.status, 200); c++;
      const rm103AfterClean = db.rooms.find((r) => r.room_no === '103');
      assert.equal(rm103AfterClean.housekeeping_status, 'Inspection'); c++;
      assert.equal(db.housekeeping_assignments.find((a) => a.room_no === '103')?.status, 'completed'); c++;

      // Housekeeping staff cannot self-approve inspection
      currentAuthContext = {
        success: true, status: 200, userId: 'u-hk', role: 'housekeeping', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: { id: 'u-hk', email: 'hk@test.in' }, permissions: [],
      };
      const rUnauthInspect = await dispatchExpress(app, { method: 'POST', url: '/api/housekeeping/approve-inspection', body: { roomNo: '103' } });
      assert.equal(rUnauthInspect.status, 403); c++;

      // Manager/hotel_admin approves inspection -> Vacant Clean
      currentAuthContext = {
        success: true, status: 200, userId: authUsers[1].id, role: 'manager', isSuperAdmin: false,
        hotelId: HOTEL_A, hotel: db.hotels[0], user: authUsers[1], permissions: ['operations'],
      };
      const rApprove = await dispatchExpress(app, { method: 'POST', url: '/api/housekeeping/approve-inspection', body: { roomNo: '103' } });
      assert.equal(rApprove.status, 200); c++;
      assert.equal(db.rooms.find((r) => r.room_no === '103').housekeeping_status, 'Vacant Clean'); c++;

      // OperationsBoard & NewReservationWizard regression checks
      const opsSrc = fs.readFileSync(path.join(ROOT, 'src/components/OperationsBoard.tsx'), 'utf8');
      assert.ok(opsSrc.includes('formatFloorBadge') && opsSrc.includes("'Vacant Dirty'"), 'Floor label & dirty-on-move required'); c++;
      assert.ok(opsSrc.includes("Escape"), 'Escape modal dismissal required'); c++;
      const hdrSrc = fs.readFileSync(path.join(ROOT, 'src/components/operations/OperationsHeader.tsx'), 'utf8');
      assert.ok(hdrSrc.includes('overflow-x-hidden') && hdrSrc.includes('flex-wrap'), 'Header overflow fix required'); c++;
      const wizSrc = fs.readFileSync(path.join(ROOT, 'src/components/reservations/NewReservationWizard.tsx'), 'utf8');
      assert.ok(wizSrc.includes('useState<number>(1)') && wizSrc.includes('allowGstExempt'), 'Non-zero room/adult default & GST guard required'); c++;
      return c;
    });

    // ── GROUP 6: Double Booking Prevention & Aiosell Channel Manager ──
    await runGroup('6. Double Booking Prevention & Aiosell Channel Manager Sync/Webhook', async () => {
      let c = 0;

      // Overlapping date vs same-day checkout/checkin boundary (half-open [in, out))
      const clash = await checkRoomAvailability({ hotelId: HOTEL_A, roomNo: '102', checkIn: '2026-11-11', checkOut: '2026-11-13' });
      assert.equal(clash.available, false, 'Overlapping stay must be blocked'); c++;

      const sameDayTurnaround = await checkRoomAvailability({ hotelId: HOTEL_A, roomNo: '102', checkIn: '2026-11-13', checkOut: '2026-11-15' });
      assert.equal(sameDayTurnaround.available, true, 'Same-day check-out/check-in on room 102 after 2026-11-13 must be allowed'); c++;

      // OOO room 104 blocked from assignment
      const oooAvail = await checkRoomAvailability({ hotelId: HOTEL_A, roomNo: '104', checkIn: '2026-11-20', checkOut: '2026-11-22' });
      assert.equal(oooAvail.available, false, 'Out Of Order room 104 must not be assignable'); c++;

      // Category availability excludes OOO room 104 (Deluxe has 4 rooms total: 101, 102, 103, 104 -> 104 OOO = max 3 sellable)
      const catAvail = await getCategoryPhysicalRoomAvailability({
        hotelId: HOTEL_A, categoryId: CAT_DLX_A, checkIn: '2026-11-25', checkOut: '2026-11-27',
      });
      assert.equal(catAvail.totalRooms, 4); c++;
      assert.equal(catAvail.availableRooms, 3, `Expected 3 sellable Deluxe rooms excluding OOO 104, got ${catAvail.availableRooms}`); c++;

      // Authoritative Aiosell inventory excludes OOO room 104
      const invResult = await calculateAuthoritativeInventory(HOTEL_A, '2026-11-25', '2026-11-25', [CAT_DLX_A]);
      assert.ok(invResult && Array.isArray(invResult.matrix) && invResult.matrix.length >= 1); c++;
      assert.equal(invResult.matrix[0].physical, 3, 'Physical sellable Deluxe rooms must exclude OOO room 104'); c++;
      assert.equal(invResult.matrix[0].available, 3, 'Aiosell inventory must subtract OOO room 104'); c++;

      // Chatbot booking-engine stop-sell & OOO protection
      await initializeHotelTenant();
      const beStopSell = await checkLiveAvailability({ checkIn: '2026-12-01', checkOut: '2026-12-02', categoryId: CAT_SUITE_A });
      assert.equal(beStopSell.categories[0].availableRooms, 0, 'Stop-sell date must return 0 rooms on booking engine'); c++;

      // Aiosell webhook timing-safe Basic Auth
      assert.equal(timingSafeWebhookCompare('secret-token', 'secret-token'), true); c++;
      assert.equal(timingSafeWebhookCompare('secret-token', 'short'), false); c++;

      const rWebhook401 = await dispatchExpress(app, {
        method: 'POST', url: '/api/integrations/aiosell/reservations',
        headers: { Authorization: 'Basic ' + Buffer.from('bad:creds').toString('base64') },
        body: { hotelCode: 'HM_TEST_01', bookingId: 'AIO-NEW-1' },
      });
      assert.equal(rWebhook401.status, 401); c++;

      // Inbound Aiosell OTA booking -> idempotent create + retry queue check
      const authHdr = 'Basic ' + Buffer.from('aiosell-test-user:aiosell-test-secret-pw').toString('base64');
      const rOtaCreate = await dispatchExpress(app, {
        method: 'POST',
        url: '/api/integrations/aiosell/reservations',
        headers: { Authorization: authHdr },
        body: {
          hotelCode: 'HM_TEST_01',
          bookingId: 'AIO-IDEMP-881',
          action: 'book',
          channel: 'Booking.com',
          checkin: '2026-12-10',
          checkout: '2026-12-12',
          roomCode: 'DLX',
          rateplanCode: 'EP-SINGLE',
          guestName: 'Meera Nair',
          guestPhone: '9822211100',
          totalAmount: 6400,
          adults: 1,
        },
      });
      assert.equal(rOtaCreate.status, 200, `Webhook failed: ${rOtaCreate.text}`); c++;
      const countAfterFirst = db.reservations.filter((r) => String(r.internal_note || '').includes('AIO-IDEMP-881') || String(r.remarks || '').includes('AIO-IDEMP-881')).length;
      assert.equal(countAfterFirst, 1); c++;

      // Replay exact same bookingId -> no duplicate reservation row!
      await processAiosellReservation({
        hotelCode: 'HM_TEST_01',
        bookingId: 'AIO-IDEMP-881',
        action: 'book',
        channel: 'Booking.com',
        checkIn: '2026-12-10',
        checkOut: '2026-12-12',
        roomCode: 'DLX',
        guestName: 'Meera Nair',
        totalAmount: 6400,
      }, HOTEL_A);
      const countAfterReplay = db.reservations.filter((r) => String(r.internal_note || '').includes('AIO-IDEMP-881') || String(r.remarks || '').includes('AIO-IDEMP-881')).length;
      assert.equal(countAfterReplay, 1, 'Duplicate OTA webhook must remain idempotent'); c++;

      // Modify + Cancel OTA booking flow
      await processAiosellReservation({
        hotelCode: 'HM_TEST_01',
        bookingId: 'AIO-IDEMP-881',
        action: 'modify',
        channel: 'Booking.com',
        checkIn: '2026-12-10',
        checkOut: '2026-12-13',
        roomCode: 'DLX',
        guestName: 'Meera Nair',
        totalAmount: 9600,
      }, HOTEL_A);
      const modifiedOta = db.reservations.find((r) => String(r.internal_note || '').includes('AIO-IDEMP-881') || String(r.remarks || '').includes('AIO-IDEMP-881'));
      assert.equal(modifiedOta.check_out_date, '2026-12-13', 'OTA modification must update stay checkout'); c++;

      await processAiosellReservation({
        hotelCode: 'HM_TEST_01',
        bookingId: 'AIO-IDEMP-881',
        action: 'cancel',
        channel: 'Booking.com',
      }, HOTEL_A);
      const cancelledOta = db.reservations.find((r) => String(r.internal_note || '').includes('AIO-IDEMP-881') || String(r.remarks || '').includes('AIO-IDEMP-881'));
      assert.equal(cancelledOta.status, 'cancelled', 'OTA cancellation must mark reservation cancelled'); c++;

      // Offline upstream inventory sync failure must enqueue durable retry job in channel_sync_jobs
      assert.ok(
        db.channel_sync_jobs.some((j) => j.hotel_id === HOTEL_A && j.job_type === 'INVENTORY_SYNC' && j.status === 'pending'),
        `Expected INVENTORY_SYNC retry job in channel_sync_jobs, got ${JSON.stringify(db.channel_sync_jobs)}`
      ); c++;
      return c;
    });

    // ── GROUP 7: Finance, POS Post-to-Room, Cash Drawer, GST & MTD/YTD Consistency ──
    await runGroup('7. Finance Reconciliation, POS Post-to-Room, Cash Drawer, GST & Weighted KPIs', async () => {
      let c = 0;
      const calcBundle = await compileTsModule('src/lib/calc.ts');
      compiledCleanups.push(calcBundle.cleanup);
      const { buildDerivedReport, buildCashFlow, aggregateDerived, calcGstFull, splitGst } = calcBundle.mod;

      // 7A. Advance Deposit separation + POS non-cash isolation + Bank expense exclusion from Cash Drawer
      const bizDate = '2026-11-10';
      const roomEntries = [
        {
          id: 'rce-stay-1',
          hotel_id: HOTEL_A,
          room_no: '101',
          guest_name: 'Stay Guest',
          report_date: '2026-11-10',
          business_date: '2026-11-10',
          arrival: '2026-11-10',
          departure: '2026-11-12', // 2 nights @ total 2240 => 1120/night earned on Nov 10
          source_category: 'Walking',
          room_rate: 1120,
          taxable_amount: 2000,
          gst_amount: 240,
          total: 2240,
          pay_cash: 1000,
          pay_upi: 1240,
          pay_card: 0,
          pay_bank: 0,
          pay_advance: 0,
          pay_balance: 0,
          pay_ota: 0,
        },
        {
          id: 'rce-future-adv',
          hotel_id: HOTEL_A,
          room_no: '201',
          guest_name: 'Future Booking Advance',
          report_date: '2026-11-10',
          business_date: '2026-11-10',
          arrival: '2026-11-25',
          departure: '2026-11-27',
          created_at: '2026-11-10T09:00:00+05:30',
          source_category: 'Direct',
          total: 4000,
          pay_advance: 1500,
          pay_cash: 1500,
          pay_upi: 0,
          pay_card: 0,
          pay_bank: 0,
          pay_balance: 2500,
          pay_ota: 0,
        },
      ];
      const otherEntries = { housekeeping_supply: 0, other_expense: 0, maintenance_bill: 0, salary_advance: 0, kitchen: 0, other_income: 0 };
      const finExpenses = [
        { category: 'Housekeeping Supply', amount: 300, payment_mode: 'Cash' },
        { category: 'Maintenance', amount: 900, payment_mode: 'Bank' },
      ];
      const otherRevs = [
        { category: 'POS Restaurant (Cash)', amount: 800, payment_mode: 'Cash' },
        { category: 'POS Restaurant (UPI)', amount: 600, payment_mode: 'UPI' },
      ];

      const rep = buildDerivedReport(bizDate, roomEntries, otherEntries, 5000, 10, finExpenses, otherRevs);
      assert.equal(rep.rooms_occupied, 1, 'Only Nov 10 occupied room counts'); c++;
      assert.equal(rep.room_sale_amount, 1120, 'Earned Nov 10 room revenue must exclude Nov 25 future advance'); c++;
      assert.equal(rep.pos_revenue, 1400, 'POS Cash (800) + POS UPI (600) must aggregate into POS revenue'); c++;
      assert.equal(rep.other_cash_revenue_entries, 800, 'Only Cash POS enters physical cash receipts'); c++;
      assert.equal(rep.pay_upi, 1840, 'Room UPI (1240) + POS UPI (600)'); c++;
      assert.equal(rep.cash_expenses, 300, 'Bank expense (900) must not deduct from cash expenses'); c++;

      const cf = buildCashFlow(5000, rep);
      assert.equal(cf.cash_expenses, 300, 'Non-cash Bank expense must NOT reduce physical cash drawer'); c++;
      // Opening 5000 + room/adv cash (2500) + POS cash (800) - cash expense (300) = 8000
      assert.equal(cf.cash_collection, 3300); c++;
      assert.equal(cf.cash_closing, 8000); c++;

      // 7B. Weighted Monthly ADR vs arithmetic daily average & OOO Available Inventory
      const day1 = buildDerivedReport('2026-11-01', [
        { id: 'd1-1', room_no: '101', report_date: '2026-11-01', arrival: '2026-11-01', departure: '2026-11-02', room_rate: 1000, total: 1000, pay_cash: 1000, source_category: 'Walking' },
        { id: 'd1-2', room_no: '102', report_date: '2026-11-01', arrival: '2026-11-01', departure: '2026-11-02', room_rate: 1000, total: 1000, pay_cash: 1000, source_category: 'Walking' },
      ], otherEntries, 0, 10);
      const day2 = buildDerivedReport('2026-11-02', [
        { id: 'd2-1', room_no: '101', report_date: '2026-11-02', arrival: '2026-11-02', departure: '2026-11-03', room_rate: 4000, total: 4000, pay_cash: 4000, source_category: 'Walking' },
        { id: 'd2-2', room_no: '102', report_date: '2026-11-02', arrival: '2026-11-02', departure: '2026-11-03', room_rate: 4000, total: 4000, pay_cash: 4000, source_category: 'Walking' },
        { id: 'd2-3', room_no: '103', report_date: '2026-11-02', arrival: '2026-11-02', departure: '2026-11-03', room_rate: 4000, total: 4000, pay_cash: 4000, source_category: 'Walking' },
        { id: 'd2-4', room_no: '201', report_date: '2026-11-02', arrival: '2026-11-02', departure: '2026-11-03', room_rate: 4000, total: 4000, pay_cash: 4000, source_category: 'Walking' },
      ], otherEntries, 2000, 10);
      // 10 total rooms * 2 days - 2 OOO room nights = 18 available room nights
      const mtdAgg = aggregateDerived([day1, day2], 10, 2, 2);
      assert.equal(mtdAgg.roomRevenue, 18000); c++;
      assert.equal(mtdAgg.roomsSold, 6); c++;
      assert.equal(mtdAgg.arr, 3000, `Weighted ADR must be 18000/6=3000 (not 2500 daily average), got ${mtdAgg.arr}`); c++;
      assert.equal(mtdAgg.revpar, 1000, 'RevPAR = 18000 / 18 = 1000'); c++;
      assert.ok(Math.abs(mtdAgg.occ - (6 / 18) * 100) < 0.01); c++;

      // 7C. GST Exclusive / Inclusive & CGST / SGST / IGST calculations
      const excl = calcGstFull(5000, 'Exclusive', 12);
      const exclSplit = splitGst(excl.gst);
      assert.equal(excl.taxable, 5000); c++;
      assert.equal(excl.gst, 600); c++;
      assert.equal(exclSplit.cgst, 300); c++;
      assert.equal(exclSplit.sgst, 300); c++;
      const incl = calcGstFull(5600, 'Inclusive', 12);
      assert.ok(Math.abs(incl.taxable - 5000) < 0.01, `Expected ~5000, got ${incl.taxable}`); c++;
      assert.ok(Math.abs(incl.gst - 600) < 0.01, `Expected ~600, got ${incl.gst}`); c++;
      assert.ok(Math.abs(splitGst(incl.gst).igst - 600) < 0.01); c++;

      // Future booking advance attributed to payment receipt date, never inflated into earlier earned room revenue
      const ledgerBundle = await compileTsModule('src/lib/financialLedger.ts');
      compiledCleanups.push(ledgerBundle.cleanup);
      const { reconcilePaymentLedger, generateRoomRevenueLedger } = ledgerBundle.mod;
      const futureRes = {
        id: 'res-future-adv-1',
        hotel_id: HOTEL_A,
        guest_name: 'Advance Guest',
        check_in_date: '2026-12-05',
        check_out_date: '2026-12-07',
        rate: 3000,
        invoice_total: 6000,
        advance_paid: 2000,
        payment_mode: 'UPI',
        created_at: '2026-11-10T12:00:00Z',
      };
      const advTxs = reconcilePaymentLedger({ reservations: [futureRes], hotelId: HOTEL_A });
      assert.equal(advTxs.length, 1); c++;
      assert.equal(advTxs[0].payment_date, '2026-11-10', 'Advance cash/UPI collection attributed to receipt date'); c++;
      assert.equal(advTxs[0].payment_method, 'UPI'); c++;
      const earnedOnNov10 = generateRoomRevenueLedger({
        id: futureRes.id,
        hotel_id: HOTEL_A,
        arrival: futureRes.check_in_date,
        departure: futureRes.check_out_date,
        total: futureRes.invoice_total,
      }).filter((e) => e.business_date === '2026-11-10');
      assert.equal(earnedOnNov10.length, 0, 'Future stay must earn Rs.0 room revenue on advance payment date'); c++;

      // 7D. Backend RevenueCalculationService includes non-void non-post_to_room POS collections
      const srvRev = await RevenueCalculationService.calculateDayWiseRevenue({ hotelId: HOTEL_A, date: '2026-11-10' });
      assert.ok(srvRev && srvRev.summary.fbRevenue >= 850, `Expected F&B >= 850, got ${srvRev?.summary?.fbRevenue}`); c++;
      assert.ok(srvRev.summary.collections.upi >= 850, `Expected UPI collection >= 850, got ${srvRev?.summary?.collections?.upi}`); c++;

      // 7E. POS Post to Room: In-house validation + Checked-out rejection + Idempotency + Rollback
      const deletedFolioIds = [];
      const posBundle = await compileTsModule('src/lib/api-pos.ts', {
        './supabase': `
          import { createClient } from '@supabase/supabase-js';
          export const supabase = createClient('${MOCK_SUPABASE_ORIGIN}', '${SYNTH_ANON_JWT}', { auth: { persistSession: false } });
        `,
        './api': `export const getCurrentHotelId = () => '${HOTEL_A}';`,
        './api-frontoffice': `
          export const getFolioCharges = async (entryId) => {
            const r = await fetch('${MOCK_SUPABASE_ORIGIN}/rest/v1/folio_charges?entry_id=eq.' + entryId);
            return r.json();
          };
          export const addFolioCharge = async (input) => {
            const r = await fetch('${MOCK_SUPABASE_ORIGIN}/rest/v1/folio_charges', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Prefer': 'return=representation', 'Accept': 'application/vnd.pgrst.object+json' },
              body: JSON.stringify(input),
            });
            return r.json();
          };
          export const deleteFolioCharge = async (id) => {
            globalThis.__TEST_DELETED_FOLIO_IDS__.push(id);
            await fetch('${MOCK_SUPABASE_ORIGIN}/rest/v1/folio_charges?id=eq.' + id, { method: 'DELETE' });
          };
        `,
      });
      compiledCleanups.push(posBundle.cleanup);
      globalThis.__TEST_DELETED_FOLIO_IDS__ = deletedFolioIds;
      const { postToRoom } = posBundle.mod;

      // Reject checked-out room folio
      await assert.rejects(
        postToRoom('b-co', 'o-co', 'BILL-CO', 450, 'rce-checkedout-1', 'Departed Guest', '101'),
        /already checked out/
      ); c++;

      // Happy path postToRoom + folio charge + payment + balance update
      const post1 = await postToRoom('b-ok', 'o-ok', 'BILL-100', 750, 'rce-inhouse-1', 'InHouse Patron', '102');
      assert.ok(post1.folioChargeId); c++;
      assert.equal(db.folio_charges.filter((f) => f.entry_id === 'rce-inhouse-1').length, 1); c++;
      assert.equal(db.room_chart_entries.find((e) => e.id === 'rce-inhouse-1').pay_balance, 5750, 'Folio balance must increase by 750'); c++;

      // Idempotent retry on same billId -> no second folio_charge
      const post2 = await postToRoom('b-ok', 'o-ok', 'BILL-100', 750, 'rce-inhouse-1', 'InHouse Patron', '102');
      assert.equal(post2.folioChargeId, post1.folioChargeId); c++;
      assert.equal(db.folio_charges.filter((f) => f.entry_id === 'rce-inhouse-1').length, 1); c++;

      // Rollback when pos_payments insert fails
      injectPosPaymentFailure = true;
      await assert.rejects(postToRoom('b-fail', 'o-fail', 'BILL-ERR', 300, 'rce-inhouse-1', 'InHouse Patron', '102'));
      injectPosPaymentFailure = false;
      assert.equal(deletedFolioIds.length, 1, 'Orphaned folio charge must be rolled back on payment error'); c++;

      return c;
    });

    // Print Final Summary
    const passed = results.filter((r) => r.status === 'PASS').length;
    const failed = results.filter((r) => r.status === 'FAIL').length;
    const totalAssertions = results.reduce((sum, r) => sum + (r.checks || 0), 0);
    console.log('\n=== FINAL PRODUCTION READINESS REGRESSION SUMMARY ===');
    console.log(JSON.stringify({ totalGroups: results.length, passedGroups: passed, failedGroups: failed, totalAssertions, results }, null, 2));
    if (failed > 0) process.exitCode = 1;
  } finally {
    globalThis.fetch = originalFetch;
    setHotelResolverForTesting(null);
    delete globalThis.__TEST_DELETED_FOLIO_IDS__;
    for (const cleanup of compiledCleanups) {
      try { cleanup(); } catch { /* ignore */ }
    }
    try {
      await new Promise((r) => setTimeout(r, 300));
      fs.rmSync(path.join(ROOT, 'server/data/documents/reservations', HOTEL_A), { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

await main();
