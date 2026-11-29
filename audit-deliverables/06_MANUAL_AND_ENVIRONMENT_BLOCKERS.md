# HotelMantri Cloud PMS — Environment Blockers, Manual Steps & Disclosed Limitations

In strict accordance with audit honesty standards, no external credential check, live API verification, or network test has been fabricated as passing. Every limitation below must be closed in staging/production before final customer sign-off.

## 1. Environment / Sandbox Verification Constraints

1. **Offline Supabase Egress Blocked (`ENOTFOUND` / `fetch failed`):**
   - Affected scripts:
     - `scripts/test_accounting_reconciliation.mjs` check #18 (`Hotel Gopal 2026-10-01`) failed with `TypeError: fetch failed` while checks 1–17 passed (`17/18`).
     - `scripts/test_rls_lockdown.mjs`, live RLS checks in `scripts/security_attack_suite.mjs`, `scripts/test_redis_and_sync_queue_suite.mjs`, `scripts/test_channel_manager_rbac_suite.mjs`, `scripts/test_channel_inventory_exact_matching.mjs`, `scripts/test-housekeeping-security-suite.mjs`, `scripts/test_meta_whatsapp_integration.mjs`, `scripts/test_hotel_admins_tamper.mjs`, and `chatbot-booking-api` Supabase integration tests were not executed against live `.env` Supabase to protect live production data and due to sandbox DNS blocks.
   - Pre-existing sandbox issue: `scripts/test_meta_whatsapp_webhook_suite.mjs` uses a custom lightweight HTTP mock lacking `res.removeHeader` / `req.socket` required by Helmet v8 in local offline loopback tests.

2. **External Third-Party Integrations Not Exercised Live:**
   - **Aiosell Channel Manager (`live.aiosell.com`):** Webhook HMAC/Basic Auth, idempotency, mapping resolution, inventory OOO exclusion, modify/cancel, and `channel_sync_jobs` retry enqueue were verified via `scripts/test_final_production_readiness_suite.mjs` Group 6 offline. Actual HTTP 200/4xx roundtrips with live Aiosell partner credentials remain **UNVERIFIED Offline**.
   - **Razorpay & Meta WhatsApp Cloud API:** Signature HMAC, token expiry, fail-closed missing secret, and WA Indian mobile formatting are verified offline; live PSP capture callbacks and Meta template dispatch were not invoked externally.
   - **Upstash Redis:** Distributed room locks and caching paths have code verification; live Redis cluster TLS calls were not executed offline.

3. **Tooling / Scanner Constraints:**
   - **`npm audit`:** Blocked offline (`ENOTFOUND registry.npmjs.org`). Must be run in CI/staging with registry access.
   - **`npm run security:scan` (`scan_git_history_secrets.mjs`):** MSYS2 Git `sh.exe` exits with `0xC0000022` in the Windows sandbox. Runtime static scan (`test_hardcoded_secrets.mjs`) passed `8/8`.
   - **Headless Browser UI Tests:** Responsive CSS structure and modal handlers were verified by static code inspection and Vite production compilation (`2,176` modules). Live rendered pixel screenshots at `1366x768` and `1440x900` across interactive screens were not executed inside CLI sandbox.

## 2. Mandatory Owner / Admin Manual Prerequisites (`OWNER_MANUAL_STEPS.md`)

1. Disable public self-signup and enable strict email confirmation + minimum 12-character password policy in the Supabase Auth Dashboard.
2. Rotate any historical Supabase service-role / anon / Aiosell / Razorpay / Meta WhatsApp secrets if prior git history (`OWNER_MANUAL_STEPS.md`) contained exposure risk.
3. Verify SQL migrations in `supabase/migrations/` (`channel_sync_jobs`, `audit_logs`, `housekeeping_status` constraints, `role_aware_policies`) are applied in target database.
4. Configure live hotel GST settings (`gst_registered`, `gstin`, `gst_mode`, `default_gst_slab`) per property and verify live Aiosell property/room/rate mappings before enabling auto-sync.
5. Run final staging smoke tests (1 Guest Search, 1 PDF Download, 1 POS Post-to-Room, 1 Aiosell Inventory Push, 1 Day Close) before general traffic cutover.
