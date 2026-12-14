/*
  # Extra-Person Charges per Room Category & Reservation

  Adds separate extra-person charge configuration and booking tracking:
  - `room_categories.extra_person_charges` (jsonb): per-category extra adult charges
    e.g. Deluxe: { "person_3": 500 }, Four bedroom: { "person_5": 600 }, Suite: { "person_3": 700, "person_4": 700 }
  - `reservations.extra_person_charge` (numeric): total per-night extra adult charge
  - `reservations.extra_person_details` (jsonb): itemized extra adult selections [{ key, label, charge }]
  - `room_chart_entries.extra_person_charge` (numeric) & `room_chart_entries.extra_person_details` (jsonb)
*/

ALTER TABLE public.room_categories
  ADD COLUMN IF NOT EXISTS extra_person_charges jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.reservations
  ADD COLUMN IF NOT EXISTS extra_person_charge numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE public.reservations
  ADD COLUMN IF NOT EXISTS extra_person_details jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.room_chart_entries
  ADD COLUMN IF NOT EXISTS extra_person_charge numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE public.room_chart_entries
  ADD COLUMN IF NOT EXISTS extra_person_details jsonb NOT NULL DEFAULT '[]'::jsonb;
