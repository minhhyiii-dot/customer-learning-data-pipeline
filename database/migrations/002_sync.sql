-- Phổ cập + VH1 synchronization. The lean runner owns the transaction and receipt.
-- Exactly nine business/receipt tables remain; historical bindings live in snapshots.
-- All exports take parameters. Helpers are owner-only, with a fixed safe search_path.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'luahoa_n8n_sync') THEN
    CREATE ROLE luahoa_n8n_sync NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO luahoa_n8n_sync;
REVOKE ALL ON TABLE public.customers, public.employees, public.programs,
  public.customer_stages, public.enrollments, public.vh1_weekly_progress,
  public.vh1_stage_assessments, public.sync_sources, public.sync_runs FROM luahoa_n8n_sync;
REVOKE ALL ON SEQUENCE public.programs_program_id_seq,
  public.customer_stages_customer_stage_id_seq FROM luahoa_n8n_sync;

CREATE FUNCTION public.lean_sync_name_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT nullif(regexp_replace(lower(btrim(value)), '[[:space:]]+', ' ', 'g'), '');
$$;

CREATE FUNCTION public.lean_sync_notes(existing text, label text, incoming text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE block text;
BEGIN
  IF nullif(btrim(incoming), '') IS NULL THEN RETURN existing; END IF;
  block := '[' || label || ']' || E'\n' || incoming;
  -- Keep prior/manual text. An identical labelled paragraph is never appended twice.
  IF position(block || E'\n\n' IN E'\n\n' || coalesce(existing, '') || E'\n\n') > 0 THEN
    RETURN existing;
  END IF;
  RETURN CASE WHEN nullif(existing, '') IS NULL THEN block ELSE existing || E'\n\n' || block END;
END;
$$;

CREATE FUNCTION public.lean_sync_check_mapping(mapping jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE item jsonb; registered record; seen text[] := '{}'; alias record;
BEGIN
  IF jsonb_typeof(mapping) IS DISTINCT FROM 'object'
     OR nullif(btrim(mapping->>'version'), '') IS NULL
     OR jsonb_typeof(mapping->'sources') IS DISTINCT FROM 'array'
     OR jsonb_array_length(mapping->'sources') <> 2
     OR jsonb_typeof(mapping->'employee_aliases') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid mapping: version, exactly two sources, and employee_aliases required' USING ERRCODE = '22023';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(mapping->'sources') LOOP
    IF jsonb_typeof(item) IS DISTINCT FROM 'object'
       OR item->>'program_code' NOT IN ('PHO_CAP','VH1')
       OR item->>'program_code' IS NULL
       OR item->>'program_code' = ANY(seen) THEN
      RAISE EXCEPTION 'Mapping must contain PHO_CAP and VH1 once each' USING ERRCODE = '22023';
    END IF;
    seen := array_append(seen, item->>'program_code');
    SELECT s.source_id, s.spreadsheet_id, s.layout_version, p.code INTO registered
      FROM public.sync_sources s JOIN public.programs p USING(program_id)
      WHERE s.source_id = (item->>'source_id')::uuid FOR KEY SHARE OF s, p;
    IF NOT FOUND OR registered.spreadsheet_id IS DISTINCT FROM item->>'spreadsheet_id'
      OR registered.layout_version IS DISTINCT FROM item->>'layout_version'
      OR registered.code IS DISTINCT FROM item->>'program_code' THEN
      RAISE EXCEPTION 'Source registry/configuration mismatch' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  FOR alias IN SELECT key, value FROM jsonb_each_text(mapping->'employee_aliases') LOOP
    IF nullif(btrim(alias.key),'') IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.employees WHERE employee_id = alias.value::uuid
    ) THEN
      RAISE EXCEPTION 'Unknown employee in mapping' USING ERRCODE = '23503';
    END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION public.lean_sync_receipt(batch_key uuid) RETURNS jsonb
LANGUAGE sql SET search_path = pg_catalog, public AS $$
  WITH runs AS (
    SELECT r.*, p.code AS program_code FROM public.sync_runs r
      JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id)
      WHERE r.request_key = batch_key::text
  )
  SELECT jsonb_build_object(
    'batch_key', batch_key,
    'status', CASE WHEN count(*) = 0 THEN 'not_found'
      WHEN bool_or(status = 'running') THEN 'running'
      WHEN bool_or(status = 'failed') THEN 'failed'
      WHEN bool_or(status = 'succeeded') THEN 'succeeded' ELSE 'no_change' END,
    'runs', coalesce(jsonb_agg(jsonb_build_object('sync_run_id',sync_run_id,
      'source_id',source_id,'program_code',program_code,'status',status,
      'snapshot_hash',snapshot_hash,'mapping_version',mapping_version,'coverage',coverage,
      'counts',counts - 'registered_mapping','issues',issues,
      'started_at',started_at,'finished_at',finished_at) ORDER BY program_code), '[]'::jsonb),
    'counts', coalesce((SELECT counts - 'registered_mapping' - 'name_candidates'
      FROM runs WHERE program_code = 'VH1'), '{}'::jsonb),
    'issues', coalesce((SELECT jsonb_agg(DISTINCT i.value) FROM runs,
      LATERAL jsonb_array_elements(issues) i), '[]'::jsonb),
    'name_candidates', coalesce((SELECT counts->'name_candidates'
      FROM runs WHERE program_code = 'VH1'), '[]'::jsonb)) FROM runs;
$$;

CREATE FUNCTION public.lean_sync_assert_active(batch_key uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE mapping jsonb; n integer; oldest timestamptz;
BEGIN
  SELECT count(*), min(started_at) INTO n, oldest FROM public.sync_runs
    WHERE request_key = batch_key::text AND status = 'running';
  IF n <> 2 THEN RAISE EXCEPTION 'Batch is absent or terminal; stale worker rejected' USING ERRCODE = '55000'; END IF;
  IF oldest + interval '10 minutes' <= clock_timestamp() THEN
    RAISE EXCEPTION 'Batch lease expired; stale worker rejected' USING ERRCODE = '55000';
  END IF;
  SELECT coalesce(raw_snapshot->'mapping', counts->'registered_mapping') INTO mapping
    FROM public.sync_runs WHERE request_key = batch_key::text ORDER BY source_id LIMIT 1;
  PERFORM public.lean_sync_check_mapping(mapping);
  IF EXISTS (SELECT 1 FROM public.sync_runs WHERE request_key = batch_key::text
    AND coalesce(raw_snapshot->'mapping', counts->'registered_mapping') IS DISTINCT FROM mapping) THEN
    RAISE EXCEPTION 'Batch mappings differ' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sync_runs old
    WHERE old.status = 'running' AND old.request_key <> batch_key::text
      AND old.source_id IN (SELECT source_id FROM public.sync_runs WHERE request_key = batch_key::text)) THEN
    RAISE EXCEPTION 'Another batch is active; stale worker rejected' USING ERRCODE = '55000';
  END IF;
  RETURN mapping;
