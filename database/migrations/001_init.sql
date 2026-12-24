-- Lua Hoa lean database: exactly nine public tables, approved 2026-10-04.
-- The dedicated runner supplies BEGIN/COMMIT, target checks and migration receipt.

CREATE TABLE public.customers (
  customer_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_code text NOT NULL UNIQUE CHECK (customer_code <> '' AND customer_code = upper(btrim(customer_code))),
  full_name text,
  phone_raw text,
  email text,
  zalo_ref_raw text,
  account_ref_raw text,
  acquisition_source_raw text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.employees (
  employee_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name text NOT NULL CHECK (btrim(full_name) <> ''),
  contact_raw text,
  specialty text,
  role_label text
);

CREATE TABLE public.programs (
  program_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (code <> '' AND code = upper(btrim(code))),
  name text NOT NULL CHECK (btrim(name) <> '')
);

CREATE TABLE public.customer_stages (
  customer_stage_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (code <> '' AND code = btrim(code)),
  label text NOT NULL CHECK (btrim(label) <> ''),
  program_id integer NOT NULL REFERENCES public.programs(program_id),
  week_number integer CHECK (week_number > 0),
  CONSTRAINT customer_stages_program_stage_key UNIQUE (program_id, customer_stage_id)
);
CREATE UNIQUE INDEX customer_stages_program_week_key ON public.customer_stages(program_id, week_number) WHERE week_number IS NOT NULL;
CREATE UNIQUE INDEX customer_stages_program_unknown_key ON public.customer_stages(program_id) WHERE week_number IS NULL;

CREATE TABLE public.enrollments (
  enrollment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(customer_id),
  program_id integer NOT NULL REFERENCES public.programs(program_id),
  current_stage_id integer NOT NULL,
  cohort_code text,
  owner_employee_id uuid REFERENCES public.employees(employee_id),
  zone_code text CHECK (zone_code IN ('PK1','PK2','PK3','PK4','PK5','PK6','PK7','PK8')),
  graduation_result text CHECK (graduation_result IN ('passed','not_passed')),
  investment_style text CHECK (investment_style IN ('Cổ tức Phòng thủ','Tăng trưởng & Giá trị','Lướt sóng Kỷ luật','ETF VN30')),
  notes text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT enrollments_customer_program_key UNIQUE (customer_id, program_id),
  CONSTRAINT enrollments_stage_same_program_fk FOREIGN KEY (program_id, current_stage_id) REFERENCES public.customer_stages(program_id, customer_stage_id)
);
CREATE INDEX enrollments_program_stage_idx ON public.enrollments(program_id, current_stage_id);
CREATE INDEX enrollments_owner_idx ON public.enrollments(owner_employee_id) WHERE owner_employee_id IS NOT NULL;

CREATE TABLE public.vh1_weekly_progress (
  weekly_progress_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES public.enrollments(enrollment_id),
  week_number integer NOT NULL CHECK (week_number BETWEEN 1 AND 8),
  result_code text CHECK (result_code IN ('passed','not_passed','needs_support')),
  mentor_employee_id uuid REFERENCES public.employees(employee_id),
  trade_note_raw text,
  care_note_raw text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT vh1_weekly_progress_enrollment_week_key UNIQUE (enrollment_id, week_number)
);
CREATE INDEX vh1_weekly_progress_mentor_idx ON public.vh1_weekly_progress(mentor_employee_id) WHERE mentor_employee_id IS NOT NULL;

CREATE TABLE public.vh1_stage_assessments (
  stage_assessment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES public.enrollments(enrollment_id),
  stage_number integer NOT NULL CHECK (stage_number BETWEEN 1 AND 3),
  result_code text CHECK (result_code IN ('passed','not_passed')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT vh1_stage_assessments_enrollment_stage_key UNIQUE (enrollment_id, stage_number)
);

CREATE TABLE public.sync_sources (
  source_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  spreadsheet_id text NOT NULL UNIQUE CHECK (spreadsheet_id <> '' AND spreadsheet_id = btrim(spreadsheet_id)),
  program_id integer NOT NULL REFERENCES public.programs(program_id),
  layout_version text NOT NULL CHECK (btrim(layout_version) <> '')
);
CREATE INDEX sync_sources_program_idx ON public.sync_sources(program_id);

CREATE TABLE public.sync_runs (
  sync_run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES public.sync_sources(source_id),
  request_key text NOT NULL CHECK (btrim(request_key) <> ''),
  mapping_version text NOT NULL CHECK (btrim(mapping_version) <> ''),
  snapshot_hash text CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  raw_snapshot jsonb,
  coverage jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(coverage) = 'object'),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','no_change','failed')),
  counts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object'),
  issues jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(issues) = 'array'),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CONSTRAINT sync_runs_source_request_key UNIQUE (source_id, request_key),
  CONSTRAINT sync_runs_capture_pair CHECK ((raw_snapshot IS NULL) = (snapshot_hash IS NULL)),
  CONSTRAINT sync_runs_completion CHECK ((status = 'running' AND finished_at IS NULL) OR (status <> 'running' AND finished_at IS NOT NULL)),
  CONSTRAINT sync_runs_time_order CHECK (finished_at IS NULL OR finished_at >= started_at),
  CONSTRAINT sync_runs_success_captured CHECK (status NOT IN ('succeeded','no_change') OR raw_snapshot IS NOT NULL)
);
CREATE INDEX sync_runs_source_started_idx ON public.sync_runs(source_id, started_at DESC);

