-- Joint classes support: allows one scheduled session to hold several class groups.
-- schedules.group_id stays as the main group so existing screens keep working.
-- schedule_groups lists every group in the session, including the main one, and the
-- database refuses a session if any of its groups already has an overlapping one.

BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

SET LOCAL search_path = public, extensions;

-- 1) Ensure schedules.week_minutes exists and is maintained from time_slots.
ALTER TABLE public.schedules
  ADD COLUMN IF NOT EXISTS week_minutes int4range;

CREATE OR REPLACE FUNCTION public.compute_slot_week_minutes(p_slot_id integer)
RETURNS int4range
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_day text;
  v_start time;
  v_end time;
  v_day_idx integer;
  v_start_min integer;
  v_end_min integer;
BEGIN
  IF p_slot_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT day_of_week, start_time, end_time
    INTO v_day, v_start, v_end
  FROM public.time_slots
  WHERE slot_id = p_slot_id;

  IF v_day IS NULL OR v_start IS NULL OR v_end IS NULL THEN
    RETURN NULL;
  END IF;

  v_day_idx := CASE lower(trim(v_day))
    WHEN 'monday' THEN 0
    WHEN 'tuesday' THEN 1
    WHEN 'wednesday' THEN 2
    WHEN 'thursday' THEN 3
    WHEN 'friday' THEN 4
    WHEN 'saturday' THEN 5
    WHEN 'sunday' THEN 6
    ELSE 0
  END;

  v_start_min := v_day_idx * 1440 + (EXTRACT(HOUR FROM v_start)::integer * 60) + EXTRACT(MINUTE FROM v_start)::integer;
  v_end_min := v_day_idx * 1440 + (EXTRACT(HOUR FROM v_end)::integer * 60) + EXTRACT(MINUTE FROM v_end)::integer;

  IF v_end_min <= v_start_min THEN
    RETURN NULL;
  END IF;

  RETURN int4range(v_start_min, v_end_min, '[)');
END;
$$;

CREATE OR REPLACE FUNCTION public.set_schedule_week_minutes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.week_minutes := public.compute_slot_week_minutes(NEW.slot_id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_schedule_week_minutes ON public.schedules;
CREATE TRIGGER trg_set_schedule_week_minutes
BEFORE INSERT OR UPDATE OF slot_id ON public.schedules
FOR EACH ROW EXECUTE FUNCTION public.set_schedule_week_minutes();

-- Backfill week_minutes for existing schedules
UPDATE public.schedules
SET week_minutes = public.compute_slot_week_minutes(slot_id)
WHERE week_minutes IS NULL AND slot_id IS NOT NULL;

-- 2) Create schedule_groups join table with overlap exclusion constraint
CREATE TABLE IF NOT EXISTS public.schedule_groups (
  schedule_id  integer NOT NULL REFERENCES public.schedules(schedule_id) ON DELETE CASCADE,
  group_id     integer NOT NULL REFERENCES public.class_groups(group_id) ON DELETE CASCADE,
  -- Copied from schedules by triggers so that the exclusion constraint can use them.
  session_id   integer,
  semester_id  integer,
  week_minutes int4range,
  is_scheduled boolean NOT NULL DEFAULT false,
  PRIMARY KEY (schedule_id, group_id),
  CONSTRAINT schedule_groups_no_overlap
    EXCLUDE USING gist (
      group_id WITH =,
      (coalesce(session_id, -1)) WITH =,
      (coalesce(semester_id, -1)) WITH =,
      week_minutes WITH &&
    ) WHERE (is_scheduled)
);

CREATE INDEX IF NOT EXISTS idx_schedule_groups_group ON public.schedule_groups (group_id);
ALTER TABLE public.schedule_groups ENABLE ROW LEVEL SECURITY;

-- 3) Triggers to keep schedule_groups in sync with schedules
CREATE OR REPLACE FUNCTION public.fill_schedule_group()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Lock the session so its time cannot change while a group is being added.
  SELECT s.session_id, s.semester_id, s.week_minutes, coalesce(s.status = 'scheduled', false)
    INTO NEW.session_id, NEW.semester_id, NEW.week_minutes, NEW.is_scheduled
  FROM public.schedules s
  WHERE s.schedule_id = NEW.schedule_id
  FOR SHARE;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS fill_schedule_group ON public.schedule_groups;