END;
$$;

CREATE FUNCTION public.lean_sync_baselines() RETURNS jsonb
LANGUAGE sql SET search_path = pg_catalog, public AS $$
  WITH history AS (
    SELECT r.*, p.code AS program_code FROM public.sync_runs r
      JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id)
      WHERE r.status IN ('succeeded','no_change')
  ), roster AS (
    SELECT h.source_id, h.program_code, c.value AS customer
      FROM history h, LATERAL jsonb_array_elements(coalesce(h.raw_snapshot->'normalized'->'customers','[]')) c
  ), pairs AS (
    SELECT DISTINCT n.value->>'customer_code' AS code FROM history h,
      LATERAL jsonb_array_elements(coalesce(h.raw_snapshot->'normalized'->'name_pairs','[]')) n
      WHERE public.lean_sync_name_key(n.value->>'pc_name') IS NOT NULL
        AND public.lean_sync_name_key(n.value->>'vh1_name') IS NOT NULL
        AND public.lean_sync_name_key(n.value->>'pc_name') IS DISTINCT FROM public.lean_sync_name_key(n.value->>'vh1_name')
  )
  SELECT jsonb_build_object(
    'pc_customer_codes',coalesce((SELECT jsonb_agg(code ORDER BY code) FROM (
      SELECT DISTINCT customer->>'customer_code' AS code FROM roster WHERE program_code='PHO_CAP') c),'[]'),
    'slot_bindings',coalesce((SELECT jsonb_agg(jsonb_build_object('source_id',source_id,'slot',slot,'customer_code',code)
      ORDER BY source_id,slot,code) FROM (SELECT DISTINCT source_id,customer->>'slot' AS slot,
        customer->>'customer_code' AS code FROM roster WHERE program_code='VH1'
        AND nullif(customer->>'slot','') IS NOT NULL) b),'[]'),
    'reviewed_customer_codes',coalesce((SELECT jsonb_agg(code ORDER BY code) FROM pairs),'[]'));
$$;

CREATE FUNCTION public.lean_register_sync_batch(batch_key uuid, mapping jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE source jsonb; n integer; existing_mapping jsonb;
BEGIN
  IF batch_key IS NULL THEN RAISE EXCEPTION 'batch_key is required' USING ERRCODE='22023'; END IF;
  PERFORM pg_advisory_xact_lock(721003,904117);
  PERFORM public.lean_sync_check_mapping(mapping);
  SELECT count(*) INTO n FROM public.sync_runs WHERE request_key=batch_key::text;
  IF n > 0 THEN
    IF n <> 2 THEN RAISE EXCEPTION 'Incomplete batch identity' USING ERRCODE='23514'; END IF;
    FOR source IN SELECT value FROM jsonb_array_elements(mapping->'sources') LOOP
      SELECT coalesce(raw_snapshot->'mapping',counts->'registered_mapping') INTO existing_mapping
        FROM public.sync_runs WHERE request_key=batch_key::text AND source_id=(source->>'source_id')::uuid;
      IF NOT FOUND OR existing_mapping IS DISTINCT FROM mapping THEN
        RAISE EXCEPTION 'Request key cannot be reused with another mapping/source' USING ERRCODE='23514';
      END IF;
    END LOOP;
    RETURN public.lean_sync_receipt(batch_key);
  END IF;
  -- A lease expires as a whole batch, never just one source receipt.
  UPDATE public.sync_runs SET status='failed',finished_at=clock_timestamp(),
    issues=issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','lease_expired',
      'message','Expired batch superseded; captured snapshot retained'))
    WHERE status='running' AND request_key IN (
      SELECT request_key FROM public.sync_runs WHERE status='running'
        AND started_at + interval '10 minutes' <= clock_timestamp());
  IF EXISTS (SELECT 1 FROM public.sync_runs WHERE status='running') THEN
    RETURN jsonb_build_object('batch_key',batch_key,'status','busy','runs','[]'::jsonb,
      'issues',jsonb_build_array(jsonb_build_object('severity','blocking','code','batch_active',
        'message','Another synchronization batch owns the lease')));
  END IF;
  FOR source IN SELECT value FROM jsonb_array_elements(mapping->'sources') LOOP
    INSERT INTO public.sync_runs(source_id,request_key,mapping_version,counts)
      VALUES((source->>'source_id')::uuid,batch_key::text,mapping->>'version',jsonb_build_object('registered_mapping',mapping));
  END LOOP;
  RETURN public.lean_sync_receipt(batch_key);
END;
$$;

