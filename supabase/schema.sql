-- ============================================================================
-- 1. SYSTEM CONFIG & SECURITY HELPERS
-- ============================================================================

CREATE TABLE IF NOT EXISTS system_config (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  default_fractions NUMERIC[] NOT NULL DEFAULT '{0.5, 0.3, 0.2}',
  default_total_days INT NOT NULL DEFAULT 7,
  default_time_of_day TIME NOT NULL DEFAULT '09:00:00',
  default_stage_rules JSONB NOT NULL DEFAULT '{
    "0": { "receiver": "client", "template": "initial_request" },
    "1": { "receiver": "client", "template": "gentle_reminder" },
    "2": { "receiver": "client", "template": "standard_followup" },
    "3": { "receiver": "client", "template": "urgent_warning" },
    "4": { "receiver": "practitioner", "template": "escalation_notice" }
  }'::jsonb
);

-- Insert initial global fallback row safely
INSERT INTO system_config (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

-- Helper function to read the x-session-token HTTP header safely
CREATE OR REPLACE FUNCTION get_request_session_token()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    current_setting('request.headers', true)::json->>'x-session-token',
    ''
  );
$$;


-- ============================================================================
-- 2. PRACTITIONERS
-- ============================================================================

CREATE TABLE IF NOT EXISTS practitioners (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT UNIQUE NOT NULL,
  firm_name TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  -- Nullable override columns (NULL indicates inheritance from system_config id = 1)
  default_fractions NUMERIC[] DEFAULT NULL,
  default_total_days INT DEFAULT NULL,
  default_time_of_day TIME DEFAULT NULL,
  custom_stage_rules JSONB DEFAULT NULL
);

ALTER TABLE practitioners ENABLE ROW LEVEL SECURITY;

-- Optional: Function & trigger to automatically sync new auth users to practitioners
-- CREATE OR REPLACE FUNCTION public.handle_new_practitioner()
-- RETURNS TRIGGER AS $$
-- BEGIN
--   INSERT INTO public.practitioners (id, email)
--   VALUES (NEW.id, NEW.email);
--   RETURN NEW;
-- END;
-- $$ LANGUAGE plpgsql SECURITY DEFINER;
--
-- CREATE OR REPLACE TRIGGER on_auth_user_created
--   AFTER INSERT ON auth.users
--   FOR EACH ROW EXECUTE FUNCTION public.handle_new_practitioner();

DROP POLICY IF EXISTS "Practitioners can view their own profile" ON practitioners;
CREATE POLICY "Practitioners can view their own profile"
ON practitioners FOR SELECT
USING (auth.uid() = id);

DROP POLICY IF EXISTS "Practitioners can update their own profile" ON practitioners;
CREATE POLICY "Practitioners can update their own profile"
ON practitioners FOR UPDATE
USING (auth.uid() = id);


-- ============================================================================
-- 3. REQUEST SESSIONS
-- ============================================================================

CREATE TABLE IF NOT EXISTS request_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  practitioner_id UUID REFERENCES practitioners(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL,
  client_contact TEXT NOT NULL,
  token TEXT UNIQUE NOT NULL DEFAULT gen_random_uuid()::text,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  client_timezone TEXT NOT NULL DEFAULT 'America/New_York',
  
  -- Queue & Escalation State
  reminder_stage INT NOT NULL DEFAULT 0,
  events_total_count INT NOT NULL DEFAULT 0,
  events_sent_count INT NOT NULL DEFAULT 0,
  last_event_time TIMESTAMPTZ,
  next_event_time TIMESTAMPTZ, -- Trigger-managed exact copy of events_queue[1]
  events_queue TIMESTAMPTZ[] NOT NULL DEFAULT '{}'::timestamptz[],
  
  pending INT NOT NULL DEFAULT 0 -- Trigger-managed count of unuploaded items
);

-- Partial Index for ultra-fast pg_cron polling
CREATE INDEX IF NOT EXISTS idx_request_sessions_due_cron
ON request_sessions (next_event_time)
WHERE pending > 0 AND next_event_time IS NOT NULL;

ALTER TABLE request_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Practitioners can view their own sessions" ON request_sessions;
CREATE POLICY "Practitioners can view their own sessions"
ON request_sessions FOR SELECT
USING (auth.uid() = practitioner_id);

