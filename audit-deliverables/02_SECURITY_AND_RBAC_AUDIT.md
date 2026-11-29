# HotelMantri Cloud PMS — Security, RBAC & Multi-Tenant Isolation Audit

**Branch:** `security/remediation` | **Commit:** `d06308abf555a3ba355a369ecc000098b89fae66` | **Audit Date:** `2026-11-30`

## 1. Security Posture Summary

Every remediation fix preserved existing PostgreSQL RLS architecture, fail-closed JWT & hotel context verification (`resolveAuthorizedHotel`), timing-safe HMAC/webhook checks, and database-derived RBAC (`hotel_admins` + `app_metadata`, never trusting `user_metadata`).

### Key Hardening Enforced & Verified

1. **Super Admin Exclusive Destructive Controls:**
   - Added `requireSuperAdmin` in `server/middleware/auth.js` checking strict `req.auth?.isSuperAdmin === true` (`403 SUPER_ADMIN_REQUIRED`).
   - Added backend `POST /api/reservations/delete-all` (phrase: `"DELETE ALL RESERVATIONS"`), gated `DELETE /api/reservations/:id?hardDelete=true` (phrase: `"HARD DELETE RESERVATION"`), and created `server/routes/pos.js` with `POST /api/pos/remove-test-data` (phrase: `"REMOVE POS TEST DATA"`).
   - Every destructive Super Admin operation records a `severity: 'critical'` entry in `audit_logs` with `user_id`, `role`, `hotel_id`, `record_id`, `reason`, `requestId`, and `metadata`.
   - Frontend gating in `src/screens/reservations/ReservationBoard.tsx` and `src/screens/pos/PosDashboard.tsx` uses strict `role === 'super_admin'`, hiding bulk/destructive actions from `hotel_admin`, `manager`, `reception`, and non-admin `company_user` (`sales_executive`).

2. **Multi-Tenant Query & Search Sanitization:**
   - Added `hotel_id` scoping to `getGuestById` (`src/lib/api-crm.ts`) and verified `.eq('hotel_id', hotelId)` on `GET/POST/PUT/DELETE` paths in `/api/reservations`, `/api/users`, `/api/housekeeping`, and `/api/pos`.
   - Added `sanitizeGuestSearchFilter` stripping PostgREST boolean filter operators `,()*\\` before `.or(...)` interpolation in `searchGuests`.
   - Updated `scripts/tenant_scope_allowlist.json` (`metaWhatsAppService.js` shifted line offsets); `node scripts/lint_tenant_scope.mjs` audited **63 files** and **28 tenant queries** with **0 violations**.

3. **Staff & Housekeeping Authorization Integrity:**
   - `/api/users` enforces `requireRoles(['hotel_admin', 'owner', 'manager', 'super_admin'])`, rejects privilege escalation (`manager` creating `hotel_admin`, or any user assigning `super_admin`), enforces `>= 12`-character non-common passwords, and handles null `housekeeping_staff` attributes cleanly.
   - `/api/housekeeping/approve-inspection` & `/reject-inspection` enforce supervisor/management role checks and return `409 OUT_OF_ORDER_PROTECTED` when touching Out-of-Order rooms.

4. **Payment, Secrets & Webhook Integrity:**
   - `node scripts/test_hardcoded_secrets.mjs`: **8/8 PASS** (fail-closed missing/short `RAZORPAY_WEBHOOK_SECRET` and `GUEST_CHECKOUT_SECRET`, 0 legacy fallback secrets).
   - `node scripts/test_role_escalation.mjs`: **9/9 PASS** (`user_metadata` tampering completely ignored in favor of database `hotel_admins` role).
   - `node scripts/test_verify_payment_hardening.mjs`: **5/5 PASS** (client-supplied payment amount ignored; `verifyRazorpayHmacSignature` + lifecycle verified).
   - `chatbot-booking-api` `test:unit`: **26/26 PASS** (HMAC quote tokens, Razorpay signature, raw-body webhook validation, amount/currency tampering).
   - `AiosellWebhookController`: SHA-256 pre-hashed `crypto.timingSafeEqual` Basic Auth check verified in Suite Group 6.

## 2. Unverified / Environment-Scoped Security Gaps

| Item | Status | Reason / Mitigation |
|---|---|---|
| Live Supabase RLS lockdown scripts (`test_rls_lockdown.mjs`, `security_attack_suite.mjs` live checks) | **BLOCKED (Offline Sandbox)** | Sandbox blocks outbound HTTPS (`ENOTFOUND mtfycmdoqzzyxhjmfvuv.supabase.co`). Must run against staging/production project with egress enabled before final sign-off. |
| Git history secret scanner (`npm run security:scan`) | **BLOCKED (Windows Sandbox `0xC0000022`)** | Bundled MSYS2 `git/sh.exe` is blocked inside sandbox (`exit 0xC0000022`). Static working-tree secret scan (`test_hardcoded_secrets.mjs`) passed **8/8**. |
| `npm audit` dependency CVE check | **BLOCKED (Offline Sandbox)** | Registry lookup requires network egress (`registry.npmjs.org`). |
| Supabase Auth Dashboard manual toggles (`OWNER_MANUAL_STEPS.md`) | **MANUAL ACTION REQUIRED** | Cannot be verified via Git code alone: confirm public signups disabled, email confirmation ON, min password length 12, and credential rotation complete. |