CREATE FUNCTION public.lean_capture_sync_batch(batch_key uuid, envelopes jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE mapping jsonb; envelope jsonb; source jsonb; run public.sync_runs%ROWTYPE; n integer;
BEGIN
  PERFORM pg_advisory_xact_lock(721003,904117);
  IF jsonb_typeof(envelopes) IS DISTINCT FROM 'array' OR jsonb_array_length(envelopes) <> 2 THEN
    RAISE EXCEPTION 'Capture requires exactly two envelopes' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO n FROM public.sync_runs WHERE request_key=batch_key::text;
  IF n <> 2 THEN RAISE EXCEPTION 'Unknown/incomplete batch' USING ERRCODE='55000'; END IF;
  SELECT coalesce(raw_snapshot->'mapping',counts->'registered_mapping') INTO mapping
    FROM public.sync_runs WHERE request_key=batch_key::text ORDER BY source_id LIMIT 1;
  IF EXISTS (SELECT 1 FROM public.sync_runs WHERE request_key=batch_key::text AND status='running') THEN
    mapping := public.lean_sync_assert_active(batch_key);
  END IF;
  IF (SELECT count(DISTINCT value->'source'->>'source_id') FROM jsonb_array_elements(envelopes)) <> 2 THEN
    RAISE EXCEPTION 'Duplicate envelope source' USING ERRCODE='23514';
  END IF;
  FOR envelope IN SELECT value FROM jsonb_array_elements(envelopes) LOOP
    source := envelope->'source';
    IF envelope->>'contract_version' IS DISTINCT FROM 'luahoa-sheet-sync-v1'
      OR jsonb_typeof(envelope->'normalized') IS DISTINCT FROM 'object'
      OR jsonb_typeof(envelope->'raw') IS DISTINCT FROM 'object'
      OR jsonb_typeof(envelope->'coverage') IS DISTINCT FROM 'object'
      OR jsonb_typeof(envelope->'issues') IS DISTINCT FROM 'array'
      OR envelope->'mapping' IS DISTINCT FROM mapping
      OR NOT (mapping->'sources' @> jsonb_build_array(source)) THEN
      RAISE EXCEPTION 'Envelope contract/mapping/source mismatch' USING ERRCODE='23514';
    END IF;
    SELECT * INTO run FROM public.sync_runs WHERE request_key=batch_key::text
      AND source_id=(source->>'source_id')::uuid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Envelope source not registered in batch' USING ERRCODE='23514'; END IF;
    IF run.raw_snapshot IS NOT NULL THEN
      IF run.raw_snapshot IS DISTINCT FROM envelope THEN
        RAISE EXCEPTION 'Captured snapshot cannot change under the same request key' USING ERRCODE='23514';
      END IF;
    ELSIF run.status='running' THEN
      UPDATE public.sync_runs SET raw_snapshot=envelope,
        snapshot_hash=encode(sha256(convert_to(envelope::text,'UTF8')),'hex'),
        coverage=envelope->'coverage',issues=envelope->'issues' WHERE sync_run_id=run.sync_run_id;
    ELSE
      RAISE EXCEPTION 'Terminal uncaptured batch cannot be captured' USING ERRCODE='55000';
    END IF;
  END LOOP;
  RETURN public.lean_sync_receipt(batch_key);
END;
$$;

CREATE FUNCTION public.lean_fail_sync_batch(batch_key uuid, issues jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n integer;
BEGIN
  PERFORM pg_advisory_xact_lock(721003,904117);
  IF jsonb_typeof(issues) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'issues must be an array' USING ERRCODE='22023'; END IF;
  SELECT count(*) INTO n FROM public.sync_runs WHERE request_key=batch_key::text;
  IF n <> 2 THEN RAISE EXCEPTION 'Unknown/incomplete batch' USING ERRCODE='55000'; END IF;
  -- A late reporter cannot downgrade a commit or overwrite the already recorded failure.
  IF NOT EXISTS (SELECT 1 FROM public.sync_runs WHERE request_key=batch_key::text AND status='running') THEN
    RETURN public.lean_sync_receipt(batch_key);
  END IF;
  IF EXISTS (SELECT 1 FROM public.sync_runs WHERE request_key=batch_key::text AND status<>'running') THEN
    RAISE EXCEPTION 'Partially terminal batch requires administrator reconciliation' USING ERRCODE='23514';
  END IF;
  UPDATE public.sync_runs SET status='failed',finished_at=clock_timestamp(),issues=sync_runs.issues || lean_fail_sync_batch.issues
    WHERE request_key=batch_key::text AND status='running';
  RETURN public.lean_sync_receipt(batch_key);
END;
$$;

CREATE FUNCTION public.lean_get_sync_context(batch_key uuid DEFAULT NULL, customer_codes text[] DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE receipt jsonb; baseline jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(721003,904117);
  receipt := CASE WHEN batch_key IS NULL THEN NULL ELSE public.lean_sync_receipt(batch_key) END;
  baseline := public.lean_sync_baselines();
  RETURN jsonb_build_object('receipt',receipt,'baselines',baseline,
    'catalog',jsonb_build_object(
      'programs',(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.code) FROM public.programs p),
      'customer_stages',(SELECT jsonb_agg(to_jsonb(s) ORDER BY s.code) FROM public.customer_stages s),
      'employees',coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.employee_id) FROM public.employees e),'[]'),
      'sources',coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.source_id) FROM public.sync_sources s),'[]')),
    'captured_envelopes',CASE WHEN batch_key IS NULL THEN '[]'::jsonb ELSE coalesce((SELECT jsonb_agg(r.raw_snapshot ORDER BY r.source_id)
      FROM public.sync_runs r WHERE r.request_key=batch_key::text AND r.raw_snapshot IS NOT NULL),'[]') END,
    'latest_name_pairs',coalesce((SELECT r.raw_snapshot->'normalized'->'name_pairs' FROM public.sync_runs r
      JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id)
      WHERE p.code='VH1' AND r.status IN ('succeeded','no_change') ORDER BY r.finished_at DESC,r.sync_run_id DESC LIMIT 1),'[]'),
    'customers',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.customer_code) FROM public.customers c
      WHERE customer_codes IS NULL OR c.customer_code=ANY(customer_codes)), '[]'),
    'name_candidates',coalesce((SELECT jsonb_agg(candidate ORDER BY candidate->>'customer_code') FROM (
      SELECT DISTINCT ON (candidate->>'customer_code') candidate FROM public.sync_runs r
        JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id),
        LATERAL jsonb_array_elements(coalesce(r.counts->'name_candidates','[]')) candidate
        WHERE p.code='VH1' AND r.status IN ('succeeded','no_change')
          AND (customer_codes IS NULL OR candidate->>'customer_code'=ANY(customer_codes))
        ORDER BY candidate->>'customer_code',r.started_at DESC,r.sync_run_id DESC) q),'[]'),
    'recovery',coalesce((SELECT jsonb_agg(jsonb_build_object('batch_key',r.request_key,
      'source_id',r.source_id,'status',r.status,'started_at',r.started_at,
      'lease_expires_at',r.started_at+interval '10 minutes') ORDER BY r.started_at)
      FROM public.sync_runs r WHERE r.status='running'),'[]'));
END;
$$;