CREATE TRIGGER fill_schedule_group
BEFORE INSERT OR UPDATE ON public.schedule_groups
FOR EACH ROW EXECUTE FUNCTION public.fill_schedule_group();

CREATE OR REPLACE FUNCTION public.sync_schedule_groups()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF tg_op = 'UPDATE' AND OLD.group_id IS DISTINCT FROM NEW.group_id THEN
    DELETE FROM public.schedule_groups
    WHERE schedule_id = NEW.schedule_id AND group_id = OLD.group_id;
  END IF;
  IF NEW.group_id IS NOT NULL THEN
    INSERT INTO public.schedule_groups (schedule_id, group_id)
    VALUES (NEW.schedule_id, NEW.group_id)
    ON CONFLICT (schedule_id, group_id) DO NOTHING;
  END IF;
  UPDATE public.schedule_groups SET group_id = group_id
  WHERE schedule_id = NEW.schedule_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS sync_schedule_groups ON public.schedules;
CREATE TRIGGER sync_schedule_groups
AFTER INSERT OR UPDATE ON public.schedules
FOR EACH ROW EXECUTE FUNCTION public.sync_schedule_groups();

-- 4) Backfill: list the main group of every existing schedule
INSERT INTO public.schedule_groups (schedule_id, group_id)
SELECT schedule_id, group_id
FROM public.schedules
WHERE group_id IS NOT NULL
ON CONFLICT (schedule_id, group_id) DO NOTHING;

-- 5) Row Level Security policies for schedule_groups (mirrors schedules policies)
DROP POLICY IF EXISTS "school_officers_all_schedule_groups" ON public.schedule_groups;
CREATE POLICY "school_officers_all_schedule_groups"
ON public.schedule_groups FOR ALL
TO authenticated
USING (is_school_officer())
WITH CHECK (is_school_officer());

DROP POLICY IF EXISTS "department_officers_department_schedule_groups" ON public.schedule_groups;
CREATE POLICY "department_officers_department_schedule_groups"
ON public.schedule_groups FOR ALL
TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.class_groups cg
    WHERE cg.group_id = schedule_groups.group_id
    AND cg.department = get_officer_department()
  )
)
WITH CHECK (
  EXISTS (
    SELECT 1 FROM public.class_groups cg
    WHERE cg.group_id = schedule_groups.group_id
    AND cg.department = get_officer_department()
  )
);

DROP POLICY IF EXISTS "department_officers_read_all_schedule_groups" ON public.schedule_groups;
CREATE POLICY "department_officers_read_all_schedule_groups"
ON public.schedule_groups FOR SELECT
TO authenticated
USING (is_department_officer());

DROP POLICY IF EXISTS "authenticated_read_approved_schedule_groups" ON public.schedule_groups;
CREATE POLICY "authenticated_read_approved_schedule_groups"
ON public.schedule_groups FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.schedules s
    JOIN public.timetables t ON t.timetable_id = s.timetable_id
    WHERE s.schedule_id = schedule_groups.schedule_id
    AND t.status IN ('approved', 'published')
  )
);

DROP POLICY IF EXISTS "public_read_published_schedule_groups" ON public.schedule_groups;
CREATE POLICY "public_read_published_schedule_groups"
ON public.schedule_groups FOR SELECT
TO public
USING (
  EXISTS (
    SELECT 1 FROM public.schedules s
    JOIN public.timetables t ON t.timetable_id = s.timetable_id
    WHERE s.schedule_id = schedule_groups.schedule_id
    AND t.status = 'published'
  )
);

DROP POLICY IF EXISTS "public_read_schedule_groups_when_semester_published" ON public.schedule_groups;
CREATE POLICY "public_read_schedule_groups_when_semester_published"
ON public.schedule_groups FOR SELECT
TO public
USING (
  EXISTS (
    SELECT 1 FROM public.schedules s
    JOIN public.semesters sem ON sem.session_id = s.session_id
    WHERE s.schedule_id = schedule_groups.schedule_id
    AND sem.timetable_status = 'published'
  )
);

COMMENT ON TABLE public.schedule_groups IS 'Join table allowing a single schedule booking to include multiple class groups (joint classes) with overlap protection.';

COMMIT;