DROP POLICY IF EXISTS "Practitioners can insert their own sessions" ON request_sessions;
CREATE POLICY "Practitioners can insert their own sessions"
ON request_sessions FOR INSERT
WITH CHECK (auth.uid() = practitioner_id);

DROP POLICY IF EXISTS "Practitioners can update their own sessions" ON request_sessions;
CREATE POLICY "Practitioners can update their own sessions"
ON request_sessions FOR UPDATE
USING (auth.uid() = practitioner_id);

DROP POLICY IF EXISTS "Public can view session by token" ON request_sessions;
CREATE POLICY "Public can view session by token"
ON request_sessions FOR SELECT
USING (token = get_request_session_token());

DROP POLICY IF EXISTS "Practitioners can update their own request sessions" ON request_sessions;
CREATE POLICY "Practitioners can update their own request sessions"
ON public.request_sessions
FOR UPDATE
TO authenticated
USING (practitioner_id = auth.uid())
WITH CHECK (practitioner_id = auth.uid());

-- ============================================================================
-- 4. REQUESTED ITEMS
-- ============================================================================

CREATE TABLE IF NOT EXISTS requested_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID REFERENCES request_sessions(id) ON DELETE CASCADE,
  document_title TEXT NOT NULL,
  is_uploaded BOOLEAN DEFAULT FALSE,
  uploaded_at TIMESTAMP WITH TIME ZONE,
  file_path TEXT,
  file_name TEXT
);

ALTER TABLE requested_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Practitioners can view items for their sessions" ON requested_items;
CREATE POLICY "Practitioners can view items for their sessions"
ON requested_items FOR SELECT
USING (EXISTS (
  SELECT 1 FROM request_sessions
  WHERE request_sessions.id = requested_items.session_id
  AND request_sessions.practitioner_id = auth.uid()
));

DROP POLICY IF EXISTS "Practitioners can insert items for their sessions" ON requested_items;
CREATE POLICY "Practitioners can insert items for their sessions"
ON requested_items FOR INSERT
WITH CHECK (EXISTS (
  SELECT 1 FROM request_sessions
  WHERE request_sessions.id = requested_items.session_id
  AND request_sessions.practitioner_id = auth.uid()
));

DROP POLICY IF EXISTS "Practitioners can update items for their sessions" ON requested_items;
CREATE POLICY "Practitioners can update items for their sessions"
ON requested_items FOR UPDATE
USING (EXISTS (
  SELECT 1 FROM request_sessions
  WHERE request_sessions.id = requested_items.session_id
  AND request_sessions.practitioner_id = auth.uid()
));

DROP POLICY IF EXISTS "Practitioners can delete items for their sessions" ON requested_items;
CREATE POLICY "Practitioners can delete items for their sessions"
ON requested_items FOR DELETE
USING (EXISTS (
  SELECT 1 FROM request_sessions
  WHERE request_sessions.id = requested_items.session_id
  AND request_sessions.practitioner_id = auth.uid()
));

DROP POLICY IF EXISTS "Public can view and update items by session" ON requested_items;
DROP POLICY IF EXISTS "Public can view items by session token" ON requested_items;
CREATE POLICY "Public can view items by session token"
ON requested_items FOR SELECT
USING (EXISTS (
  SELECT 1 FROM request_sessions rs
  WHERE rs.id = requested_items.session_id
  AND rs.token = get_request_session_token()
));

DROP POLICY IF EXISTS "Public can update items to mark uploaded" ON requested_items;
CREATE POLICY "Public can update items to mark uploaded"
ON requested_items FOR UPDATE
USING (EXISTS (
  SELECT 1 FROM request_sessions rs
  WHERE rs.id = requested_items.session_id
  AND rs.token = get_request_session_token()
))
WITH CHECK (EXISTS (
  SELECT 1 FROM request_sessions rs
  WHERE rs.id = requested_items.session_id
  AND rs.token = get_request_session_token()
));