CREATE FUNCTION public.lean_normalize_customer_code() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.customer_code := upper(btrim(NEW.customer_code));
  RETURN NEW;
END;
$$;
CREATE TRIGGER a00_normalize_customer_code BEFORE INSERT OR UPDATE ON public.customers
FOR EACH ROW EXECUTE FUNCTION public.lean_normalize_customer_code();

-- Protect row identity even for direct SQL writes; changing a name is allowed.
CREATE FUNCTION public.lean_guard_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE field text;
BEGIN
  FOREACH field IN ARRAY TG_ARGV LOOP
    IF (to_jsonb(NEW)->field) IS DISTINCT FROM (to_jsonb(OLD)->field) THEN
      RAISE EXCEPTION 'Identity field %.% cannot be changed', TG_TABLE_NAME, field USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('customer_id','customer_code');
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.employees FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('employee_id');
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.programs FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('program_id','code');
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.customer_stages FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('customer_stage_id','code','program_id','week_number');
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.enrollments FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('enrollment_id','customer_id','program_id');
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.vh1_weekly_progress FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('weekly_progress_id','enrollment_id','week_number');
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.vh1_stage_assessments FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('stage_assessment_id','enrollment_id','stage_number');
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.sync_sources FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('source_id');
CREATE TRIGGER a10_identity BEFORE UPDATE ON public.sync_runs FOR EACH ROW EXECUTE FUNCTION public.lean_guard_identity('sync_run_id','source_id','request_key','mapping_version','started_at');

CREATE FUNCTION public.lean_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF (to_jsonb(NEW) - 'updated_at' - 'created_at') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'created_at') THEN
    NEW.updated_at := clock_timestamp();
  ELSE
    NEW.updated_at := OLD.updated_at;
  END IF;
  IF to_jsonb(OLD) ? 'created_at' THEN NEW.created_at := OLD.created_at; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER z90_updated_at BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.lean_touch_updated_at();
CREATE TRIGGER z90_updated_at BEFORE UPDATE ON public.enrollments FOR EACH ROW EXECUTE FUNCTION public.lean_touch_updated_at();
CREATE TRIGGER z90_updated_at BEFORE UPDATE ON public.vh1_weekly_progress FOR EACH ROW EXECUTE FUNCTION public.lean_touch_updated_at();
CREATE TRIGGER z90_updated_at BEFORE UPDATE ON public.vh1_stage_assessments FOR EACH ROW EXECUTE FUNCTION public.lean_touch_updated_at();

CREATE FUNCTION public.lean_guard_stage_week() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE program_code text;
BEGIN
  SELECT code INTO program_code FROM public.programs WHERE program_id = NEW.program_id FOR KEY SHARE;
  IF program_code = 'VH1' AND NEW.week_number IS NOT NULL AND NEW.week_number NOT BETWEEN 1 AND 8 THEN
    RAISE EXCEPTION 'VH1 stage week must be 1..8' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER b20_stage_week BEFORE INSERT OR UPDATE ON public.customer_stages FOR EACH ROW EXECUTE FUNCTION public.lean_guard_stage_week();

CREATE FUNCTION public.lean_guard_enrollment_fields() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE program_code text;
BEGIN
  SELECT code INTO program_code FROM public.programs WHERE program_id = NEW.program_id FOR KEY SHARE;
  IF program_code IS NOT NULL AND program_code <> 'VH1' AND
    (NEW.zone_code IS NOT NULL OR NEW.graduation_result IS NOT NULL OR NEW.investment_style IS NOT NULL) THEN
    RAISE EXCEPTION 'VH1-only enrollment fields require program VH1' USING ERRCODE = '23514';
  END IF;
  IF program_code = 'VH1' AND NEW.cohort_code IS NOT NULL THEN
    RAISE EXCEPTION 'VH1 cohort_code must be NULL' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER b20_enrollment_fields BEFORE INSERT OR UPDATE ON public.enrollments FOR EACH ROW EXECUTE FUNCTION public.lean_guard_enrollment_fields();