CREATE FUNCTION public.lean_sync_validate(pc jsonb, vh jsonb, baseline jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE issues jsonb := '[]'; envelope jsonb; item jsonb; field text; source_id text; array_name text;
BEGIN
  FOREACH envelope IN ARRAY ARRAY[pc,vh] LOOP
    source_id := envelope->'source'->>'source_id';
    IF envelope->'coverage'->'complete' IS DISTINCT FROM 'true'::jsonb THEN
      issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','incomplete_coverage','source_id',source_id));
    END IF;
    issues := issues || (envelope->'issues');
    FOREACH array_name IN ARRAY ARRAY['customers','weekly_progress','stage_assessments','vh1_enrollments','name_pairs'] LOOP
      IF jsonb_typeof(envelope->'normalized'->array_name) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Normalized payload array % required',array_name USING ERRCODE='22023';
      END IF;
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(envelope->'normalized'->'customers') LOOP
      IF jsonb_typeof(item) IS DISTINCT FROM 'object' OR nullif(item->>'customer_code','') IS NULL
        OR item->>'customer_code' IS DISTINCT FROM upper(btrim(item->>'customer_code')) THEN
        issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','invalid_customer_code','source_id',source_id));
      END IF;
      FOREACH field IN ARRAY ARRAY['full_name','phone_raw','email','zalo_ref_raw','account_ref_raw','acquisition_source_raw','notes_raw','contact_raw','cohort_code','slot','owner_employee_id'] LOOP
        IF item ? field AND jsonb_typeof(item->field) NOT IN ('string','null') THEN
          issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','invalid_customer_value','field',field,'source_id',source_id,'customer_code',item->>'customer_code'));
        END IF;
      END LOOP;
      IF nullif(item->>'owner_employee_id','') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.employees WHERE employee_id=(item->>'owner_employee_id')::uuid) THEN
        issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','unknown_employee','source_id',source_id,'customer_code',item->>'customer_code'));
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(envelope->'normalized'->'customers') c GROUP BY c->>'customer_code' HAVING count(*)>1) THEN
      issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','duplicate_customer_code','source_id',source_id));
    END IF;
  END LOOP;
  IF pc->'normalized'->'name_pairs' IS DISTINCT FROM vh->'normalized'->'name_pairs' THEN
    issues := issues || '[{"severity":"blocking","code":"name_pairs_differ"}]'::jsonb;
  END IF;
  -- Verify each claimed name against the captured customer rows. Missing/blank names
  -- are meaningful for stale callback guards, but are not mandatory customer fields.
  FOR item IN SELECT value FROM jsonb_array_elements(vh->'normalized'->'name_pairs') LOOP
    IF item->>'pc_name' IS DISTINCT FROM (SELECT value->>'full_name' FROM jsonb_array_elements(pc->'normalized'->'customers') WHERE value->>'customer_code'=item->>'customer_code' LIMIT 1)
      OR item->>'vh1_name' IS DISTINCT FROM (SELECT value->>'full_name' FROM jsonb_array_elements(vh->'normalized'->'customers') WHERE value->>'customer_code'=item->>'customer_code' LIMIT 1) THEN
      issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','name_pair_not_source','customer_code',item->>'customer_code'));
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(vh->'normalized'->'name_pairs') n GROUP BY n->>'customer_code' HAVING count(*)>1)
    OR EXISTS (SELECT 1 FROM (
      SELECT value->>'customer_code' AS code FROM jsonb_array_elements(pc->'normalized'->'customers')
      UNION SELECT value->>'customer_code' FROM jsonb_array_elements(vh->'normalized'->'customers')) c
      WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(vh->'normalized'->'name_pairs') n WHERE n->>'customer_code'=c.code)) THEN
    issues := issues || '[{"severity":"blocking","code":"name_pairs_incomplete"}]'::jsonb;
  END IF;
  IF jsonb_array_length(vh->'normalized'->'customers')>1000 THEN
    issues := issues || '[{"severity":"blocking","code":"vh1_overflow"}]'::jsonb;
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(vh->'normalized'->'customers') LOOP
    IF nullif(item->>'slot','') IS NULL OR item->>'slot' !~ '^SL[0-9]{3,4}$' THEN
      issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','invalid_slot','customer_code',item->>'customer_code'));
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(baseline->'slot_bindings') b
      WHERE b->>'source_id'=vh->'source'->>'source_id' AND b->>'slot'=item->>'slot'
        AND b->>'customer_code' IS DISTINCT FROM item->>'customer_code') THEN
      issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','slot_reused','customer_code',item->>'customer_code','slot',item->>'slot'));
    END IF;
    -- One source code cannot be moved to a different previously bound slot either.
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(baseline->'slot_bindings') b
      WHERE b->>'source_id'=vh->'source'->>'source_id' AND b->>'customer_code'=item->>'customer_code'
        AND b->>'slot' IS DISTINCT FROM item->>'slot') THEN
      issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','slot_rebound','customer_code',item->>'customer_code','slot',item->>'slot'));
    END IF;
    IF (SELECT count(*) FROM jsonb_array_elements(vh->'normalized'->'vh1_enrollments') e WHERE e->>'customer_code'=item->>'customer_code')<>1 THEN
      issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','vh1_enrollment_missing_or_duplicate','customer_code',item->>'customer_code'));
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(vh->'normalized'->'customers') c GROUP BY c->>'slot' HAVING count(*)>1) THEN
    issues := issues || '[{"severity":"blocking","code":"duplicate_slot"}]'::jsonb;
  END IF;
  FOREACH array_name IN ARRAY ARRAY['weekly_progress','stage_assessments','vh1_enrollments'] LOOP
    FOR item IN SELECT value FROM jsonb_array_elements(vh->'normalized'->array_name) LOOP
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(vh->'normalized'->'customers') c
        WHERE c->>'customer_code'=item->>'customer_code' AND c->>'slot'=item->>'slot') THEN
        issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','learning_roster_mismatch','customer_code',item->>'customer_code','region',array_name));
      END IF;
      IF nullif(item->>'mentor_employee_id','') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.employees WHERE employee_id=(item->>'mentor_employee_id')::uuid) THEN
        issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','unknown_mentor','customer_code',item->>'customer_code'));
      END IF;
      IF nullif(item->>'owner_employee_id','') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.employees WHERE employee_id=(item->>'owner_employee_id')::uuid) THEN
        issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','unknown_owner','customer_code',item->>'customer_code'));
      END IF;
      IF array_name='weekly_progress' THEN
        IF NOT (item ? 'result_code') OR (item->>'result_code' IS NOT NULL AND item->>'result_code' NOT IN ('passed','not_passed','needs_support'))
          OR (item->>'week_number')::integer NOT BETWEEN 1 AND 8 OR item->>'week_number' IS NULL
          OR ((item->>'week_number')::integer % 2=0 AND nullif(btrim(item->>'trade_note_raw'),'') IS NOT NULL)
          OR ((item->>'week_number')::integer % 2=1 AND nullif(btrim(item->>'care_note_raw'),'') IS NOT NULL) THEN
          issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','invalid_weekly_value','customer_code',item->>'customer_code'));
        END IF;
      ELSIF array_name='stage_assessments' THEN
        IF NOT (item ? 'result_code') OR (item->>'result_code' IS NOT NULL AND item->>'result_code' NOT IN ('passed','not_passed'))
          OR (item->>'stage_number')::integer NOT BETWEEN 1 AND 3 OR item->>'stage_number' IS NULL THEN
          issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','invalid_assessment_value','customer_code',item->>'customer_code'));
        END IF;
      ELSE
        IF NOT (item ?& ARRAY['zone_code','investment_style','graduation_result'])
          OR (item->>'zone_code' IS NOT NULL AND item->>'zone_code' NOT IN ('PK1','PK2','PK3','PK4','PK5','PK6','PK7','PK8'))
          OR (item->>'investment_style' IS NOT NULL AND item->>'investment_style' NOT IN ('Cổ tức Phòng thủ','Tăng trưởng & Giá trị','Lướt sóng Kỷ luật','ETF VN30'))
          OR (item->>'graduation_result' IS NOT NULL AND item->>'graduation_result' NOT IN ('passed','not_passed')) THEN
          issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','invalid_vh1_enrollment_value','customer_code',item->>'customer_code'));
        END IF;
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(vh->'normalized'->'weekly_progress') w GROUP BY w->>'customer_code',w->>'week_number' HAVING count(*)>1)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(vh->'normalized'->'stage_assessments') a GROUP BY a->>'customer_code',a->>'stage_number' HAVING count(*)>1) THEN
    issues := issues || '[{"severity":"blocking","code":"duplicate_learning_record"}]'::jsonb;
  END IF;
  RETURN issues;
