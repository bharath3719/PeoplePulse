ALTER TABLE "shift" ADD COLUMN "full_day_minutes" smallint;--> statement-breakpoint
ALTER TABLE "shift" ADD COLUMN "half_day_minutes" smallint;--> statement-breakpoint
-- Shifts that already exist get the thresholds a new one would: the shift less
-- an hour for a meal break, and half of that (core defaultDayThresholds). The
-- seeded 09:30-18:30 day becomes 8h and 4h. Company by company under its own
-- tenant context, as 0008 does, so this holds whether or not the migrating role
-- bypasses row-level security.
DO $$
DECLARE
  company uuid;
BEGIN
  FOR company IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.current_tenant', company::text, true);
    UPDATE shift SET full_day_minutes = t.full, half_day_minutes = greatest(1, t.full / 2)
    FROM (
      SELECT s.id, CASE WHEN l.len > 120 THEN l.len - 60 ELSE l.len END AS full
      FROM shift s,
        LATERAL (SELECT CASE WHEN s.end_minute > s.start_minute THEN s.end_minute - s.start_minute
                             ELSE 1440 - s.start_minute + s.end_minute END AS len) l
      WHERE s.tenant_id = company
    ) t
    WHERE shift.id = t.id;
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);
END $$;--> statement-breakpoint
ALTER TABLE "shift" ALTER COLUMN "full_day_minutes" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "shift" ALTER COLUMN "half_day_minutes" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "shift" ADD CONSTRAINT "shift_day_thresholds_ck" CHECK ("shift"."half_day_minutes" between 1 and "shift"."full_day_minutes" and "shift"."full_day_minutes" <= case
    when "shift"."end_minute" > "shift"."start_minute" then "shift"."end_minute" - "shift"."start_minute"
    else 1440 - "shift"."start_minute" + "shift"."end_minute" end);
