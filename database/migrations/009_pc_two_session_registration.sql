-- Optional Phocap checkbox on the most recent observed cohort. Legacy captures omit it.
ALTER TABLE public.enrollments ADD COLUMN registered_for_two_sessions boolean;

CREATE OR REPLACE FUNCTION public.lean_sync_pc_raw_groups(snapshot jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE sheet jsonb; block jsonb; row_entry record; cells jsonb; rows jsonb := '[]'; title text;
 sheet_id integer; row_number integer; offset_column integer; source_code text;
 legacy_owner_column integer := coalesce((snapshot->'mapping'->>'pc_owner_column_index')::integer,10);
 read_registration boolean := (snapshot->'mapping'->'pc_two_session_registration') IS NOT DISTINCT FROM 'true'::jsonb;
 owner_column integer; registration_column integer; owner_count integer; registration_count integer;
 registration_cell jsonb; registration_value jsonb;
BEGIN
 IF legacy_owner_column NOT IN (10,11) THEN RAISE EXCEPTION 'Unsupported Phocap owner column'; END IF;
 FOR sheet IN SELECT value FROM jsonb_array_elements(coalesce(snapshot->'raw'->'grid'->'sheets','[]')) LOOP
   sheet_id := (sheet->'properties'->>'sheetId')::integer;
   title := upper(btrim(coalesce(sheet->'properties'->>'title',
     (SELECT m->'properties'->>'title' FROM jsonb_array_elements(snapshot->'raw'->'metadata'->'sheets') m
       WHERE (m->'properties'->>'sheetId')::integer=sheet_id))));
   IF title !~ '^K[0-9]+$' THEN CONTINUE; END IF;
   owner_column := legacy_owner_column;
   registration_column := NULL;
   IF read_registration THEN
     WITH header_cells AS (
       SELECT coalesce((b->>'startColumn')::integer,0)+h.ordinality-1 AS col, h.value
       FROM jsonb_array_elements(coalesce(sheet->'data','[]')) b
       CROSS JOIN LATERAL jsonb_array_elements(
         coalesce(b->'rowData'->(4-coalesce((b->>'startRow')::integer,0))->'values','[]')
       ) WITH ORDINALITY h
       WHERE coalesce((b->>'startRow')::integer,0)<=4
     ), headers AS (
       SELECT col, regexp_replace(replace(regexp_replace(
         normalize(lower(public.lean_sync_pc_cell_text(value)),NFD), U&'[\0300-\036F]', '', 'g'
       ),'đ','d'),'[^a-z0-9_]','','g') AS key FROM header_cells WHERE col BETWEEN 8 AND 12
     )
     SELECT min(col) FILTER (WHERE key ~ 'quanly|phutrach'),
       count(*) FILTER (WHERE key ~ 'quanly|phutrach'),
       min(col) FILTER (WHERE key ~ '^dangk[iy](hoc)?2buoi$'),
       count(*) FILTER (WHERE key ~ '^dangk[iy](hoc)?2buoi$')
     INTO owner_column,owner_count,registration_column,registration_count FROM headers;
     IF owner_count<>1 OR registration_count>1 THEN
       RAISE EXCEPTION 'Ambiguous Phocap owner or two-session header' USING ERRCODE='23514';
     END IF;
   END IF;
   FOR block IN SELECT value FROM jsonb_array_elements(coalesce(sheet->'data','[]')) LOOP
     offset_column := coalesce((block->>'startColumn')::integer,0);
     FOR row_entry IN SELECT value,ordinality FROM jsonb_array_elements(coalesce(block->'rowData','[]')) WITH ORDINALITY LOOP
       row_number := coalesce((block->>'startRow')::integer,0)+row_entry.ordinality;
       IF row_number<6 THEN CONTINUE; END IF;
       cells := row_entry.value->'values';
       source_code := upper(btrim(public.lean_sync_pc_cell_text(cells->(1-offset_column))));
       IF source_code IS NULL THEN CONTINUE; END IF;
       registration_value := NULL;
       IF registration_column IS NOT NULL AND registration_column>=offset_column THEN
         registration_cell := cells->(registration_column-offset_column);
         registration_value := CASE
           WHEN registration_cell->'effectiveValue' ?| ARRAY['stringValue','numberValue','boolValue']
             THEN registration_cell->'effectiveValue'->'boolValue'
           ELSE registration_cell->'userEnteredValue'->'boolValue' END;
         IF registration_cell->'effectiveValue' ? 'errorValue' OR
           (registration_value IS NULL AND public.lean_sync_cohort_name_key(public.lean_sync_pc_cell_text(registration_cell)) IS NOT NULL) OR
           jsonb_typeof(registration_value)<>'boolean' THEN
           RAISE EXCEPTION 'Invalid Phocap two-session checkbox' USING ERRCODE='23514';
         END IF;
       END IF;
       rows := rows || jsonb_build_array(jsonb_build_object('customer_code',source_code,
         'full_name',public.lean_sync_pc_cell_text(cells->(2-offset_column)),
         'phone_raw',public.lean_sync_pc_cell_text(cells->(3-offset_column)),
         'email',public.lean_sync_pc_cell_text(cells->(4-offset_column)),
         'zalo_ref_raw',public.lean_sync_pc_cell_text(cells->(5-offset_column)),
         'acquisition_source_raw',public.lean_sync_pc_cell_text(cells->(6-offset_column)),
         'notes_raw',public.lean_sync_pc_cell_text(cells->(7-offset_column)),
         'owner_employee_id',(SELECT a.value FROM jsonb_each_text(snapshot->'mapping'->'employee_aliases') a
           WHERE public.lean_sync_cohort_name_key(a.key)=public.lean_sync_cohort_name_key(public.lean_sync_pc_cell_text(cells->(owner_column-offset_column))) LIMIT 1),
         'account_ref_raw',NULL,'contact_raw',NULL,'slot',NULL,'cohort_code',title,
         'source_sheet_id',sheet_id,'source_row',row_number)
         || CASE WHEN read_registration THEN jsonb_build_object('registered_for_two_sessions',registration_value) ELSE '{}'::jsonb END);
     END LOOP;
   END LOOP;
 END LOOP;
 RETURN coalesce((SELECT jsonb_agg(g ORDER BY code COLLATE "C") FROM (
   SELECT c->>'customer_code' AS code,jsonb_build_object('customer_code',c->>'customer_code',
     'rows',jsonb_agg(c ORDER BY substring(c->>'cohort_code' FROM 2)::numeric DESC,(c->>'source_sheet_id')::integer),
     'identity_group',jsonb_agg(jsonb_build_object('sheet_id',(c->>'source_sheet_id')::integer,
       'cohort_code',c->>'cohort_code','name_key',public.lean_sync_cohort_name_key(c->>'full_name'))
       ORDER BY c->>'cohort_code' COLLATE "C",(c->>'source_sheet_id')::integer),
     'needs_review',count(*)>1 AND (bool_or(public.lean_sync_cohort_name_key(c->>'full_name') IS NULL)
       OR count(DISTINCT public.lean_sync_cohort_name_key(c->>'full_name'))>1)) AS g
   FROM jsonb_array_elements(rows) c GROUP BY c->>'customer_code') groups),'[]');
END;
$$;

CREATE OR REPLACE FUNCTION public.lean_apply_sync_batch(batch_key uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
<<sync_apply>>
DECLARE mapping jsonb; pc jsonb; vh jsonb; baseline jsonb; issues jsonb; candidates jsonb := '[]';
  pc_program integer; vh_program integer; pc_stage integer; vh_stage integer; current_week integer;
  pair record; item jsonb; row_before public.customers%ROWTYPE; row_after public.customers%ROWTYPE;
  enrollment public.enrollments%ROWTYPE; source_owner boolean; protected_name boolean; old_stamp timestamptz;
  changed integer; customers_created integer:=0; customers_updated integer:=0; enrollments_created integer:=0;
  enrollments_updated integer:=0; weekly_updated integer:=0; assessments_updated integer:=0; total_changes integer;
  vh_run uuid; counts jsonb; outcome text; state text; prepared jsonb; cohort_candidates jsonb := '[]'; contact_prepared jsonb; payload_field text;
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
  IF mapping->>'version'='pc-vh1-v3' THEN
    FOREACH payload_field IN ARRAY ARRAY['customers','weekly_progress','stage_assessments','vh1_enrollments','name_pairs'] LOOP
      IF pc->'normalized'->'contact_prepared_payload'->payload_field IS NULL OR vh->'normalized'->'contact_prepared_payload'->payload_field IS NULL THEN
        RAISE EXCEPTION 'Missing v3 pre-quarantine payload' USING ERRCODE='23514'; END IF;
      pc:=jsonb_set(pc,ARRAY['normalized',payload_field],pc->'normalized'->'contact_prepared_payload'->payload_field);
      vh:=jsonb_set(vh,ARRAY['normalized',payload_field],vh->'normalized'->'contact_prepared_payload'->payload_field);
    END LOOP;
    pc:=jsonb_set(pc,'{issues}',coalesce((SELECT jsonb_agg(i) FROM jsonb_array_elements(pc->'issues') i WHERE i->>'code'<>'CONTACT_IDENTITY_REVIEW_REQUIRED'),'[]'));
    vh:=jsonb_set(vh,'{issues}',coalesce((SELECT jsonb_agg(i) FROM jsonb_array_elements(vh->'issues') i WHERE i->>'code'<>'CONTACT_IDENTITY_REVIEW_REQUIRED'),'[]'));
  END IF;
  IF mapping->>'version' IN ('pc-vh1-v2','pc-vh1-v3') THEN
    prepared := public.lean_sync_prepare_pc_v2(pc,vh,batch_key);
    pc := prepared->'pc'; vh := prepared->'vh'; cohort_candidates := prepared->'candidates';
  END IF;
  IF mapping->>'version'='pc-vh1-v3' THEN
    contact_prepared:=public.lean_sync_prepare_contact_v3(pc,vh,batch_key);
    pc:=contact_prepared->'pc';vh:=contact_prepared->'vh';
  END IF;
  baseline := public.lean_sync_baselines();
  issues := public.lean_sync_validate(pc,vh,baseline) || coalesce(prepared->'issues','[]'::jsonb);
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(issues) i WHERE coalesce(i->>'severity','blocking') IN ('blocking','error')) THEN
    UPDATE public.sync_runs SET status='failed',finished_at=clock_timestamp(),issues=sync_apply.issues,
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
        notes=public.lean_sync_notes(public.lean_sync_notes(CASE WHEN mapping->>'version' IN ('pc-vh1-v2','pc-vh1-v3') THEN
          public.lean_sync_pc_notes(c.notes,pair.pc_customer,(SELECT old.cohort_code FROM public.enrollments old WHERE old.customer_id=c.customer_id AND old.program_id=pc_program))
          ELSE public.lean_sync_notes(c.notes,'Phổ cập',pair.pc_customer->>'notes_raw') END,
          'VH1',pair.vh_customer->>'notes_raw'),'Liên hệ VH1',pair.vh_customer->>'contact_raw')
        WHERE c.customer_id=row_before.customer_id RETURNING * INTO row_after;
      IF row_after.updated_at IS DISTINCT FROM row_before.updated_at THEN customers_updated:=customers_updated+1; END IF;
      SELECT * INTO enrollment FROM public.enrollments WHERE customer_id=row_after.customer_id AND program_id=pc_program FOR UPDATE;
      IF NOT FOUND THEN
        INSERT INTO public.enrollments(customer_id,program_id,current_stage_id,cohort_code,owner_employee_id,registered_for_two_sessions)
          VALUES(row_after.customer_id,pc_program,pc_stage,nullif(btrim(pair.pc_customer->>'cohort_code'),''),
            nullif(pair.pc_customer->>'owner_employee_id','')::uuid,
            (pair.pc_customer->>'registered_for_two_sessions')::boolean) RETURNING * INTO enrollment;
        enrollments_created:=enrollments_created+1;
      ELSIF pair.pc_customer IS NOT NULL THEN
        old_stamp:=enrollment.updated_at;
        UPDATE public.enrollments SET cohort_code=coalesce(nullif(btrim(pair.pc_customer->>'cohort_code'),''),cohort_code),
          owner_employee_id=CASE WHEN mapping->>'version' IN ('pc-vh1-v2','pc-vh1-v3') THEN coalesce(nullif(pair.pc_customer->>'owner_employee_id','')::uuid,owner_employee_id) WHEN pair.pc_customer ? 'owner_employee_id' THEN nullif(pair.pc_customer->>'owner_employee_id','')::uuid ELSE owner_employee_id END,
          registered_for_two_sessions=CASE WHEN pair.pc_customer ? 'registered_for_two_sessions'
            THEN (pair.pc_customer->>'registered_for_two_sessions')::boolean ELSE registered_for_two_sessions END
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
      issues=sync_apply.issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','database_apply_rejected','sqlstate',state,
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
  IF prepared IS NOT NULL THEN
    counts := counts || jsonb_build_object('cohort_identity_candidates',cohort_candidates,
      'pc_cohort_groups_merged',prepared->'merged','cohort_identity_pending',jsonb_array_length(prepared->'skipped'),
      'pc_rows_missing',(SELECT count(*) FROM jsonb_array_elements(sync_apply.issues) i WHERE i->>'code' IN ('PC_COHORT_ROW_MISSING','PC_CUSTOMER_ROW_MISSING')),
      'cohort_identity_bindings',coalesce((SELECT jsonb_agg(jsonb_build_object('customer_code',d->>'customer_code',
        'observed_run_id',d->>'observed_run_id','proposal_key',d->>'proposal_key','attempt_id',d->>'attempt_id','customer_id',c.customer_id))
        FROM jsonb_array_elements(pc->'normalized'->'cohort_identity_decisions') d JOIN public.customers c ON c.customer_code=d->>'customer_code'
        WHERE NOT (prepared->'skipped' ? (d->>'customer_code'))),'[]'));
  END IF;
  IF mapping->>'version'='pc-vh1-v3' THEN
      counts:=counts||jsonb_build_object('contact_identity_candidates',contact_prepared->'candidates',
       'contact_identity_observations',contact_prepared->'observations','contact_identity_skipped_codes',contact_prepared->'skipped',
       'contact_identity_pending',jsonb_array_length(contact_prepared->'candidates'),
       'contact_identity_bindings',coalesce((SELECT jsonb_agg(jsonb_build_object('proposal_key',d->>'proposal_key',
        'observed_run_id',d->>'observed_run_id','attempt_id',d->>'attempt_id','customer_code',c.customer_code,'customer_id',c.customer_id))
        FROM jsonb_array_elements(coalesce(contact_prepared->'used','[]')) d,
         LATERAL jsonb_array_elements(d->'contact_group'->'members') m JOIN public.customers c ON c.customer_code=m->>'customer_code'),'[]'));
    END IF;
  UPDATE public.sync_runs SET status=outcome,finished_at=clock_timestamp(),issues=sync_apply.issues,
    counts=CASE WHEN sync_run_id=vh_run THEN sync_apply.counts ELSE jsonb_build_object('batch_totals_in_vh1_receipt',true) ||
      CASE WHEN mapping->>'version'='pc-vh1-v3' THEN jsonb_build_object('contact_identity_candidates',contact_prepared->'candidates',
       'contact_identity_observations',contact_prepared->'observations','contact_identity_bindings',sync_apply.counts->'contact_identity_bindings') ELSE '{}'::jsonb END END
    WHERE request_key=batch_key::text AND status='running';
  RETURN public.lean_sync_receipt(batch_key);
END;
$$;
