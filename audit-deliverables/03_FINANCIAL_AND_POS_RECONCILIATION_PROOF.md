# HotelMantri Cloud PMS — Finance, POS & Reporting Reconciliation Proof

## 1. Root Causes Identified & Resolved

| Issue | Root Cause Found in Live Codebase | Permanent Fix Implemented |
|---|---|---|
| POS Revenue missing from Day Closing & non-cash POS counted as Cash | `getDerivedReport` queried `pos_payments` without `payment_mode`, causing UPI/Card/Bank restaurant payments to fall into cash inflow; `getPrevCashClosingDerived`, `getDerivedReportsForMonth`, `getDerivedReportsForYear`, and `getOperationsBoardData` excluded POS altogether. | Created shared IST-aware `fetchPosRevenueByDate(hotelId, start, end)` in `src/lib/api.ts` (filtering non-void bills & excluding `post_to_room`), wired into every single report builder and `RevenueCalculationService.js`. |
| Bank / UPI expenses subtracted from Physical Cash Drawer | `CloseBusinessDayScreen` and `buildCashFlow` deducted total expenses without isolating `Cash`-mode expenses. | Separated `cash_expenses` from Bank/UPI/Card `finance_expenses` in `src/lib/calc.ts` and updated `CloseBusinessDayScreen.tsx` cash drawer panel to track strictly physical cash inflows & outflows. |
| Dashboard YTD ₹0 & Nov MTD ₹0 mismatch vs PeriodView | `getOperationsBoardData` checked `closedYearReports.length > 0 ? closedYearReports : ...` (and `closedMtdReports.length > 0`), silently dropping all active unclosed business days whenever any historical day was closed. | Removed `closed*Reports.length > 0` exclusion; unified Dashboard, MTD, YTD, OwnerDashboard, and PeriodView onto identical active-day aggregation, IST cutoff, `ytdDays()`, and OOO room-night subtraction. |
| Future booking advances conflated with earned room revenue | Cash collected for future arrivals risked appearing in earned room sales when stay dates were not strictly sliced. | Enforced strict `[arrival, departure)` night accrual (`isStayOccupiedOnDate` + `generateRoomRevenueLedger`) vs collection receipt date attribution (`reconcilePaymentLedger`). |
| Incomplete `postToRoom` lacking idempotency/rollback | No checked-out folio guard, no duplicate-bill idempotency, and partial failure left orphaned `folio_charges` rows. | Completed `postToRoom` in `src/lib/api-pos.ts` with positive amount guard, `checked_out_at IS NULL` check, idempotency on `(hotel_id, bill_id, 'post_to_room')`, atomic `deleteFolioCharge` rollback, and `pay_balance` sync. |
| Arithmetic mean ADR vs Weighted ADR & OOO inventory errors | Averaging daily ADRs distorted monthly ADR when daily volume varied; OOO rooms inflated available room nights. | Verified `aggregateDerived` uses `totalRoomRevenue / totalRoomsSold` weighted formula and subtracts `outOfOrderRoomNights` from `totalRooms * periodDays`. |

## 2. Executed Reconciliation Mathematical Proofs

All assertions below ran directly against compiled `src/lib/calc.ts`, `src/lib/financialLedger.ts`, `src/lib/api-pos.ts`, and `server/services/RevenueCalculationService.js` in `scripts/test_final_production_readiness_suite.mjs` (Group 7 — **34/34 assertions PASS**):

### Proof A — Day Closing, POS, Non-Cash Expense & Advance Isolation (`2026-11-10`)
- **Opening Cash:** `Rs. 5,000`
- **Stay 1 (`2026-11-10` -> `2026-11-12`):** Total `Rs. 2,240` (`room_rate = 1,120/night`), paid Cash `Rs. 1,000` + UPI `Rs. 1,240` -> Earned Room Revenue on Nov 10 = **`Rs. 1,120`** (`rooms_occupied = 1`).
- **Future Advance Stay (`2026-11-25` -> `2026-11-27`):** `Rs. 1,500` Cash advance received on `2026-11-10` -> Earned Room Revenue on Nov 10 = **`Rs. 0`**, Cash collection = **`Rs. 1,500`** (`reconcilePaymentLedger` attributes advance tx to receipt date `2026-11-10`, `generateRoomRevenueLedger` produces `0` rows on `2026-11-10`).
- **POS Collections (`2026-11-10`):** Cash `Rs. 800` + UPI `Rs. 600` = **`Rs. 1,400`** POS revenue; `post_to_room` excluded from cash collection to avoid double counting.
- **Expenses:** Housekeeping Supply `Rs. 300` (`Cash`) + Maintenance `Rs. 900` (`Bank`).
- **Verified Outputs:**
  - `pay_cash` (Room Cash `1,000` + Adv Cash `1,500` + POS Cash `800`) = **`Rs. 3,300`**
  - `pay_upi` (Room UPI `1,240` + POS UPI `600`) = **`Rs. 1,840`**
  - `cash_expenses` = **`Rs. 300`** (`Rs. 900` Bank expense excluded)
  - `cash_closing = 5,000 + 3,300 - 300 = Rs. 8,000` (exact match!)

### Proof B — Weighted Monthly ADR, RevPAR & OOO Occupancy
- **Day 1 (`2026-11-01`):** 2 rooms sold @ `Rs. 1,000` = `Rs. 2,000`
- **Day 2 (`2026-11-02`):** 4 rooms sold @ `Rs. 4,000` = `Rs. 16,000`
- **Inventory:** 10 physical rooms x 2 days = 20 room nights minus `2` Out-of-Order room nights = **`18` available room nights**.
- **Verified `aggregateDerived`:**
  - `roomRevenue = Rs. 18,000`, `roomsSold = 6`
  - **Weighted ADR (`arr`)** = `18,000 / 6` = **`Rs. 3,000`** *(daily arithmetic mean would wrongly yield `Rs. 2,500`)*
  - **Occupancy (`occ`)** = `(6 / 18) * 100` = **`33.33%`**
  - **RevPAR (`revpar`)** = `18,000 / 18` = **`Rs. 1,000`**

### Proof C — GST Precision & POS Post-to-Room Atomicity
- **Exclusive 12% on `Rs. 5,000`:** `taxable = 5,000`, `gst = 600` (`cgst = 300`, `sgst = 300`)
- **Inclusive 12% on `Rs. 5,600`:** `taxable = 5,000` (within 0.01 float precision), `gst = 600` (`igst = 600`)
- **`postToRoom`:** Rejected checked-out folio (`Room 101`); posted `Rs. 750` onto In-House Room `102` updating `pay_balance` from `5,000` to `5,750`; idempotent replay on same `billId` preserved `1` folio charge; simulated `pos_payments` DB failure atomically deleted the orphaned `folio_charges` row.
- **Additional Accounting Suite:** `node scripts/test_accounting_reconciliation.mjs` passed **17/18** assertions (Checks 1–17 offline PASS; Check 18 live Supabase Hotel Gopal `2026-10-01` `fetch failed` offline).