-- Column-Guard Trigger: Block anonymous clients from altering session_id or document_title
CREATE OR REPLACE FUNCTION guard_client_item_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF auth.role() = 'anon' THEN
    IF NEW.session_id IS DISTINCT FROM OLD.session_id
       OR NEW.document_title IS DISTINCT FROM OLD.document_title THEN
      RAISE EXCEPTION 'Unauthorized modification of protected columns';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_client_item_update ON requested_items;
CREATE TRIGGER trg_guard_client_item_update
BEFORE UPDATE ON requested_items
FOR EACH ROW
EXECUTE FUNCTION guard_client_item_update();


-- ============================================================================
-- 5. STORAGE BUCKET & POLICIES
-- ============================================================================

INSERT INTO storage.buckets (id, name, public)
VALUES ('client-documents', 'client-documents', false)
ON CONFLICT (id) DO NOTHING;

-- Clients can only upload into the folder matching their session_id (<session_id>/<filename>)
DROP POLICY IF EXISTS "Allow anonymous upload via valid token" ON storage.objects;
CREATE POLICY "Allow anonymous upload via valid token"
ON storage.objects FOR INSERT
WITH CHECK (
  bucket_id = 'client-documents'
  AND EXISTS (
    SELECT 1 FROM request_sessions rs
    WHERE rs.id::text = (storage.foldername(name))[1]
    AND rs.token = get_request_session_token()
  )
);

-- Practitioners can view files uploaded to their own sessions
DROP POLICY IF EXISTS "Practitioners can view their session documents" ON storage.objects;
CREATE POLICY "Practitioners can view their session documents"
ON storage.objects FOR SELECT
USING (
  bucket_id = 'client-documents'
  AND EXISTS (
    SELECT 1 FROM request_sessions rs
    WHERE rs.id::text = (storage.foldername(name))[1]
    AND rs.practitioner_id = auth.uid()
  )
);


-- ============================================================================
-- 6. DETERMINISTIC TRIGGERS & QUEUE BUILDER
-- ============================================================================