CREATE FUNCTION public.lean_guard_vh1_result() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE program_code text;
BEGIN
  SELECT p.code INTO program_code FROM public.enrollments e
    JOIN public.programs p ON p.program_id = e.program_id
    WHERE e.enrollment_id = NEW.enrollment_id FOR KEY SHARE OF e, p;
  IF program_code IS NOT NULL AND program_code <> 'VH1' THEN
    RAISE EXCEPTION 'VH1 result requires a VH1 enrollment' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER b20_vh1_result BEFORE INSERT OR UPDATE ON public.vh1_weekly_progress FOR EACH ROW EXECUTE FUNCTION public.lean_guard_vh1_result();
CREATE TRIGGER b20_vh1_result BEFORE INSERT OR UPDATE ON public.vh1_stage_assessments FOR EACH ROW EXECUTE FUNCTION public.lean_guard_vh1_result();

CREATE FUNCTION public.lean_initialize_vh1_results() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.programs WHERE program_id = NEW.program_id AND code = 'VH1') THEN
    INSERT INTO public.vh1_weekly_progress(enrollment_id, week_number)
      SELECT NEW.enrollment_id, generate_series(1,8);
    INSERT INTO public.vh1_stage_assessments(enrollment_id, stage_number)
      SELECT NEW.enrollment_id, generate_series(1,3);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER c30_initialize_vh1 AFTER INSERT ON public.enrollments FOR EACH ROW EXECUTE FUNCTION public.lean_initialize_vh1_results();

CREATE FUNCTION public.lean_guard_captured_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.raw_snapshot IS NOT NULL AND
    (NEW.raw_snapshot IS DISTINCT FROM OLD.raw_snapshot OR NEW.snapshot_hash IS DISTINCT FROM OLD.snapshot_hash OR NEW.coverage IS DISTINCT FROM OLD.coverage) THEN
    RAISE EXCEPTION 'Captured snapshot/hash/coverage is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER b20_captured_snapshot BEFORE UPDATE ON public.sync_runs FOR EACH ROW EXECUTE FUNCTION public.lean_guard_captured_snapshot();

-- Seed only approved catalogs. Their IDs are deliberately generated, not assumed.
INSERT INTO public.programs(code,name) VALUES ('PHO_CAP','Phổ cập'),('VH1','Vận hành 1'),('VH2','Vận hành 2');
INSERT INTO public.customer_stages(code,label,program_id,week_number)
  SELECT '010','Phổ cập',program_id,NULL FROM public.programs WHERE code = 'PHO_CAP';
INSERT INTO public.customer_stages(code,label,program_id,week_number)
  SELECT '020','VH1 — chưa xác định tuần',program_id,NULL FROM public.programs WHERE code = 'VH1';
INSERT INTO public.customer_stages(code,label,program_id,week_number)
  SELECT '02' || w::text, 'VH1 — tuần ' || w::text, program_id, w
    FROM public.programs CROSS JOIN generate_series(1,8) AS w WHERE code = 'VH1';
INSERT INTO public.customer_stages(code,label,program_id,week_number)
  SELECT '030','VH2 — chưa xác định tiến độ',program_id,NULL FROM public.programs WHERE code = 'VH2';

COMMENT ON TABLE public.customers IS 'Approved customer profile; codes stable, contacts raw, no matching by name/phone.';
COMMENT ON TABLE public.programs IS 'Approved program catalog. Dedicated runner adds migration checksum/fingerprint here.';
COMMENT ON TABLE public.enrollments IS 'One customer per program; PC participation may be assumed for VH1 by future ingest. No real source provenance implied.';
COMMENT ON TABLE public.vh1_weekly_progress IS 'Current weekly values; mentor is displayed assignment, not grader/history. Stage recomputation belongs to future transactional ingest.';
COMMENT ON TABLE public.sync_runs IS 'Run receipt/raw capture; not analytics events. Live concurrency/recovery/retention not implemented by this schema.';

-- No new PUBLIC access; n8n credentials/privileges are a separate integration step.
REVOKE ALL ON TABLE public.customers, public.employees, public.programs, public.customer_stages, public.enrollments,
  public.vh1_weekly_progress, public.vh1_stage_assessments, public.sync_sources, public.sync_runs FROM PUBLIC;
REVOKE ALL ON SEQUENCE public.programs_program_id_seq, public.customer_stages_customer_stage_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lean_normalize_customer_code(), public.lean_guard_identity(), public.lean_touch_updated_at(),
  public.lean_guard_stage_week(), public.lean_guard_enrollment_fields(), public.lean_guard_vh1_result(),
  public.lean_initialize_vh1_results(), public.lean_guard_captured_snapshot() FROM PUBLIC;
