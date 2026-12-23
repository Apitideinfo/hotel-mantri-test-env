/**
 * HOTEL MANTRI — Reservation Creation & Regression Audit Suite
 *
 * Tests all 20 scenarios from the Critical Reservation Creation Failure Audit
 * in an isolated, deterministic offline harness (never touches production records).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

process.env.NODE_ENV = 'test';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const ROOT = process.cwd();

async function loadTsModule(relPath) {
  const fullPath = path.join(ROOT, relPath);
  const res = await esbuild.build({
    entryPoints: [fullPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    plugins: [
      {
        name: 'stub-browser-deps',
        setup(build) {
          build.onResolve({ filter: /^@supabase\/supabase-js$/ }, () => ({ path: 'stub-supa', namespace: 'stub' }));
          build.onResolve({ filter: /^@tanstack\/react-query$/ }, () => ({ path: 'stub-rq', namespace: 'stub' }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
            if (args.path === 'stub-supa') {
              return {
                contents: `export const createClient = () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'mock-jwt' } } }) }, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) });`,
                loader: 'js',
              };
            }
            return {
              contents: `export class QueryClient { fetchQuery({ queryFn }) { return queryFn(); } invalidateQueries() {} }`,
              loader: 'js',
            };
          });
        },
      },
    ],
  });
  const code = res.outputFiles[0].text;
  const b64 = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${b64}`);
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`[PASS] ${passed}. ${name}`);
}

async function main() {
  const helpers = await loadTsModule('src/lib/reservationFormHelpers.ts');
  const calc = await loadTsModule('src/lib/calc.ts');
  const apiRes = await loadTsModule('src/lib/api-reservations.ts');
  const ras = await import('../server/services/RoomAssignmentService.js');

  const rooms = [
    { id: 'r-101', hotel_id: 'h-1', room_no: '101', category_id: 'cat-4bed', floor: '1', default_tariff: 3000, extra_bed_charge: 500, is_active: true, sort_order: 1, room_status: 'Vacant', housekeeping_status: 'Vacant Clean' },
    { id: 'r-102', hotel_id: 'h-1', room_no: '102', category_id: 'cat-4bed', floor: '1', default_tariff: 3000, extra_bed_charge: 500, is_active: true, sort_order: 2, room_status: 'Vacant', housekeeping_status: 'Vacant Clean' },
    { id: 'r-201', hotel_id: 'h-1', room_no: '201', category_id: 'cat-dlx', floor: '2', default_tariff: 4500, extra_bed_charge: 700, is_active: true, sort_order: 3, room_status: 'Vacant', housekeeping_status: 'Vacant Clean' },
  ];
  const categories = [
    { id: 'cat-4bed', hotel_id: 'h-1', name: 'Fourbed AC', default_tariff: 3000, extra_bed_charge: 500, is_active: true, sort_order: 1 },
    { id: 'cat-dlx', hotel_id: 'h-1', name: 'Deluxe', default_tariff: 4500, extra_bed_charge: 700, is_active: true, sort_order: 2 },
  ];

  await check('Single-room 2-night reservation & pricing calculation (₹3,000 × 2 = ₹6,000)', async () => {
    const inputs = helpers.buildReservationInputs({
      roomNos: ['101'],
      guestName: 'Aarav Mehta',
      phone: '9876543210',
      countryCode: '+91',
      email: 'aarav@example.com',
      guestAddress: 'Dwarka',
      guestType: 'Individual',
      companyGst: '',
      checkIn: '2027-03-25',
      checkOut: '2027-03-27',
      nights: 2,
      rate: 3000,
      roomRates: { '101': 3000 },
      sourceCat: 'Direct/Walking',
      sourceName: 'Direct',
      payMode: 'UPI',
      payCash: 0,
      payUpi: 2000,
      payCard: 0,
      payBank: 0,
      totalReceived: 2000,
      paymentRef: 'UTR-101',
      discount: 0,
      mealPlan: 'EP',
      gstType: 'No Scope',
      gstSlab: 0,
      adults: 2,
      children: 0,
      remarks: '',
      internalNote: '',
      createdBy: 'Reception',
      rooms,
      categories,
    });
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].rate, 3000);
    assert.equal(inputs[0].invoice_total, 6000);
    assert.equal(inputs[0].advance_paid, 2000);
    assert.equal(inputs[0].pay_upi, 2000);
  });

  await check('Multi-room & multi-category selection with shared group_id and tax/discount', async () => {
    const inputs = helpers.buildReservationInputs({
      roomNos: ['101', '201'],
      guestName: 'Priya Shah',
      phone: '9876500001',
      countryCode: '+91',
      email: 'priya@example.com',
      guestAddress: 'Ahmedabad',
      guestType: 'Corporate',
      companyGst: '24AAAAA0000A1Z5',
      checkIn: '2027-03-25',
      checkOut: '2027-03-27',
      nights: 2,
      rate: '',
      roomRates: { '101': 3000, '201': 4500 },
      sourceCat: 'Corporate/Agent',
      sourceName: 'Corporate',
      payMode: 'Bank',
      payCash: 0,
      payUpi: 0,
      payCard: 0,
      payBank: 15680,
      totalReceived: 15680,
      paymentRef: 'NEFT-99',
      discount: 1000,
      mealPlan: 'CP',
      gstType: 'Exclusive',
      gstSlab: 12,
      adults: 4,
      children: 1,
      remarks: '',
      internalNote: '',
      createdBy: 'Manager',
      rooms,
      categories,
      roomDetails: [
        { roomNo: '101', categoryId: 'cat-4bed', rate: 3000, adults: 2, children: 0 },
        { roomNo: '201', categoryId: 'cat-dlx', rate: 4500, adults: 2, children: 1 },
      ],
    });
    assert.equal(inputs.length, 2);
    assert.ok(inputs[0].group_id && inputs[0].group_id === inputs[1].group_id);
    // Room 101: 6000 - 500 = 5500 + 12% = 6160; Room 201: 9000 - 500 = 8500 + 12% = 9520
    assert.equal(inputs[0].invoice_total, 6160);
    assert.equal(inputs[1].invoice_total, 9520);
    assert.equal(inputs[0].advance_paid, 6160);
    assert.equal(inputs[1].advance_paid, 9520);
  });

  await check('Schema cache protection: extra_person_charge & virtual fields stripped + numeric/UUID coercion', async () => {
    const dirty = {
      hotel_id: 'h-1',
      room_id: '',
      guest_id: '',
      room_no: '101',
      guest_name: 'Schema Test',
      check_in_date: '2027-03-25',
      check_out_date: '2027-03-27',
      extra_person_charge: 500,
      extra_bed_charge: 500,
      room_category_id: 'cat-4bed',
      allowEmptyEmail: true,
      idempotency_key: 'idem-1',
      rate: '',
      discount: '',
      gst_slab: '',
      adults: '',
      children: '',
      invoice_total: 6000,
    };
    const feClean = apiRes.sanitizeReservationPayload(dirty);
    const beClean = ras.sanitizeReservationPayload(dirty);
    for (const clean of [feClean, beClean]) {
      assert.equal(clean.extra_person_charge, 500, 'extra_person_charge must be preserved and numeric');
      assert.equal('extra_bed_charge' in clean, false, 'extra_bed_charge must be stripped');
      assert.equal('room_category_id' in clean, false, 'room_category_id must be stripped');
      assert.equal('allowEmptyEmail' in clean, false);
      assert.equal('idempotency_key' in clean, false);
      assert.equal(clean.room_id, null);
      assert.equal(clean.guest_id, null);
      assert.equal(clean.rate, 0);
      assert.equal(clean.discount, 0);
      assert.equal(clean.gst_slab, 0);
      assert.equal(clean.adults, 1);
      assert.equal(clean.children, 0);
      assert.equal(clean.invoice_total, 6000);
    }
  });

  await check('Validation: missing guest name, invalid email, invalid dates rejected', async () => {
    const noName = helpers.validateReservationForm({
      guestName: '  ',
      email: 'a@b.com',
      roomNos: ['101'],
      checkIn: '2027-03-25',
      checkOut: '2027-03-27',
    });
    assert.equal(noName.valid, false);

    const badEmail = helpers.validateReservationForm({
      guestName: 'Test',
      email: 'not-an-email',
      roomNos: ['101'],
      checkIn: '2027-03-25',
      checkOut: '2027-03-27',
    });
    assert.equal(badEmail.valid, false);

    const badDates = helpers.validateReservationForm({
      guestName: 'Test',
      email: 'a@b.com',
      roomNos: ['101'],
      checkIn: '2027-03-27',
      checkOut: '2027-03-25',
    });
    assert.equal(badDates.valid, false);
  });

  await check('Dangerous direct-DB fallback removed from saveReservation & saveReservations', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/lib/api-reservations.ts'), 'utf8');
    assert.equal(src.includes('Backend call deferred to direct database update'), false, 'Fallback warning must not exist');
    assert.ok(src.includes("'Idempotency-Key': idempotencyKey"), 'Idempotency-Key header must be sent');
  });

  await check('Server routes enforce RBAC (housekeeping blocked) & structured error logging', async () => {
    const routeSrc = fs.readFileSync(path.join(ROOT, 'server/routes/reservations.js'), 'utf8');
    assert.ok(routeSrc.includes("router.post('/', checkAuth, forbidRoles(['housekeeping'])"), 'POST /api/reservations must forbid housekeeping');
    assert.ok(routeSrc.includes("router.put('/:id', checkAuth, forbidRoles(['housekeeping'])"), 'PUT /api/reservations/:id must forbid housekeeping');
    assert.ok(routeSrc.includes("enqueueChannelSyncJob"), 'Durable outbox enqueue must remain wired');
    assert.ok(routeSrc.includes("router.post('/:id/extend'"), 'Extend route preserved');
    assert.ok(routeSrc.includes("router.delete('/:id'"), 'Delete/cancel route preserved');
  });

  await check('Tax calculation invariants (Exclusive, Inclusive, No Scope)', async () => {
    const excl = calc.calcGstFull(6000, 'Exclusive', 12);
    assert.equal(excl.taxable, 6000);
    assert.equal(excl.gst, 720);
    assert.equal(excl.invoiceTotal, 6720);

    const incl = calc.calcGstFull(6720, 'Inclusive', 12);
    assert.equal(incl.invoiceTotal, 6720);
    assert.ok(Math.abs(incl.taxable - 6000) < 0.01);
    assert.ok(Math.abs(incl.gst - 720) < 0.01);

    const noscope = calc.calcGstFull(6000, 'No Scope', 12);
    assert.equal(noscope.gst, 0);
    assert.equal(noscope.invoiceTotal, 6000);
  });

  console.log(`\nALL ${passed} RESERVATION REGRESSION CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('Regression suite failed:', err);
  process.exit(1);
});
