-- Additive pc-vh1-v2 semantics. Core tables and all deployed 001-003 artifacts remain unchanged.
-- Source rows are independently reconstructed from captured Google GridData before apply.
CREATE FUNCTION public.lean_sync_pc_cell_text(cell jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
 SELECT CASE WHEN nullif(btrim(v),'') IS NULL THEN NULL ELSE v END FROM (SELECT coalesce(
   cell->>'formattedValue',cell->'effectiveValue'->>'stringValue',cell->'effectiveValue'->>'numberValue',
   cell->'effectiveValue'->>'boolValue',cell->'userEnteredValue'->>'stringValue',
   cell->'userEnteredValue'->>'numberValue',cell->'userEnteredValue'->>'boolValue') AS v) q;
$$;

CREATE FUNCTION public.lean_sync_cohort_name_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
 SELECT nullif(btrim(regexp_replace(lower(normalize(value,NFC)),
   U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+', ' ', 'g')), '');
$$;

CREATE FUNCTION public.lean_sync_pc_raw_groups(snapshot jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE sheet jsonb; block jsonb; row_entry record; cells jsonb; rows jsonb := '[]'; title text;
 sheet_id integer; row_number integer; offset_column integer; source_code text;
BEGIN
 FOR sheet IN SELECT value FROM jsonb_array_elements(coalesce(snapshot->'raw'->'grid'->'sheets','[]')) LOOP
   sheet_id := (sheet->'properties'->>'sheetId')::integer;
   title := upper(btrim(coalesce(sheet->'properties'->>'title',
     (SELECT m->'properties'->>'title' FROM jsonb_array_elements(snapshot->'raw'->'metadata'->'sheets') m
       WHERE (m->'properties'->>'sheetId')::integer=sheet_id))));
   IF title !~ '^K[0-9]+$' THEN CONTINUE; END IF;
   FOR block IN SELECT value FROM jsonb_array_elements(coalesce(sheet->'data','[]')) LOOP
     offset_column := coalesce((block->>'startColumn')::integer,0);
     FOR row_entry IN SELECT value,ordinality FROM jsonb_array_elements(coalesce(block->'rowData','[]')) WITH ORDINALITY LOOP
       row_number := coalesce((block->>'startRow')::integer,0)+row_entry.ordinality;
       IF row_number<6 THEN CONTINUE; END IF;
       cells := row_entry.value->'values';
       source_code := upper(btrim(public.lean_sync_pc_cell_text(cells->(1-offset_column))));
       IF source_code IS NULL THEN CONTINUE; END IF;
       rows := rows || jsonb_build_array(jsonb_build_object('customer_code',source_code,
         'full_name',public.lean_sync_pc_cell_text(cells->(2-offset_column)),
         'phone_raw',public.lean_sync_pc_cell_text(cells->(3-offset_column)),
         'email',public.lean_sync_pc_cell_text(cells->(4-offset_column)),
         'zalo_ref_raw',public.lean_sync_pc_cell_text(cells->(5-offset_column)),
         'acquisition_source_raw',public.lean_sync_pc_cell_text(cells->(6-offset_column)),
         'notes_raw',public.lean_sync_pc_cell_text(cells->(7-offset_column)),
         'owner_employee_id',(SELECT a.value FROM jsonb_each_text(snapshot->'mapping'->'employee_aliases') a
           WHERE public.lean_sync_cohort_name_key(a.key)=public.lean_sync_cohort_name_key(public.lean_sync_pc_cell_text(cells->(10-offset_column))) LIMIT 1),
         'account_ref_raw',NULL,'contact_raw',NULL,'slot',NULL,'cohort_code',title,
         'source_sheet_id',sheet_id,'source_row',row_number));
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

CREATE FUNCTION public.lean_sync_cohort_proposal_key(code text, identity_group jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
 SELECT encode(sha256(convert_to(jsonb_build_array('cohort_identity',code,identity_group)::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.lean_sync_cohort_decision_status(proposal jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE observed public.sync_runs%ROWTYPE; group_value jsonb; later record; current_id uuid;
BEGIN
 IF jsonb_typeof(proposal) IS DISTINCT FROM 'object' OR proposal->>'customer_code' IS NULL
   OR proposal->>'observed_run_id' IS NULL OR proposal->>'attempt_id' IS NULL
   OR coalesce(proposal->>'decision','approve') NOT IN ('approve','reject') THEN
   RETURN jsonb_build_object('status','stale','reason','invalid_identity_proposal');
 END IF;
 SELECT r.* INTO observed FROM public.sync_runs r JOIN public.sync_sources s USING(source_id)
   JOIN public.programs p USING(program_id) WHERE r.sync_run_id=(proposal->>'observed_run_id')::uuid
   AND p.code='PHO_CAP' AND r.status IN ('succeeded','no_change');
 IF NOT FOUND THEN RETURN jsonb_build_object('status','stale','reason','observation_not_committed'); END IF;
 SELECT g INTO group_value FROM jsonb_array_elements(coalesce(observed.raw_snapshot->'normalized'->'pc_cohort_groups','[]')) g
   WHERE g->>'customer_code'=proposal->>'customer_code';
 IF group_value IS NULL OR group_value->'needs_review' IS DISTINCT FROM 'true'::jsonb
   OR group_value->'identity_group' IS DISTINCT FROM proposal->'identity_group'
   OR public.lean_sync_cohort_proposal_key(proposal->>'customer_code',group_value->'identity_group') IS DISTINCT FROM proposal->>'proposal_key' THEN
   RETURN jsonb_build_object('status','stale','reason','identity_group_not_observed');
 END IF;
 FOR later IN SELECT r.raw_snapshot FROM public.sync_runs r WHERE r.source_id=observed.source_id
   AND (r.started_at,r.sync_run_id)>(observed.started_at,observed.sync_run_id)
   AND r.raw_snapshot->'coverage'->'complete'='true'::jsonb LOOP
   SELECT g INTO group_value FROM jsonb_array_elements(coalesce(later.raw_snapshot->'normalized'->'pc_cohort_groups','[]')) g
     WHERE g->>'customer_code'=proposal->>'customer_code';
   IF group_value IS NULL OR group_value->'identity_group' IS DISTINCT FROM proposal->'identity_group' THEN
     RETURN jsonb_build_object('status','stale','reason','identity_group_changed_or_disappeared');
   END IF;
 END LOOP;
 SELECT customer_id INTO current_id FROM public.customers WHERE customer_code=proposal->>'customer_code';
 IF current_id IS DISTINCT FROM (proposal->>'customer_id')::uuid AND NOT (
   proposal->>'customer_id' IS NULL AND current_id IS NOT NULL AND EXISTS (
     SELECT 1 FROM public.sync_runs committed,
       LATERAL jsonb_array_elements(coalesce(committed.counts->'cohort_identity_bindings','[]')) binding
     WHERE committed.status IN ('succeeded','no_change') AND binding->>'customer_code'=proposal->>'customer_code'
       AND binding->>'observed_run_id'=proposal->>'observed_run_id' AND binding->>'proposal_key'=proposal->>'proposal_key'
       AND binding->>'attempt_id'=proposal->>'attempt_id' AND (binding->>'customer_id')::uuid=current_id)) THEN
   RETURN jsonb_build_object('status','stale','reason','customer_identity_changed');
 END IF;
 RETURN jsonb_build_object('status',CASE WHEN coalesce(proposal->>'decision','approve')='approve' THEN 'approved' ELSE 'rejected' END,
   'proposal_key',proposal->>'proposal_key','attempt_id',proposal->>'attempt_id');
END;
$$;

CREATE FUNCTION public.lean_validate_cohort_identity_decision(proposal jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(721003,904117);
 IF EXISTS (SELECT 1 FROM public.sync_runs WHERE status='running') THEN RETURN jsonb_build_object('status','busy'); END IF;
 RETURN public.lean_sync_cohort_decision_status(proposal);
END;
$$;

CREATE FUNCTION public.lean_sync_cohort_valid_observations() RETURNS jsonb
LANGUAGE sql SET search_path = pg_catalog, public AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('customer_code',g->>'customer_code','observed_run_id',r.sync_run_id)), '[]')
 FROM public.sync_runs r JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id),
 LATERAL jsonb_array_elements(coalesce(r.raw_snapshot->'normalized'->'pc_cohort_groups','[]')) g
 WHERE p.code='PHO_CAP' AND r.status IN ('succeeded','no_change') AND g->'needs_review'='true'::jsonb
 AND NOT EXISTS (SELECT 1 FROM public.sync_runs newer WHERE newer.source_id=r.source_id
   AND (newer.started_at,newer.sync_run_id)>(r.started_at,r.sync_run_id) AND newer.raw_snapshot->'coverage'->'complete'='true'::jsonb
   AND (SELECT item->'identity_group' FROM jsonb_array_elements(coalesce(newer.raw_snapshot->'normalized'->'pc_cohort_groups','[]')) item
     WHERE item->>'customer_code'=g->>'customer_code') IS DISTINCT FROM g->'identity_group');
$$;

CREATE FUNCTION public.lean_sync_pc_notes(existing text, customer jsonb, saved_cohort text) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE note jsonb; old_block text;
BEGIN
 IF customer IS NULL THEN RETURN existing; END IF;
 FOR note IN SELECT value FROM jsonb_array_elements(coalesce(customer->'cohort_notes','[]')) LOOP
   IF note->>'cohort_code'=saved_cohort THEN
     old_block := '[Phổ cập]' || E'\n' || (note->>'notes_raw');
     IF position(old_block || E'\n\n' IN E'\n\n' || coalesce(existing,'') || E'\n\n')>0 THEN
       existing := replace(existing,old_block,'[Phổ cập '||saved_cohort||']'||E'\n'||(note->>'notes_raw'));
     END IF;
   END IF;
 END LOOP;
 FOR note IN SELECT value FROM jsonb_array_elements(coalesce(customer->'cohort_notes','[]')) ORDER BY substring(value->>'cohort_code' FROM 2)::numeric LOOP
   existing := public.lean_sync_notes(existing,'Phổ cập '||(note->>'cohort_code'),note->>'notes_raw');
 END LOOP;
 RETURN existing;
END;
$$;

CREATE FUNCTION public.lean_sync_prepare_pc_v2(pc jsonb, vh jsonb, batch_key uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE actual jsonb; group_value jsonb; selected jsonb; source_row jsonb; decision jsonb; field text;
 canonical jsonb := '[]'; skipped jsonb := '[]'; withheld jsonb := '[]'; candidates jsonb := '[]';
 issues jsonb := '[]'; previous record; pc_run uuid; customer_id uuid; group_code text; highest text; notes jsonb;
BEGIN
 actual := public.lean_sync_pc_raw_groups(pc);
 IF actual IS DISTINCT FROM pc->'normalized'->'pc_cohort_groups' THEN
   RAISE EXCEPTION 'PC groups do not match captured raw rows' USING ERRCODE='23514';
 END IF;
 SELECT sync_run_id INTO pc_run FROM public.sync_runs WHERE request_key=batch_key::text AND source_id=(pc->'source'->>'source_id')::uuid;
 FOR group_value IN SELECT value FROM jsonb_array_elements(actual) LOOP
   group_code := group_value->>'customer_code'; selected := group_value->'rows'->0; highest := selected->>'cohort_code';
   IF EXISTS (SELECT 1 FROM jsonb_array_elements(group_value->'rows') r GROUP BY substring(r->>'cohort_code' FROM 2)::numeric HAVING count(*)>1) THEN
     issues := issues || jsonb_build_array(jsonb_build_object('severity','blocking','code','duplicate_customer_code','customer_code',group_code));
   END IF;
   SELECT e.cohort_code INTO previous FROM public.enrollments e JOIN public.customers c USING(customer_id)
     JOIN public.programs p USING(program_id) WHERE p.code='PHO_CAP' AND c.customer_code=group_code;
   IF FOUND AND previous.cohort_code ~ '^K[0-9]+$' AND substring(previous.cohort_code FROM 2)::numeric>substring(highest FROM 2)::numeric THEN
     withheld := withheld || jsonb_build_array(group_code);
     issues := issues || jsonb_build_array(jsonb_build_object('severity','warning','code','PC_COHORT_ROW_MISSING','customer_code',group_code,'tab',previous.cohort_code,
       'message','Dòng khóa lớn nhất biến mất: giữ cohort/hồ sơ Phổ cập, cần đối soát.'));
     CONTINUE;
   END IF;
   IF group_value->'needs_review'='true'::jsonb THEN
     SELECT d INTO decision FROM jsonb_array_elements(coalesce(pc->'normalized'->'cohort_identity_decisions','[]')) d
       WHERE d->>'customer_code'=group_code AND d->'identity_group'=group_value->'identity_group' LIMIT 1;
     IF decision IS NULL OR public.lean_sync_cohort_decision_status(decision)->>'status' IS DISTINCT FROM 'approved' THEN
       skipped := skipped || jsonb_build_array(group_code);
       SELECT c.customer_id INTO customer_id FROM public.customers c WHERE c.customer_code=group_code;
       candidates := candidates || jsonb_build_array(jsonb_build_object('customer_id',customer_id,'customer_code',group_code,
         'spreadsheet_id',pc->'source'->>'spreadsheet_id',
         'identity_group',group_value->'identity_group','source_rows',group_value->'rows','observed_run_id',pc_run,
         'proposal_key',public.lean_sync_cohort_proposal_key(group_code,group_value->'identity_group')));
       issues := issues || jsonb_build_array(jsonb_build_object('severity','warning','code','COHORT_IDENTITY_REVIEW_REQUIRED','customer_code',group_code,
         'row_skipped',true,'message','Cùng mã ở nhiều khóa nhưng tên khác/thiếu: bỏ riêng khách, chờ xác nhận.'));
       CONTINUE;
     END IF;
   END IF;
   FOREACH field IN ARRAY ARRAY['full_name','phone_raw','email','zalo_ref_raw','acquisition_source_raw','owner_employee_id'] LOOP
     SELECT r->field INTO source_row FROM jsonb_array_elements(group_value->'rows') r WHERE nullif(btrim(r->>field),'') IS NOT NULL LIMIT 1;
     selected := jsonb_set(selected,ARRAY[field],coalesce(source_row,'null'));
   END LOOP;
   SELECT coalesce(jsonb_agg(jsonb_build_object('cohort_code',r->>'cohort_code','notes_raw',r->>'notes_raw')),'[]') INTO notes
     FROM jsonb_array_elements(group_value->'rows') r WHERE nullif(btrim(r->>'notes_raw'),'') IS NOT NULL;
   selected := selected || jsonb_build_object('cohort_notes',notes);
   canonical := canonical || jsonb_build_array(selected);
 END LOOP;
 -- Require the adapter to emit the same safe selection unless a decision became stale after its context read.
 IF NOT (skipped @> coalesce(pc->'normalized'->'skipped_customer_codes','[]')) THEN
   RAISE EXCEPTION 'Inconsistent skipped-customer contract' USING ERRCODE='23514';
 END IF;
 IF pc->'normalized'->'skipped_customer_codes' IS DISTINCT FROM vh->'normalized'->'skipped_customer_codes' THEN
   RAISE EXCEPTION 'Source exclusion lists differ' USING ERRCODE='23514';
 END IF;
 IF canonical IS DISTINCT FROM coalesce((SELECT jsonb_agg(c ORDER BY c->>'customer_code' COLLATE "C")
   FROM jsonb_array_elements(pc->'normalized'->'customers') c
   WHERE NOT(skipped ? (c->>'customer_code')) AND NOT(withheld ? (c->>'customer_code'))),'[]') THEN
   RAISE EXCEPTION 'Canonical PC profile does not match source precedence' USING ERRCODE='23514';
 END IF;
 pc := jsonb_set(pc,'{issues}',coalesce((SELECT jsonb_agg(i) FROM jsonb_array_elements(pc->'issues') i
   WHERE i->>'code' NOT IN ('COHORT_IDENTITY_REVIEW_REQUIRED','PC_COHORT_ROW_MISSING')),'[]'));
 pc := jsonb_set(pc,'{normalized,customers}',canonical);
 pc := jsonb_set(pc,'{normalized,skipped_customer_codes}',skipped);
 pc := jsonb_set(pc,'{normalized,withheld_pc_codes}',withheld);
 FOREACH field IN ARRAY ARRAY['customers','weekly_progress','stage_assessments','vh1_enrollments','name_pairs'] LOOP
   vh := jsonb_set(vh,ARRAY['normalized',field],coalesce((SELECT jsonb_agg(r) FROM jsonb_array_elements(vh->'normalized'->field) r
     WHERE NOT (skipped ? (r->>'customer_code'))),'[]'));
 END LOOP;
 -- Rebuild source name pairs after SQL's final decision check; withheld PC still preserves previous ownership through baseline.
 SELECT coalesce(jsonb_agg(jsonb_build_object('customer_code',coalesce(p->>'customer_code',v->>'customer_code'),
   'pc_name',p->'full_name','vh1_name',v->'full_name') ORDER BY coalesce(p->>'customer_code',v->>'customer_code')),'[]') INTO notes
   FROM jsonb_array_elements(canonical) p FULL JOIN jsonb_array_elements(vh->'normalized'->'customers') v ON p->>'customer_code'=v->>'customer_code';
 pc := jsonb_set(pc,'{normalized,name_pairs}',notes); vh := jsonb_set(vh,'{normalized,name_pairs}',notes);
 RETURN jsonb_build_object('pc',pc,'vh',vh,'issues',issues,'candidates',candidates,'skipped',skipped,'withheld',withheld,
   'merged', (SELECT count(*) FROM jsonb_array_elements(actual) g WHERE jsonb_array_length(g->'rows')>1 AND NOT(skipped ? (g->>'customer_code')) AND NOT(withheld ? (g->>'customer_code'))));
END;
$$;

REVOKE ALL ON FUNCTION public.lean_sync_pc_cell_text(jsonb),public.lean_sync_cohort_name_key(text),
 public.lean_sync_pc_raw_groups(jsonb),public.lean_sync_cohort_proposal_key(text,jsonb),
 public.lean_sync_cohort_decision_status(jsonb),public.lean_sync_cohort_valid_observations(),
 public.lean_sync_pc_notes(text,jsonb,text),public.lean_sync_prepare_pc_v2(jsonb,jsonb,uuid),
 public.lean_validate_cohort_identity_decision(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lean_validate_cohort_identity_decision(jsonb) TO luahoa_n8n_sync;

-- Updated exports; legacy v1 apply/recovery still uses the original rules.
CREATE OR REPLACE FUNCTION public.lean_sync_receipt(batch_key uuid) RETURNS jsonb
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
    'cohort_identity_candidates',coalesce((SELECT counts->'cohort_identity_candidates' FROM runs WHERE program_code='VH1'),'[]'::jsonb),
    'name_candidates', coalesce((SELECT counts->'name_candidates'
      FROM runs WHERE program_code = 'VH1'), '[]'::jsonb)) FROM runs;
$$;

CREATE OR REPLACE FUNCTION public.lean_get_sync_context(batch_key uuid DEFAULT NULL, customer_codes text[] DEFAULT NULL) RETURNS jsonb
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
    'cohort_identity_valid_observations',public.lean_sync_cohort_valid_observations(),
    'pc_enrollments',coalesce((SELECT jsonb_agg(jsonb_build_object('customer_code',c.customer_code,'cohort_code',e.cohort_code))
      FROM public.enrollments e JOIN public.customers c USING(customer_id) JOIN public.programs p USING(program_id)
      WHERE p.code='PHO_CAP' AND baseline->'pc_customer_codes' ? c.customer_code),'[]'),
    'latest_cohort_groups',coalesce((SELECT jsonb_agg(jsonb_build_object('customer_code',g->>'customer_code','identity_group',g->'identity_group'))
      FROM (SELECT r.raw_snapshot FROM public.sync_runs r JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id)
        WHERE p.code='PHO_CAP' AND r.raw_snapshot->'coverage'->'complete'='true'::jsonb ORDER BY r.started_at DESC,r.sync_run_id DESC LIMIT 1) recent,
      LATERAL jsonb_array_elements(coalesce(recent.raw_snapshot->'normalized'->'pc_cohort_groups','[]')) g),'[]'),
    'cohort_identity_candidates',coalesce((SELECT jsonb_agg(candidate ORDER BY candidate->>'customer_code') FROM (
      SELECT DISTINCT ON (candidate->>'customer_code') candidate FROM public.sync_runs r,
      LATERAL jsonb_array_elements(coalesce(r.counts->'cohort_identity_candidates','[]')) candidate
      WHERE r.status IN ('succeeded','no_change') ORDER BY candidate->>'customer_code',r.started_at DESC,r.sync_run_id DESC) latest),'[]'),
    'recovery',coalesce((SELECT jsonb_agg(jsonb_build_object('batch_key',r.request_key,
      'source_id',r.source_id,'status',r.status,'started_at',r.started_at,
      'lease_expires_at',r.started_at+interval '10 minutes') ORDER BY r.started_at)
      FROM public.sync_runs r WHERE r.status='running'),'[]'));
END;
$$;

-- Runtime regression found by dev integration checks: function-name qualification
-- cannot resolve DECLARE-local variables. Preserve 001/002 and repair only apply.
CREATE OR REPLACE FUNCTION public.lean_apply_sync_batch(batch_key uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
<<sync_apply>>
DECLARE mapping jsonb; pc jsonb; vh jsonb; baseline jsonb; issues jsonb; candidates jsonb := '[]';
  pc_program integer; vh_program integer; pc_stage integer; vh_stage integer; current_week integer;
  pair record; item jsonb; row_before public.customers%ROWTYPE; row_after public.customers%ROWTYPE;
  enrollment public.enrollments%ROWTYPE; source_owner boolean; protected_name boolean; old_stamp timestamptz;
  changed integer; customers_created integer:=0; customers_updated integer:=0; enrollments_created integer:=0;
  enrollments_updated integer:=0; weekly_updated integer:=0; assessments_updated integer:=0; total_changes integer;
  vh_run uuid; counts jsonb; outcome text; state text; prepared jsonb; cohort_candidates jsonb := '[]';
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
  IF mapping->>'version'='pc-vh1-v2' THEN
    prepared := public.lean_sync_prepare_pc_v2(pc,vh,batch_key);
    pc := prepared->'pc'; vh := prepared->'vh'; cohort_candidates := prepared->'candidates';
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
        notes=public.lean_sync_notes(public.lean_sync_notes(CASE WHEN mapping->>'version'='pc-vh1-v2' THEN
          public.lean_sync_pc_notes(c.notes,pair.pc_customer,(SELECT old.cohort_code FROM public.enrollments old WHERE old.customer_id=c.customer_id AND old.program_id=pc_program))
          ELSE public.lean_sync_notes(c.notes,'Phổ cập',pair.pc_customer->>'notes_raw') END,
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
          owner_employee_id=CASE WHEN mapping->>'version'='pc-vh1-v2' THEN coalesce(nullif(pair.pc_customer->>'owner_employee_id','')::uuid,owner_employee_id) WHEN pair.pc_customer ? 'owner_employee_id' THEN nullif(pair.pc_customer->>'owner_employee_id','')::uuid ELSE owner_employee_id END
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
  UPDATE public.sync_runs SET status=outcome,finished_at=clock_timestamp(),issues=sync_apply.issues,
    counts=CASE WHEN sync_run_id=vh_run THEN sync_apply.counts ELSE jsonb_build_object('batch_totals_in_vh1_receipt',true) END
    WHERE request_key=batch_key::text AND status='running';
  RETURN public.lean_sync_receipt(batch_key);
END;
$$;