END;
$$;

CREATE FUNCTION public.lean_apply_name_decision(proposal jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE observed public.sync_runs%ROWTYPE; customer public.customers%ROWTYPE; pair jsonb;
  pc_key text; vh_key text; calculated_key text; applied_name text; later record;
BEGIN
  PERFORM pg_advisory_xact_lock(721003,904117);
  IF jsonb_typeof(proposal) IS DISTINCT FROM 'object'
    OR NOT (proposal ?& ARRAY['customer_id','customer_code','pc_name','vh1_name','candidate_name','expected_db_name','observed_run_id','proposal_key','attempt_id'])
    OR nullif(btrim(proposal->>'attempt_id'),'') IS NULL
    OR coalesce(proposal->>'decision','approve') NOT IN ('approve','reject') THEN
    RAISE EXCEPTION 'Invalid name decision contract' USING ERRCODE='22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sync_runs WHERE status='running') THEN
    RETURN jsonb_build_object('status','busy','proposal_key',proposal->>'proposal_key','attempt_id',proposal->>'attempt_id');
  END IF;
  SELECT r.* INTO observed FROM public.sync_runs r JOIN public.sync_sources s USING(source_id)
    JOIN public.programs p USING(program_id) WHERE r.sync_run_id=(proposal->>'observed_run_id')::uuid
      AND p.code='VH1' AND r.status IN ('succeeded','no_change');
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status','stale','reason','observed_run_not_committed','proposal_key',proposal->>'proposal_key');
  END IF;
  SELECT value INTO pair FROM jsonb_array_elements(observed.raw_snapshot->'normalized'->'name_pairs')
    WHERE value->>'customer_code'=proposal->>'customer_code';
  pc_key:=public.lean_sync_name_key(proposal->>'pc_name');
  vh_key:=public.lean_sync_name_key(proposal->>'vh1_name');
  calculated_key:=encode(sha256(convert_to(jsonb_build_array(proposal->>'customer_code',pc_key,vh_key)::text,'UTF8')),'hex');
  IF pair IS NULL OR pc_key IS NULL OR vh_key IS NULL OR pc_key=vh_key
    OR public.lean_sync_name_key(pair->>'pc_name') IS DISTINCT FROM pc_key
    OR public.lean_sync_name_key(pair->>'vh1_name') IS DISTINCT FROM vh_key
    OR calculated_key IS DISTINCT FROM proposal->>'proposal_key'
    OR btrim(pair->>'vh1_name') IS DISTINCT FROM proposal->>'candidate_name' THEN
    RETURN jsonb_build_object('status','stale','reason','proposal_not_observed_source_pair','proposal_key',proposal->>'proposal_key');
  END IF;
  -- Compare EVERY later committed snapshot, not just the latest pair: A -> B -> A,
  -- missing rows, and cleared names all invalidate an outstanding approval.
  FOR later IN SELECT r.raw_snapshot FROM public.sync_runs r
    WHERE r.source_id=observed.source_id AND r.status IN ('succeeded','no_change')
      AND r.finished_at>observed.finished_at ORDER BY r.finished_at,r.sync_run_id LOOP
    SELECT value INTO pair FROM jsonb_array_elements(later.raw_snapshot->'normalized'->'name_pairs')
      WHERE value->>'customer_code'=proposal->>'customer_code';
    IF pair IS NULL OR public.lean_sync_name_key(pair->>'pc_name') IS DISTINCT FROM pc_key
      OR public.lean_sync_name_key(pair->>'vh1_name') IS DISTINCT FROM vh_key THEN
      RETURN jsonb_build_object('status','stale','reason','source_pair_changed_or_disappeared','proposal_key',proposal->>'proposal_key');
    END IF;
  END LOOP;
  SELECT * INTO customer FROM public.customers WHERE customer_id=(proposal->>'customer_id')::uuid
    AND customer_code=proposal->>'customer_code' FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','stale','reason','customer_identity_changed'); END IF;
  applied_name:=proposal->>'candidate_name';
  IF customer.full_name IS NOT DISTINCT FROM applied_name THEN
    RETURN jsonb_build_object('status','already_applied','customer_id',customer.customer_id,
      'full_name',customer.full_name,'proposal_key',proposal->>'proposal_key','attempt_id',proposal->>'attempt_id');
  END IF;
  -- CAS only fullname; an unrelated phone/notes edit must not invalidate the choice.
  IF customer.full_name IS DISTINCT FROM proposal->>'expected_db_name' THEN
    RETURN jsonb_build_object('status','stale','reason','database_name_changed','proposal_key',proposal->>'proposal_key');
  END IF;
  IF coalesce(proposal->>'decision','approve')='reject' THEN
    RETURN jsonb_build_object('status','rejected','customer_id',customer.customer_id,'full_name',customer.full_name,
      'proposal_key',proposal->>'proposal_key','attempt_id',proposal->>'attempt_id');
  END IF;
  UPDATE public.customers SET full_name=applied_name WHERE customer_id=customer.customer_id;
  RETURN jsonb_build_object('status','applied','customer_id',customer.customer_id,'full_name',applied_name,
    'proposal_key',proposal->>'proposal_key','attempt_id',proposal->>'attempt_id');
END;
$$;

CREATE FUNCTION public.lean_apply_sync_batch(batch_key uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE mapping jsonb; pc jsonb; vh jsonb; baseline jsonb; issues jsonb; candidates jsonb := '[]';
  pc_program integer; vh_program integer; pc_stage integer; vh_stage integer; current_week integer;
  pair record; item jsonb; row_before public.customers%ROWTYPE; row_after public.customers%ROWTYPE;
  enrollment public.enrollments%ROWTYPE; source_owner boolean; protected_name boolean; old_stamp timestamptz;
  changed integer; customers_created integer:=0; customers_updated integer:=0; enrollments_created integer:=0;
  enrollments_updated integer:=0; weekly_updated integer:=0; assessments_updated integer:=0; total_changes integer;
  vh_run uuid; counts jsonb; outcome text; state text;
BEGIN
  PERFORM pg_advisory_xact_lock(721003,904117);
  IF (SELECT count(*) FROM public.sync_runs WHERE request_key=batch_key::text)<>2 THEN
    RAISE EXCEPTION 'Unknown/incomplete batch' USING ERRCODE='55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sync_runs WHERE request_key=batch_key::text AND status='running') THEN
    RETURN public.lean_sync_receipt(batch_key);
  END IF;
  mapping := public.lean_sync_assert_active(batch_key);
  SELECT r.raw_snapshot INTO pc FROM public.sync_runs r JOIN public.sync_sources s USING(source_id)
    JOIN public.programs p USING(program_id) WHERE request_key=batch_key::text AND p.code='PHO_CAP';
  SELECT r.raw_snapshot,r.sync_run_id INTO vh,vh_run FROM public.sync_runs r JOIN public.sync_sources s USING(source_id)
    JOIN public.programs p USING(program_id) WHERE request_key=batch_key::text AND p.code='VH1';
  IF pc IS NULL OR vh IS NULL THEN RAISE EXCEPTION 'Capture both snapshots before apply' USING ERRCODE='55000'; END IF;
  baseline := public.lean_sync_baselines();
  issues := public.lean_sync_validate(pc,vh,baseline);
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(issues) i WHERE coalesce(i->>'severity','blocking') IN ('blocking','error')) THEN
    UPDATE public.sync_runs SET status='failed',finished_at=clock_timestamp(),issues=lean_apply_sync_batch.issues,
      counts=jsonb_build_object('blocked',true,'customers_created',0,'customers_updated',0)
      WHERE request_key=batch_key::text AND status='running';
    RETURN public.lean_sync_receipt(batch_key);
  END IF;
  SELECT program_id INTO STRICT pc_program FROM public.programs WHERE code='PHO_CAP';
  SELECT program_id INTO STRICT vh_program FROM public.programs WHERE code='VH1';
  SELECT customer_stage_id INTO STRICT pc_stage FROM public.customer_stages WHERE program_id=pc_program AND week_number IS NULL;
  SELECT customer_stage_id INTO STRICT vh_stage FROM public.customer_stages WHERE program_id=vh_program AND week_number IS NULL;
  -- This subtransaction makes business writes all-or-nothing while preserving capture
  -- and permitting a useful failed receipt if a database constraint rejects the batch.
  BEGIN
    FOR pair IN SELECT coalesce(p.value->>'customer_code',v.value->>'customer_code') AS code,
      p.value AS pc_customer,v.value AS vh_customer FROM jsonb_array_elements(pc->'normalized'->'customers') p
      FULL JOIN jsonb_array_elements(vh->'normalized'->'customers') v ON p.value->>'customer_code'=v.value->>'customer_code'
      ORDER BY 1 LOOP
      source_owner := pair.pc_customer IS NOT NULL OR (baseline->'pc_customer_codes' ? pair.code);
      protected_name := baseline->'reviewed_customer_codes' ? pair.code OR (
        public.lean_sync_name_key(pair.pc_customer->>'full_name') IS NOT NULL
        AND public.lean_sync_name_key(pair.vh_customer->>'full_name') IS NOT NULL
        AND public.lean_sync_name_key(pair.pc_customer->>'full_name') IS DISTINCT FROM public.lean_sync_name_key(pair.vh_customer->>'full_name'));
      SELECT * INTO row_before FROM public.customers WHERE customer_code=pair.code FOR UPDATE;
      IF NOT FOUND THEN
        INSERT INTO public.customers(customer_code,full_name,phone_raw,email,zalo_ref_raw,account_ref_raw,acquisition_source_raw)
          VALUES(pair.code,coalesce(nullif(btrim(pair.pc_customer->>'full_name'),''),nullif(btrim(pair.vh_customer->>'full_name'),'')),
            coalesce(nullif(btrim(pair.pc_customer->>'phone_raw'),''),nullif(btrim(pair.vh_customer->>'phone_raw'),'')),
            coalesce(nullif(btrim(pair.pc_customer->>'email'),''),nullif(btrim(pair.vh_customer->>'email'),'')),
            coalesce(nullif(btrim(pair.pc_customer->>'zalo_ref_raw'),''),nullif(btrim(pair.vh_customer->>'zalo_ref_raw'),'')),
            nullif(btrim(pair.vh_customer->>'account_ref_raw'),''),
            coalesce(nullif(btrim(pair.pc_customer->>'acquisition_source_raw'),''),nullif(btrim(pair.vh_customer->>'acquisition_source_raw'),''))) RETURNING * INTO row_before;
        customers_created := customers_created+1;
      END IF;
      UPDATE public.customers c SET
        full_name=CASE WHEN protected_name THEN c.full_name
          WHEN source_owner THEN coalesce(nullif(btrim(pair.pc_customer->>'full_name'),''),c.full_name,nullif(btrim(pair.vh_customer->>'full_name'),''))
          ELSE coalesce(nullif(btrim(pair.vh_customer->>'full_name'),''),c.full_name) END,
        phone_raw=CASE WHEN source_owner THEN coalesce(nullif(btrim(pair.pc_customer->>'phone_raw'),''),c.phone_raw,nullif(btrim(pair.vh_customer->>'phone_raw'),''))
          ELSE coalesce(nullif(btrim(pair.vh_customer->>'phone_raw'),''),c.phone_raw) END,
        email=CASE WHEN source_owner THEN coalesce(nullif(btrim(pair.pc_customer->>'email'),''),c.email,nullif(btrim(pair.vh_customer->>'email'),''))
          ELSE coalesce(nullif(btrim(pair.vh_customer->>'email'),''),c.email) END,
        zalo_ref_raw=CASE WHEN source_owner THEN coalesce(nullif(btrim(pair.pc_customer->>'zalo_ref_raw'),''),c.zalo_ref_raw,nullif(btrim(pair.vh_customer->>'zalo_ref_raw'),''))
          ELSE coalesce(nullif(btrim(pair.vh_customer->>'zalo_ref_raw'),''),c.zalo_ref_raw) END,
        acquisition_source_raw=CASE WHEN source_owner THEN coalesce(nullif(btrim(pair.pc_customer->>'acquisition_source_raw'),''),c.acquisition_source_raw,nullif(btrim(pair.vh_customer->>'acquisition_source_raw'),''))
          ELSE coalesce(nullif(btrim(pair.vh_customer->>'acquisition_source_raw'),''),c.acquisition_source_raw) END,
        account_ref_raw=coalesce(nullif(btrim(pair.vh_customer->>'account_ref_raw'),''),c.account_ref_raw),
        notes=public.lean_sync_notes(public.lean_sync_notes(public.lean_sync_notes(c.notes,'Phổ cập',pair.pc_customer->>'notes_raw'),
          'VH1',pair.vh_customer->>'notes_raw'),'Liên hệ VH1',pair.vh_customer->>'contact_raw')
        WHERE c.customer_id=row_before.customer_id RETURNING * INTO row_after;
      IF row_after.updated_at IS DISTINCT FROM row_before.updated_at THEN customers_updated:=customers_updated+1; END IF;
      SELECT * INTO enrollment FROM public.enrollments WHERE customer_id=row_after.customer_id AND program_id=pc_program FOR UPDATE;
      IF NOT FOUND THEN
        INSERT INTO public.enrollments(customer_id,program_id,current_stage_id,cohort_code,owner_employee_id)
          VALUES(row_after.customer_id,pc_program,pc_stage,nullif(btrim(pair.pc_customer->>'cohort_code'),''),
            nullif(pair.pc_customer->>'owner_employee_id','')::uuid) RETURNING * INTO enrollment;
        enrollments_created:=enrollments_created+1;
      ELSIF pair.pc_customer IS NOT NULL THEN
        old_stamp:=enrollment.updated_at;
        UPDATE public.enrollments SET cohort_code=coalesce(nullif(btrim(pair.pc_customer->>'cohort_code'),''),cohort_code),
          owner_employee_id=CASE WHEN pair.pc_customer ? 'owner_employee_id' THEN nullif(pair.pc_customer->>'owner_employee_id','')::uuid ELSE owner_employee_id END
          WHERE enrollment_id=enrollment.enrollment_id RETURNING * INTO enrollment;
        IF enrollment.updated_at IS DISTINCT FROM old_stamp THEN enrollments_updated:=enrollments_updated+1; END IF;
      END IF;
      IF pair.vh_customer IS NOT NULL THEN
        SELECT * INTO enrollment FROM public.enrollments WHERE customer_id=row_after.customer_id AND program_id=vh_program FOR UPDATE;
        IF NOT FOUND THEN
          INSERT INTO public.enrollments(customer_id,program_id,current_stage_id) VALUES(row_after.customer_id,vh_program,vh_stage);
          enrollments_created:=enrollments_created+1;
        END IF;
      END IF;
      IF public.lean_sync_name_key(pair.pc_customer->>'full_name') IS NOT NULL
        AND public.lean_sync_name_key(pair.vh_customer->>'full_name') IS NOT NULL
        AND public.lean_sync_name_key(pair.pc_customer->>'full_name') IS DISTINCT FROM public.lean_sync_name_key(pair.vh_customer->>'full_name')
        AND public.lean_sync_name_key(row_after.full_name) IS DISTINCT FROM public.lean_sync_name_key(pair.vh_customer->>'full_name') THEN
        candidates:=candidates || jsonb_build_array(jsonb_build_object('customer_id',row_after.customer_id,'customer_code',pair.code,
          'pc_name',pair.pc_customer->>'full_name','vh1_name',pair.vh_customer->>'full_name',
          'candidate_name',btrim(pair.vh_customer->>'full_name'),'expected_db_name',row_after.full_name,
          'observed_run_id',vh_run,'proposal_key',encode(sha256(convert_to(jsonb_build_array(pair.code,
            public.lean_sync_name_key(pair.pc_customer->>'full_name'),public.lean_sync_name_key(pair.vh_customer->>'full_name'))::text,'UTF8')),'hex')));
      END IF;
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(vh->'normalized'->'vh1_enrollments') LOOP
      SELECT e.* INTO STRICT enrollment FROM public.enrollments e JOIN public.customers c USING(customer_id)
        WHERE c.customer_code=item->>'customer_code' AND e.program_id=vh_program FOR UPDATE OF e;
      old_stamp:=enrollment.updated_at;
      UPDATE public.enrollments SET zone_code=item->>'zone_code',investment_style=item->>'investment_style',
        graduation_result=item->>'graduation_result',owner_employee_id=CASE WHEN item ? 'owner_employee_id'
          THEN nullif(item->>'owner_employee_id','')::uuid ELSE owner_employee_id END
        WHERE enrollment_id=enrollment.enrollment_id RETURNING * INTO enrollment;
      IF enrollment.updated_at IS DISTINCT FROM old_stamp THEN enrollments_updated:=enrollments_updated+1; END IF;
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(vh->'normalized'->'weekly_progress') LOOP
      UPDATE public.vh1_weekly_progress w SET result_code=item->>'result_code',
        mentor_employee_id=CASE WHEN item ? 'mentor_employee_id' THEN nullif(item->>'mentor_employee_id','')::uuid ELSE w.mentor_employee_id END,
        trade_note_raw=CASE WHEN item ? 'trade_note_raw' THEN nullif(btrim(item->>'trade_note_raw'),'') ELSE w.trade_note_raw END,
        care_note_raw=CASE WHEN item ? 'care_note_raw' THEN nullif(btrim(item->>'care_note_raw'),'') ELSE w.care_note_raw END
        FROM public.enrollments e JOIN public.customers c USING(customer_id)
        WHERE w.enrollment_id=e.enrollment_id AND e.program_id=vh_program AND c.customer_code=item->>'customer_code'
          AND w.week_number=(item->>'week_number')::integer
          AND (w.result_code IS DISTINCT FROM item->>'result_code'
            OR (item ? 'mentor_employee_id' AND w.mentor_employee_id IS DISTINCT FROM nullif(item->>'mentor_employee_id','')::uuid)
            OR (item ? 'trade_note_raw' AND w.trade_note_raw IS DISTINCT FROM nullif(btrim(item->>'trade_note_raw'),''))
            OR (item ? 'care_note_raw' AND w.care_note_raw IS DISTINCT FROM nullif(btrim(item->>'care_note_raw'),'')));
      GET DIAGNOSTICS changed=ROW_COUNT; weekly_updated:=weekly_updated+changed;
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(vh->'normalized'->'stage_assessments') LOOP
      UPDATE public.vh1_stage_assessments a SET result_code=item->>'result_code'
        FROM public.enrollments e JOIN public.customers c USING(customer_id)
        WHERE a.enrollment_id=e.enrollment_id AND e.program_id=vh_program AND c.customer_code=item->>'customer_code'
          AND a.stage_number=(item->>'stage_number')::integer AND a.result_code IS DISTINCT FROM item->>'result_code';
      GET DIAGNOSTICS changed=ROW_COUNT; assessments_updated:=assessments_updated+changed;
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(vh->'normalized'->'customers') LOOP
      SELECT e.* INTO STRICT enrollment FROM public.enrollments e JOIN public.customers c USING(customer_id)
        WHERE e.program_id=vh_program AND c.customer_code=item->>'customer_code' FOR UPDATE OF e;
      SELECT max(week_number) INTO current_week FROM public.vh1_weekly_progress WHERE enrollment_id=enrollment.enrollment_id
        AND (result_code IS NOT NULL OR (week_number % 2=1 AND nullif(btrim(trade_note_raw),'') IS NOT NULL)
          OR (week_number % 2=0 AND nullif(btrim(care_note_raw),'') IS NOT NULL));
      SELECT customer_stage_id INTO STRICT vh_stage FROM public.customer_stages WHERE program_id=vh_program AND week_number IS NOT DISTINCT FROM current_week;
      UPDATE public.enrollments SET current_stage_id=vh_stage WHERE enrollment_id=enrollment.enrollment_id AND current_stage_id IS DISTINCT FROM vh_stage;
      GET DIAGNOSTICS changed=ROW_COUNT; enrollments_updated:=enrollments_updated+changed;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE;
    UPDATE public.sync_runs SET status='failed',finished_at=clock_timestamp(),
      issues=lean_apply_sync_batch.issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','database_apply_rejected','sqlstate',state,
        'message','Business transaction rolled back; inspect captured snapshot')),
      counts=jsonb_build_object('blocked',true,'customers_created',0,'customers_updated',0)
      WHERE request_key=batch_key::text AND status='running';
    RETURN public.lean_sync_receipt(batch_key);
  END;
  total_changes:=customers_created+customers_updated+enrollments_created+enrollments_updated+weekly_updated+assessments_updated;
  outcome:=CASE WHEN total_changes=0 THEN 'no_change' ELSE 'succeeded' END;
  counts:=jsonb_build_object('customers_created',customers_created,'customers_updated',customers_updated,
    'enrollments_created',enrollments_created,'enrollments_updated',enrollments_updated,
    'weekly_updated',weekly_updated,'assessments_updated',assessments_updated,'business_changes',total_changes,
    'pc_customers_observed',jsonb_array_length(pc->'normalized'->'customers'),
    'vh1_customers_observed',jsonb_array_length(vh->'normalized'->'customers'),'name_candidates',candidates);
  UPDATE public.sync_runs SET status=outcome,finished_at=clock_timestamp(),issues=lean_apply_sync_batch.issues,
    counts=CASE WHEN sync_run_id=vh_run THEN lean_apply_sync_batch.counts ELSE jsonb_build_object('batch_totals_in_vh1_receipt',true) END
    WHERE request_key=batch_key::text AND status='running';
  RETURN public.lean_sync_receipt(batch_key);