-- 6A. Helper Function: Build TIMESTAMPTZ[] queue with NOW() first,
--     client_timezone + defaults after, weekend skipping, and deduplication
CREATE OR REPLACE FUNCTION build_session_events_queue(
  p_practitioner_id UUID,
  p_client_timezone TEXT
)
RETURNS TIMESTAMPTZ[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total_days INT;
  v_time_of_day TIME;
  v_fractions NUMERIC[];
  v_tz TEXT;
  v_local_today DATE;
  v_accumulated_days INT := 0;
  v_span INT;
  v_frac NUMERIC;
  v_target_date DATE;
  v_dow INT;
  v_seen_dates DATE[];
  v_queue TIMESTAMPTZ[];
  v_event_ts TIMESTAMPTZ;
BEGIN
  -- 1. Resolve Practitioner Overrides -> System Config -> Hardcoded Fallbacks
  SELECT
    COALESCE(p.default_total_days, sc.default_total_days, 7),
    COALESCE(p.default_time_of_day, sc.default_time_of_day, '09:00:00'::time),
    COALESCE(p.default_fractions, sc.default_fractions, ARRAY[0.5, 0.3, 0.2]::numeric[])
  INTO v_total_days, v_time_of_day, v_fractions
  FROM system_config sc
  LEFT JOIN practitioners p ON p.id = p_practitioner_id
  WHERE sc.id = 1;

  -- Fallback if system_config row 1 is missing
  v_total_days := COALESCE(v_total_days, 7);
  v_time_of_day := COALESCE(v_time_of_day, '09:00:00'::time);
  v_fractions := COALESCE(v_fractions, ARRAY[0.5, 0.3, 0.2]::numeric[]);
  v_tz := COALESCE(NULLIF(p_client_timezone, ''), 'America/New_York');

  -- 2. First event is always NOW(); track today's local date in client_timezone
  v_local_today := (NOW() AT TIME ZONE v_tz)::date;
  v_queue := ARRAY[NOW()];
  v_seen_dates := ARRAY[v_local_today];

  -- 3. Build subsequent events from fractions, skipping weekends & duplicate dates
  FOREACH v_frac IN ARRAY v_fractions LOOP
    v_span := ROUND(v_total_days * v_frac)::int;
    IF v_span <= 0 AND v_frac > 0 THEN
      v_span := 1;
    END IF;

    v_accumulated_days := v_accumulated_days + v_span;
    v_target_date := v_local_today + v_accumulated_days;

    -- Skip weekends (ISO Day of Week: 6 = Saturday, 7 = Sunday)
    v_dow := EXTRACT(ISODOW FROM v_target_date)::int;
    IF v_dow = 6 THEN
      v_target_date := v_target_date + 2; -- Push Saturday -> Monday
    ELSIF v_dow = 7 THEN
      v_target_date := v_target_date + 1; -- Push Sunday -> Monday
    END IF;

    -- Keep only the first event if two events land on the same calendar date
    IF NOT (v_target_date = ANY(v_seen_dates)) THEN
      v_seen_dates := array_append(v_seen_dates, v_target_date);
      -- Anchor target_date + default_time_of_day in client_timezone -> UTC TIMESTAMPTZ
      v_event_ts := (v_target_date::timestamp + v_time_of_day) AT TIME ZONE v_tz;
      v_queue := array_append(v_queue, v_event_ts);
    END IF;
  END LOOP;

  RETURN v_queue;
END;
$$;

-- 6B. Trigger Function: Always copy events_queue[1] as-is into next_event_time
CREATE OR REPLACE FUNCTION fn_sync_next_event_time()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF array_length(NEW.events_queue, 1) IS NULL OR array_length(NEW.events_queue, 1) = 0 THEN
    NEW.next_event_time := NULL;
  ELSE
    NEW.next_event_time := NEW.events_queue[1]; -- Direct 1:1 copy as-is
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_next_event_time ON request_sessions;
CREATE TRIGGER trg_sync_next_event_time
BEFORE INSERT OR UPDATE OF events_queue ON request_sessions
FOR EACH ROW
EXECUTE FUNCTION fn_sync_next_event_time();

-- 6C. Increment Function (Doc Added or Rejected -> Rebuild Queue & Reset Stage)
CREATE OR REPLACE FUNCTION inc_session_pending_fun()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_practitioner_id UUID;
  v_client_timezone TEXT;
  v_new_queue TIMESTAMPTZ[];
BEGIN
  SELECT practitioner_id, client_timezone
  INTO v_practitioner_id, v_client_timezone
  FROM request_sessions
  WHERE id = NEW.session_id;

  v_new_queue := build_session_events_queue(v_practitioner_id, v_client_timezone);

  UPDATE request_sessions
  SET
    pending = pending + 1,
    reminder_stage = 0,
    events_queue = v_new_queue,
    events_total_count = COALESCE(array_length(v_new_queue, 1), 0),
    events_sent_count = 0
  WHERE id = NEW.session_id;

  RETURN NEW;
END;
$$;

-- 6D. Decrement Function (Doc Uploaded or Deleted -> Clear Queue at 0)
--     Resolves terminal stage from practitioner custom_stage_rules or system_config
CREATE OR REPLACE FUNCTION dec_session_pending_fun()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  target_session_id UUID;
  new_count INT;
  v_completion_stage INT;
BEGIN
  target_session_id := COALESCE(NEW.session_id, OLD.session_id);

  UPDATE request_sessions
  SET pending = GREATEST(pending - 1, 0)
  WHERE id = target_session_id
  RETURNING pending INTO new_count;

  IF new_count = 0 THEN
    SELECT COALESCE(
      (SELECT MAX(stage_key::int)
       FROM request_sessions rs
       JOIN system_config sc ON sc.id = 1
       LEFT JOIN practitioners p ON p.id = rs.practitioner_id
       CROSS JOIN LATERAL jsonb_object_keys(
         COALESCE(p.custom_stage_rules, sc.default_stage_rules)
       ) AS stage_key
       WHERE rs.id = target_session_id AND stage_key ~ '^\d+$'),
      4
    )
    INTO v_completion_stage;

    UPDATE request_sessions
    SET
      reminder_stage = v_completion_stage,
      events_queue = '{}'::timestamptz[]
    WHERE id = target_session_id;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

-- 6E. Attach the 4 conditional triggers on requested_items
DROP TRIGGER IF EXISTS trg_inc_session_pending_insert ON requested_items;
DROP TRIGGER IF EXISTS trg_inc_session_pending_update ON requested_items;
DROP TRIGGER IF EXISTS trg_dec_session_pending_update ON requested_items;
DROP TRIGGER IF EXISTS trg_dec_session_pending_delete ON requested_items;

-- Trigger A: New item inserted (defaults to unuploaded)
CREATE TRIGGER trg_inc_session_pending_insert
AFTER INSERT ON requested_items
FOR EACH ROW
WHEN (COALESCE(NEW.is_uploaded, FALSE) = FALSE)
EXECUTE FUNCTION inc_session_pending_fun();

-- Trigger B: Item rejected / invalidated (TRUE -> FALSE)
CREATE TRIGGER trg_inc_session_pending_update
AFTER UPDATE OF is_uploaded ON requested_items
FOR EACH ROW
WHEN (COALESCE(OLD.is_uploaded, FALSE) = TRUE AND COALESCE(NEW.is_uploaded, FALSE) = FALSE)
EXECUTE FUNCTION inc_session_pending_fun();

-- Trigger C: Item uploaded / completed (FALSE -> TRUE)
CREATE TRIGGER trg_dec_session_pending_update
AFTER UPDATE OF is_uploaded ON requested_items
FOR EACH ROW
WHEN (COALESCE(OLD.is_uploaded, FALSE) = FALSE AND COALESCE(NEW.is_uploaded, FALSE) = TRUE)
EXECUTE FUNCTION dec_session_pending_fun();

-- Trigger D: Unuploaded item deleted
CREATE TRIGGER trg_dec_session_pending_delete
AFTER DELETE ON requested_items
FOR EACH ROW
WHEN (COALESCE(OLD.is_uploaded, FALSE) = FALSE)
EXECUTE FUNCTION dec_session_pending_fun();


-- 6. Atomic RPC for Edge Function: Pop events_queue[1] and compute next reminder_stage
CREATE OR REPLACE FUNCTION advance_session_event(p_session_id UUID)
RETURNS TABLE (
  id UUID,
  reminder_stage INT,
  events_queue TIMESTAMPTZ[],
  next_event_time TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row request_sessions%ROWTYPE;
  v_remaining TIMESTAMPTZ[];
  v_next_sent_count INT;
  v_next_stage INT;
  v_max_stage INT;
BEGIN
  SELECT * INTO v_row
  FROM request_sessions
  WHERE request_sessions.id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(
    (SELECT MAX(stage_key::int)
     FROM system_config sc,
          LATERAL jsonb_object_keys(sc.default_stage_rules) AS stage_key
     WHERE sc.id = 1 AND stage_key ~ '^\d+$'),
    4
  ) INTO v_max_stage;

  v_next_sent_count := v_row.events_sent_count + 1;

  IF array_length(v_row.events_queue, 1) IS NULL OR array_length(v_row.events_queue, 1) <= 1 THEN
    v_remaining := '{}'::timestamptz[];
    v_next_stage := v_max_stage;
  ELSE
    v_remaining := v_row.events_queue[2:array_length(v_row.events_queue, 1)];
    IF v_next_sent_count = 0 THEN
      v_next_stage := 0;
    ELSIF v_next_sent_count = v_row.events_total_count - 1 THEN
      v_next_stage := v_max_stage;
    ELSIF v_next_sent_count = v_row.events_total_count - 2 AND v_row.events_total_count > 2 THEN
      v_next_stage := GREATEST(2, v_max_stage - 1);
    ELSIF v_next_sent_count = 1 THEN
      v_next_stage := 1;
    ELSE
      v_next_stage := 2;
    END IF;
  END IF;

  RETURN QUERY
  UPDATE request_sessions
  SET
    events_queue = v_remaining,
    events_sent_count = v_next_sent_count,
    last_event_time = NOW(),
    reminder_stage = v_next_stage
  WHERE request_sessions.id = p_session_id
  RETURNING
    request_sessions.id,
    request_sessions.reminder_stage,
    request_sessions.events_queue,
    request_sessions.next_event_time;
END;
$$;


-- Enable pg_cron + pg_net & Schedule Worker
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

SELECT cron.schedule(
  'process-client-document-reminders',
  '*/30 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/process-reminders',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer <YOUR_SERVICE_ROLE_KEY>'
    ),
    body := '{}'::jsonb
  );
  $$
);
