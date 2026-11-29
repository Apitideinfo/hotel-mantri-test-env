# HotelMantri Cloud PMS — Double Booking Protection & Aiosell Channel Manager Verification

## 1. Double Booking & Inventory Over-Selling Protection

| Channel / Entry Point | Overlap & Capacity Controls Verified | Code Location | Result |
|---|---|---|---|
| **Front Desk / PMS** | `checkRoomAvailability` + `getCategoryPhysicalRoomAvailability` enforce half-open stay intervals `[checkIn, checkOut)` so same-day check-out & check-in is allowed while overlapping stays are denied; `Out Of Order`, `Maintenance`, `Blocked`, and `Out of Service` rooms in either `room_status` OR `housekeeping_status` are excluded from sellable supply and physical assignment. | `server/services/ReservationConflictService.js`, `server/services/RoomAssignmentService.js`, `src/components/OperationsBoard.tsx`, `src/components/reservations/NewReservationWizard.tsx` | **PASS (Verified Offline)** |
| **Online Booking Engine** | `checkLiveAvailability` subtracts active reservations, unexpired `booking_holds`, `room_blocks`, `Out Of Order`/`Maintenance` rooms (via both `room_status` & `housekeeping_status`), and enforces `channel_inventory_restrictions.stop_sell = true` (returns `availableRooms = 0`). | `chatbot-booking-api/src/services/availabilityService.js` | **PASS (Verified Offline)** |
| **Aiosell Channel Manager** | `calculateAuthoritativeInventory` subtracts physical rooms marked `Out Of Order`/`Maintenance`/`Blocked`/`Out of Service` (both `room_status` and `housekeeping_status`) alongside active stays & `stop_sell`. `HotelMantriReservationService` applies same OOO guard during inbound OTA auto-assignment. | `server/routes/aiosell.js`, `server/services/integrations/aiosell/HotelMantriReservationService.js` | **PASS (Verified Offline)** |

## 2. Aiosell Channel Manager Flow Coverage

| Capability | Offline Test / Code Verification | Live External Verification |
|---|---|---|
| **Webhook Auth (`POST /api/integrations/aiosell/reservations`)** | **PASS** — `timingSafeWebhookCompare` (SHA-256 constant-time), `403` when disabled, `401` on invalid Basic Auth, `200` on valid credentials. | Pending live Aiosell webhook test |
| **New OTA Reservation & Room/Rate Mapping** | **PASS** — Webhook with `roomCode: 'DLX'`, `rateplanCode: 'EP-SINGLE'` mapped to category `Deluxe Room` and auto-assigned physical room `101`; generated Version 1 confirmation PDF. | Pending live Aiosell sandbox |
| **Duplicate Prevention / Idempotency** | **PASS** — Replaying `bookingId: 'AIO-IDEMP-881'` returned idempotent result with total reservation rows remaining `1`. | Offline verified |
| **Modification & Cancellation** | **PASS** — `action: 'modify'` updated checkout date (`2026-12-13`) + Version 2 PDF; `action: 'cancel'` updated status to `'cancelled'`. | Offline verified |
| **Failed Outbound Sync & Durable Retry Queue** | **PASS** — Outbound push failure in offline mode caught inside `AiosellReservationService`, logged sync warning, and enqueued `INVENTORY_SYNC` (`status: 'pending'`) job into `channel_sync_jobs` via `enqueueChannelSyncJob`. | Live `live.aiosell.com` HTTP push **BLOCKED (Offline Sandbox)** |
| **Property Mapping, Single/Double Rates, Restrictions Push** | Code verified in `server/routes/aiosell.js` & `server/services/channelSyncEngine.js` (`.eq('status', 'mapped')` fixed & exercised). | Live credentials/connectivity **CANNOT-VERIFY Offline** |