END;
$$;

-- Keep helper entry points inaccessible even if the role existed before migration.
REVOKE ALL ON FUNCTION public.lean_sync_name_key(text),public.lean_sync_notes(text,text,text),
  public.lean_sync_check_mapping(jsonb),public.lean_sync_receipt(uuid),public.lean_sync_assert_active(uuid),
  public.lean_sync_baselines(),public.lean_sync_validate(jsonb,jsonb,jsonb) FROM PUBLIC,luahoa_n8n_sync;
REVOKE ALL ON FUNCTION public.lean_register_sync_batch(uuid,jsonb),public.lean_capture_sync_batch(uuid,jsonb),
  public.lean_get_sync_context(uuid,text[]),public.lean_apply_sync_batch(uuid),public.lean_fail_sync_batch(uuid,jsonb),
  public.lean_apply_name_decision(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lean_register_sync_batch(uuid,jsonb),public.lean_capture_sync_batch(uuid,jsonb),
  public.lean_get_sync_context(uuid,text[]),public.lean_apply_sync_batch(uuid),public.lean_fail_sync_batch(uuid,jsonb),
  public.lean_apply_name_decision(jsonb) TO luahoa_n8n_sync;

COMMENT ON FUNCTION public.lean_apply_sync_batch(uuid) IS 'Captured two-source atomic apply; historical identity/source authority; learning blanks differ from absent rows; no-op timestamps preserved.';
COMMENT ON FUNCTION public.lean_apply_name_decision(jsonb) IS 'Name-only CAS and every intervening committed source-pair guard. Data Table owns proposal and notification state.';
COMMENT ON TABLE public.sync_runs IS 'Immutable source snapshot and paired transactional receipts; running lease fixed to started_at plus ten minutes. Retain successful snapshots for binding/name/provenance safety.';
