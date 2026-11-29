# HotelMantri Cloud PMS — Release Gates & Weighted Quality Scorecard

**Overall Weighted Readiness Score:** **90 / 100**
**Release Decision:** **CONDITIONALLY APPROVED FOR STAGING -> PRODUCTION PENDING EXTERNAL INTEGRATION & MANUAL AUTH GATES**

---

## 1. Release Gate Verification Table

| Gate | Command / Check | Result | Evidence / Exact Observed Output |
|---|---|---|---|
| **TypeScript Compile** | `npm run typecheck` | **PASS** | `tsc --noEmit -p tsconfig.app.json` -> exit code `0` (`0` errors) |
| **Production Bundle** | `npm run build` | **PASS** | `vite build` -> exit code `0` (`2,176` modules transformed, built in `8.23s`) |
| **Tenant Scope Linter** | `node scripts/lint_tenant_scope.mjs` | **PASS** | Audited `63` files: `28` tenant queries (`25` scoped, `3` allowlisted), `0` violations |
| **Hardcoded Secrets Audit** | `node scripts/test_hardcoded_secrets.mjs` | **PASS** | `8 passed, 0 failed` (exit `0`) |
| **Role Escalation Audit** | `node scripts/test_role_escalation.mjs` | **PASS** | `9 passed, 0 failed` (exit `0`) |
| **Payment Security Hardening** | `node scripts/test_verify_payment_hardening.mjs` | **PASS** | `5 passed, 0 failed` (exit `0`) |
| **Booking API Unit Suite** | `npm --prefix chatbot-booking-api run test:unit` | **PASS** | `26 passed, 0 failed` (`quoteEngine.test.js` + `paymentSecurity.test.js`) |
| **Final Regression Suite (New)** | `node scripts/test_final_production_readiness_suite.mjs` | **PASS** | `7/7` groups PASS, **`130/130` assertions PASS**, `0` failures (offline mock Supabase/Express) |
| **New File ESLint** | `npx eslint src/lib/phone.ts server/routes/pos.js` | **PASS** | `0` errors, `0` warnings (exit `0`) |
| **Accounting & Folio Suite** | `node scripts/test_accounting_reconciliation.mjs` | **PARTIAL / BLOCKED** | **17/18 PASS** offline; Check #18 live Supabase Hotel Gopal `2026-10-01` -> `TypeError: fetch failed` (offline sandbox) |
| **Full Repo Legacy Lint** | `npm run lint` | **FAIL (PRE-EXISTING)** | `1,387` problems (`1,313` errors, `74` warnings) predominantly `@typescript-eslint/no-explicit-any` / `no-unused-vars` in pre-existing files |
| **Dependency Audit / Git History** | `npm audit`, `npm run security:scan` | **BLOCKED (SANDBOX)** | Offline sandbox blocks `registry.npmjs.org` (`ENOTFOUND`) & MSYS2 `sh.exe` (`0xC0000022`) |

---

## 2. Weighted Quality Scorecard Breakdown

| Domain | Weight | Score | Rationale & Verified Evidence |
|---|---:|---:|---|
| 1. Critical Live Bug Remediation | 20% | **19 / 20** | All 5 Phase 1 bugs fixed and proven via Groups 1–4 & 7 (`71` assertions). `-1` for live browser runtime E2E confirmation pending. |
| 2. PMS Operations & Room Lifecycle | 15% | **14 / 15** | Responsive OperationsHeader, floor badge helper, modal Escape, `Rooms=1/Adults=1` defaults, Dirty-on-transfer, `409 OUT_OF_ORDER_PROTECTED`, lifecycle state machine (`17` assertions). `-1` for live 1366x768/1440x900 visual inspection. |
| 3. Double Booking & Aiosell Integration | 15% | **12 / 15** | Half-open `[in, out)` capacity guards across Front Desk / Booking Engine / Aiosell, OOO exclusion, stop-sell, webhook timing-safe Basic Auth, idempotent book/modify/cancel, durable `channel_sync_jobs` retry enqueue (`18` assertions). `-3` for unverified live `live.aiosell.com` push & webhook roundtrip offline. |
| 4. Finance, POS, Cash Drawer, GST & Reports | 20% | **19 / 20** | POS in Day Closing & KPI reports, non-cash Bank/UPI exclusion from cash drawer, advance deposit deferral, `postToRoom` idempotency + atomic rollback, weighted ADR / OOO RevPAR, GST math (`34` assertions + `26` booking API tax tests + `17/18` accounting suite). `-1` for live DB check #18 blocked offline. |
| 5. Security, RBAC & Multi-Tenant Isolation | 20% | **18 / 20** | Super Admin backend + UI enforcement + critical `audit_logs`, `0` tenant violations across 63 files, `8/8` secrets, `9/9` RBAC, `5/5` payment checks, sanitized PostgREST guest search. `-2` for unverified Supabase Dashboard manual settings (`OWNER_MANUAL_STEPS.md`) + offline `npm audit`. |
| 6. Code Quality, Build & Test Automation | 10% | **8 / 10** | Clean `typecheck` (0 errors), clean production `vite build` (8.23s), `0` lint issues on new modules, `130` new automated assertions added. `-2` for legacy `1,387` ESLint backlog (`no-explicit-any` / `no-unused-vars`). |
| **TOTAL WEIGHTED SCORE** | **100%** | **90 / 100** | **CONDITIONALLY APPROVED — Clear remediation closure offline; external smoke validation required at go-live.** |
