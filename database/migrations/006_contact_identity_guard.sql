-- Contact quarantine for pc-vh1-v3. Existing tables/columns and v1/v2 semantics remain intact.
CREATE FUNCTION public.lean_sync_contact_phone(value text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public AS $$
DECLARE key text:=regexp_replace(normalize(coalesce(value,''),NFC),'[[:space:]().-]','','g');
BEGIN
 IF key ~ '^(\+84|0084|84)[1-9][0-9]{8}$' THEN key:='0'||regexp_replace(key,'^(\+84|0084|84)',''); END IF;
 RETURN CASE WHEN key ~ '^\+?[0-9]{6,15}$' THEN key ELSE NULL END;
END;
$$;

CREATE FUNCTION public.lean_sync_contact_email(value text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
 SELECT CASE WHEN k ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN k ELSE NULL END
 FROM (SELECT lower(btrim(normalize(coalesce(value,''),NFC))) AS k) v;
$$;

CREATE FUNCTION public.lean_sync_contact_source_rows(pc jsonb,vh jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE rows jsonb:='[]';sheet jsonb;block jsonb;entry record;cells jsonb;offset_column integer;row_number integer;code text;
BEGIN
 SELECT coalesce(jsonb_agg(jsonb_build_object('customer_code',r->'customer_code','full_name',r->'full_name',
  'phone_raw',r->'phone_raw','email',r->'email','source_id',pc->'source'->'source_id','spreadsheet_id',pc->'source'->'spreadsheet_id',
  'source_sheet_id',r->'source_sheet_id','source_row',r->'source_row','cohort_code',r->'cohort_code')),'[]') INTO rows
 FROM jsonb_array_elements(public.lean_sync_pc_raw_groups(pc)) g,jsonb_array_elements(g->'rows') r;
 FOR sheet IN SELECT value FROM jsonb_array_elements(coalesce(vh->'raw'->'grid'->'sheets','[]')) LOOP
  IF regexp_replace(lower(coalesce(sheet->'properties'->>'title','')),'[^a-z_]','','g') NOT IN ('danh_sach_goc','danhsachgoc') THEN CONTINUE; END IF;
  FOR block IN SELECT value FROM jsonb_array_elements(coalesce(sheet->'data','[]')) LOOP
   offset_column:=coalesce((block->>'startColumn')::integer,0);
   FOR entry IN SELECT value,ordinality FROM jsonb_array_elements(coalesce(block->'rowData','[]')) WITH ORDINALITY LOOP
    row_number:=coalesce((block->>'startRow')::integer,0)+entry.ordinality;
    IF row_number<17 OR row_number>1016 THEN CONTINUE; END IF;
    cells:=entry.value->'values';code:=upper(btrim(public.lean_sync_pc_cell_text(cells->(1-offset_column))));
    IF code IS NULL THEN CONTINUE; END IF;
    rows:=rows||jsonb_build_array(jsonb_build_object('customer_code',code,'full_name',public.lean_sync_pc_cell_text(cells->(3-offset_column)),
     'phone_raw',NULL,'email',NULL,'source_id',vh->'source'->'source_id','spreadsheet_id',vh->'source'->'spreadsheet_id',
     'source_sheet_id',sheet->'properties'->'sheetId','source_row',row_number,'cohort_code',NULL));
   END LOOP;
  END LOOP;
 END LOOP;
 RETURN coalesce((SELECT jsonb_agg(r ORDER BY r->>'source_id',(r->>'source_sheet_id')::integer,(r->>'source_row')::integer,r->>'customer_code') FROM jsonb_array_elements(rows) r),'[]');
END;
$$;

CREATE FUNCTION public.lean_sync_contact_observe(source_rows jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
 WITH RECURSIVE records AS (
  SELECT r->>'customer_code' AS code,NULL::uuid AS customer_id,r->>'full_name' AS name,r->>'phone_raw' AS phone,r->>'email' AS email
   FROM jsonb_array_elements(source_rows) r
  UNION ALL SELECT customer_code,customer_id,full_name,phone_raw,email FROM public.customers
 ),people AS (
  SELECT code,max(customer_id::text)::uuid AS customer_id,coalesce(jsonb_agg(DISTINCT public.lean_sync_cohort_name_key(name)
   ORDER BY public.lean_sync_cohort_name_key(name)) FILTER(WHERE public.lean_sync_cohort_name_key(name) IS NOT NULL),'[]') AS name_keys,
   coalesce(jsonb_agg(DISTINCT public.lean_sync_contact_phone(phone) ORDER BY public.lean_sync_contact_phone(phone)) FILTER(WHERE public.lean_sync_contact_phone(phone) IS NOT NULL),'[]') AS phone_keys,
   coalesce(jsonb_agg(DISTINCT public.lean_sync_contact_email(email) ORDER BY public.lean_sync_contact_email(email)) FILTER(WHERE public.lean_sync_contact_email(email) IS NOT NULL),'[]') AS email_keys
  FROM records WHERE code IS NOT NULL GROUP BY code
 ),contacts AS (
  SELECT DISTINCT code,c.kind,c.value FROM records CROSS JOIN LATERAL
   (VALUES('phone',public.lean_sync_contact_phone(phone)),('email',public.lean_sync_contact_email(email))) c(kind,value) WHERE c.value IS NOT NULL
 ),matches AS (
  SELECT a.code AS a,b.code AS b,a.kind,a.value FROM contacts a JOIN contacts b ON a.kind=b.kind AND a.value=b.value AND a.code COLLATE "C"<b.code COLLATE "C"
 ),links AS (SELECT DISTINCT a,b FROM matches),reach(root,node) AS (
  SELECT code,code FROM people
  UNION SELECT reach.root,CASE WHEN links.a=reach.node THEN links.b ELSE links.a END
   FROM reach JOIN links ON links.a=reach.node OR links.b=reach.node
 ),pairs AS (
  SELECT a,b,jsonb_agg(jsonb_build_object('kind',kind,'value',value) ORDER BY kind COLLATE "C",value COLLATE "C") AS shared FROM matches GROUP BY a,b
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object('customer_codes',jsonb_build_array(p.a,p.b),
  'group_codes',(SELECT jsonb_agg(node ORDER BY node COLLATE "C") FROM reach WHERE root=p.a),
  'contact_group',jsonb_build_object('members',(SELECT jsonb_agg(jsonb_build_object('customer_code',code,'customer_id',customer_id,'name_keys',name_keys,'phone_keys',phone_keys,'email_keys',email_keys) ORDER BY code COLLATE "C") FROM people WHERE code IN(p.a,p.b)),
   'contacts',shared),
  'source_rows',coalesce((SELECT jsonb_agg(r) FROM jsonb_array_elements(source_rows) r WHERE r->>'customer_code' IN(p.a,p.b)),'[]'),
  'database_rows',coalesce((SELECT jsonb_agg(jsonb_build_object('customer_code',customer_code,'customer_id',customer_id,'full_name',full_name,'phone_raw',phone_raw,'email',email) ORDER BY customer_code COLLATE "C") FROM public.customers WHERE customer_code IN(p.a,p.b)),'[]'))
  ORDER BY p.a COLLATE "C",p.b COLLATE "C"),'[]') FROM pairs p;
$$;

CREATE FUNCTION public.lean_sync_contact_shape(group_value jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
 SELECT jsonb_set(group_value,'{members}',coalesce((SELECT jsonb_agg(m-'customer_id' ORDER BY m->>'customer_code' COLLATE "C") FROM jsonb_array_elements(group_value->'members') m),'[]'));
$$;

CREATE FUNCTION public.lean_sync_contact_proposal_key(group_value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
 SELECT encode(sha256(convert_to(jsonb_build_array('contact_identity',group_value)::text,'UTF8')),'hex');
$$;

CREATE FUNCTION public.lean_sync_contact_latest_rows() RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
 WITH latest AS (
  SELECT r.request_key FROM public.sync_runs r JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id)
  WHERE p.code='PHO_CAP' AND r.mapping_version='pc-vh1-v3' AND r.raw_snapshot->'coverage'->'complete'='true'::jsonb
   AND r.raw_snapshot->'normalized' ? 'contact_identity_observations'
  ORDER BY r.started_at DESC,r.sync_run_id DESC LIMIT 1
 ) SELECT coalesce(jsonb_agg(row_value),'[]') FROM public.sync_runs r JOIN latest USING(request_key),
  LATERAL jsonb_array_elements(coalesce(r.raw_snapshot->'normalized'->'contact_source_rows','[]')) row_value;
$$;

CREATE FUNCTION public.lean_sync_contact_decision_status(proposal jsonb,current_observations jsonb DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE observed public.sync_runs%ROWTYPE;candidate jsonb;current_pair jsonb;later record;later_pair jsonb;member jsonb;actual_id uuid;
BEGIN
 IF proposal->>'review_type' IS DISTINCT FROM 'contact_identity' OR proposal->>'attempt_id' IS NULL
  OR proposal->>'observed_run_id' IS NULL OR coalesce(proposal->>'decision','approve') NOT IN('approve','reject') THEN
  RETURN jsonb_build_object('status','stale','reason','invalid_contact_proposal'); END IF;
 SELECT r.* INTO observed FROM public.sync_runs r JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id)
  WHERE r.sync_run_id=(proposal->>'observed_run_id')::uuid AND p.code='PHO_CAP' AND r.mapping_version='pc-vh1-v3' AND r.status IN('succeeded','no_change');
 IF NOT FOUND THEN RETURN jsonb_build_object('status','stale','reason','observation_not_committed'); END IF;
 SELECT value INTO candidate FROM jsonb_array_elements(coalesce(observed.counts->'contact_identity_candidates','[]'))
  WHERE value->>'proposal_key'=proposal->>'proposal_key';
 IF candidate IS NULL OR candidate->'contact_group' IS DISTINCT FROM proposal->'contact_group'
  OR candidate->'customer_codes' IS DISTINCT FROM proposal->'customer_codes'
  OR public.lean_sync_contact_proposal_key(proposal->'contact_group') IS DISTINCT FROM proposal->>'proposal_key' THEN
  RETURN jsonb_build_object('status','stale','reason','contact_evidence_not_observed'); END IF;
 FOR later IN SELECT r.raw_snapshot,r.counts FROM public.sync_runs r WHERE r.source_id=observed.source_id
  AND (r.started_at,r.sync_run_id)>(observed.started_at,observed.sync_run_id)
  AND r.raw_snapshot->'coverage'->'complete'='true'::jsonb AND r.raw_snapshot->'normalized' ? 'contact_identity_observations' LOOP
  SELECT value INTO later_pair FROM jsonb_array_elements(coalesce(later.counts->'contact_identity_observations',later.raw_snapshot->'normalized'->'contact_identity_observations','[]'))
   WHERE value->'customer_codes'=proposal->'customer_codes';
  IF later_pair IS NULL OR public.lean_sync_contact_shape(later_pair->'contact_group') IS DISTINCT FROM public.lean_sync_contact_shape(proposal->'contact_group') THEN
   RETURN jsonb_build_object('status','stale','reason','contact_changed_or_disappeared'); END IF;
 END LOOP;
 IF current_observations IS NULL THEN current_observations:=public.lean_sync_contact_observe(public.lean_sync_contact_latest_rows()); END IF;
 SELECT value INTO current_pair FROM jsonb_array_elements(current_observations) WHERE value->'customer_codes'=proposal->'customer_codes';
 IF current_pair IS NULL OR public.lean_sync_contact_shape(current_pair->'contact_group') IS DISTINCT FROM public.lean_sync_contact_shape(proposal->'contact_group') THEN
  RETURN jsonb_build_object('status','stale','reason','current_contact_changed'); END IF;
 FOR member IN SELECT value FROM jsonb_array_elements(proposal->'contact_group'->'members') LOOP
  SELECT customer_id INTO actual_id FROM public.customers WHERE customer_code=member->>'customer_code';
  IF actual_id IS DISTINCT FROM (member->>'customer_id')::uuid AND NOT (
   member->>'customer_id' IS NULL AND actual_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.sync_runs r,LATERAL jsonb_array_elements(coalesce(r.counts->'contact_identity_bindings','[]')) b
    WHERE r.status IN('succeeded','no_change') AND b->>'proposal_key'=proposal->>'proposal_key'
     AND b->>'observed_run_id'=proposal->>'observed_run_id' AND b->>'attempt_id'=proposal->>'attempt_id'
     AND b->>'customer_code'=member->>'customer_code' AND (b->>'customer_id')::uuid=actual_id)) THEN
   RETURN jsonb_build_object('status','stale','reason','customer_uuid_changed'); END IF;
 END LOOP;
 RETURN jsonb_build_object('status',CASE WHEN coalesce(proposal->>'decision','approve')='approve' THEN 'approved' ELSE 'rejected' END,
  'proposal_key',proposal->>'proposal_key','observed_run_id',proposal->>'observed_run_id','current_contact_group',current_pair->'contact_group');
END;
$$;

CREATE FUNCTION public.lean_validate_contact_identity_decision(proposal jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(721003,904117);
 IF EXISTS(SELECT 1 FROM public.sync_runs WHERE status='running') THEN RETURN jsonb_build_object('status','busy'); END IF;
 RETURN public.lean_sync_contact_decision_status(proposal);
END;
$$;

CREATE FUNCTION public.lean_sync_contact_valid_observations() RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE candidate jsonb;status jsonb;attempt text;observations jsonb:=public.lean_sync_contact_observe(public.lean_sync_contact_latest_rows());result jsonb:='[]';
BEGIN
 FOR candidate IN SELECT DISTINCT c FROM public.sync_runs r JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id),
  LATERAL jsonb_array_elements(coalesce(r.counts->'contact_identity_candidates','[]')) c
  WHERE p.code='PHO_CAP' AND r.status IN('succeeded','no_change') LOOP
  SELECT b->>'attempt_id' INTO attempt FROM public.sync_runs committed,
   LATERAL jsonb_array_elements(coalesce(committed.counts->'contact_identity_bindings','[]')) b
   WHERE committed.status IN('succeeded','no_change') AND b->>'proposal_key'=candidate->>'proposal_key'
    AND b->>'observed_run_id'=candidate->>'observed_run_id' ORDER BY committed.started_at DESC LIMIT 1;
  status:=public.lean_sync_contact_decision_status(candidate||jsonb_build_object('attempt_id',coalesce(attempt,'observation-check'),'decision','approve'),observations);
  IF status->>'status'='approved' THEN result:=result||jsonb_build_array(status); END IF;
 END LOOP;
 RETURN result;
END;
$$;

CREATE FUNCTION public.lean_sync_prepare_contact_v3(pc jsonb,vh jsonb,batch_key uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE source_rows jsonb:=public.lean_sync_contact_source_rows(pc,vh);observations jsonb;pair jsonb;decision jsonb;status jsonb;
 candidates jsonb:='[]';skipped jsonb:='[]';used jsonb:='[]';issues jsonb:='[]';code text;field text;pc_run uuid;
BEGIN
 -- Evidence comes from raw cells plus the database locked for this apply, never only the preview.
 IF (SELECT coalesce(jsonb_agg(r ORDER BY r->>'source_id',(r->>'source_sheet_id')::integer,(r->>'source_row')::integer,r->>'customer_code'),'[]')
  FROM jsonb_array_elements(coalesce(pc->'normalized'->'contact_source_rows','[]')||coalesce(vh->'normalized'->'contact_source_rows','[]')) r) IS DISTINCT FROM source_rows THEN
  RAISE EXCEPTION 'Contact source evidence differs from raw snapshot' USING ERRCODE='23514'; END IF;
 observations:=public.lean_sync_contact_observe(source_rows);
 SELECT sync_run_id INTO pc_run FROM public.sync_runs WHERE request_key=batch_key::text AND source_id=(pc->'source'->>'source_id')::uuid;
 FOR pair IN SELECT value FROM jsonb_array_elements(observations) LOOP
  decision:=NULL;
  FOR decision IN SELECT value FROM jsonb_array_elements(coalesce(pc->'normalized'->'contact_identity_decisions','[]'))
   WHERE value->'customer_codes'=pair->'customer_codes' LOOP
   status:=public.lean_sync_contact_decision_status(decision,observations);
   EXIT WHEN status->>'status'='approved' AND status->'current_contact_group'=pair->'contact_group';
   decision:=NULL;
  END LOOP;
  IF decision IS NOT NULL THEN used:=used||jsonb_build_array(decision);CONTINUE; END IF;
  FOR code IN SELECT jsonb_array_elements_text(pair->'group_codes') LOOP
   IF NOT(skipped ? code) THEN skipped:=skipped||jsonb_build_array(code); END IF;
  END LOOP;
  candidates:=candidates||jsonb_build_array(pair||jsonb_build_object('review_type','contact_identity',
   'customer_code',pair->'customer_codes'->>0,'proposal_key',public.lean_sync_contact_proposal_key(pair->'contact_group'),'observed_run_id',pc_run));
 END LOOP;
 SELECT coalesce(jsonb_agg(c ORDER BY c COLLATE "C"),'[]') INTO skipped FROM jsonb_array_elements_text(skipped) c;
 IF jsonb_array_length(skipped)>0 THEN issues:=jsonb_build_array(jsonb_build_object('severity','warning','code','CONTACT_IDENTITY_REVIEW_REQUIRED',
  'customer_codes',skipped,'row_skipped',true,'message','Khác mã nhưng trùng SĐT/email: giữ nguyên DB của nhóm, chờ email đối soát.')); END IF;
 FOREACH field IN ARRAY ARRAY['customers','weekly_progress','stage_assessments','vh1_enrollments','name_pairs'] LOOP
  pc:=jsonb_set(pc,ARRAY['normalized',field],coalesce((SELECT jsonb_agg(r) FROM jsonb_array_elements(coalesce(pc->'normalized'->field,'[]')) r WHERE NOT(skipped ? (r->>'customer_code'))),'[]'));
  vh:=jsonb_set(vh,ARRAY['normalized',field],coalesce((SELECT jsonb_agg(r) FROM jsonb_array_elements(coalesce(vh->'normalized'->field,'[]')) r WHERE NOT(skipped ? (r->>'customer_code'))),'[]'));
 END LOOP;
 pc:=jsonb_set(pc,'{normalized,contact_identity_decisions}',used);
 RETURN jsonb_build_object('pc',pc,'vh',vh,'skipped',skipped,'candidates',candidates,'observations',observations,'used',used,'issues',issues);
END;
$$;

REVOKE ALL ON FUNCTION public.lean_sync_contact_phone(text),public.lean_sync_contact_email(text),public.lean_sync_contact_source_rows(jsonb,jsonb),
 public.lean_sync_contact_observe(jsonb),public.lean_sync_contact_shape(jsonb),public.lean_sync_contact_proposal_key(jsonb),public.lean_sync_contact_latest_rows(),
 public.lean_sync_contact_decision_status(jsonb,jsonb),public.lean_validate_contact_identity_decision(jsonb),public.lean_sync_contact_valid_observations(),
 public.lean_sync_prepare_contact_v3(jsonb,jsonb,uuid) FROM PUBLIC,luahoa_n8n_sync;
GRANT EXECUTE ON FUNCTION public.lean_validate_contact_identity_decision(jsonb) TO luahoa_n8n_sync;

-- Existing exports extended only for v3; legacy branches retain their prior behavior.
CREATE OR REPLACE FUNCTION public.lean_sync_receipt(batch_key uuid) RETURNS jsonb
LANGUAGE sql SET search_path = pg_catalog, public AS $$
  WITH runs AS (
    SELECT r.*, p.code AS program_code FROM public.sync_runs r
      JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id)
      WHERE r.request_key = batch_key::text
  )
  SELECT (CASE WHEN bool_or(mapping_version='pc-vh1-v3') THEN jsonb_build_object('contact_identity_candidates',coalesce((SELECT counts->'contact_identity_candidates' FROM runs WHERE program_code='VH1'),'[]'::jsonb)) ELSE '{}'::jsonb END) || jsonb_build_object(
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
    'contact_customers',coalesce((SELECT jsonb_agg(jsonb_build_object('customer_id',customer_id,'customer_code',customer_code,'full_name',full_name,'phone_raw',phone_raw,'email',email) ORDER BY customer_code COLLATE "C") FROM public.customers),'[]'),
    'contact_identity_valid_observations',public.lean_sync_contact_valid_observations(),
    'contact_identity_candidates',coalesce((SELECT jsonb_agg(candidate) FROM (
      SELECT DISTINCT ON(candidate->>'proposal_key') candidate FROM public.sync_runs r JOIN public.sync_sources s USING(source_id) JOIN public.programs p USING(program_id),
       LATERAL jsonb_array_elements(coalesce(r.counts->'contact_identity_candidates','[]')) candidate
      WHERE p.code='PHO_CAP' AND r.status IN('succeeded','no_change') ORDER BY candidate->>'proposal_key',r.started_at DESC,r.sync_run_id DESC) pairs),'[]'),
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
        INSERT INTO public.enrollments(customer_id,program_id,current_stage_id,cohort_code,owner_employee_id)
          VALUES(row_after.customer_id,pc_program,pc_stage,nullif(btrim(pair.pc_customer->>'cohort_code'),''),
            nullif(pair.pc_customer->>'owner_employee_id','')::uuid) RETURNING * INTO enrollment;
        enrollments_created:=enrollments_created+1;
      ELSIF pair.pc_customer IS NOT NULL THEN
        old_stamp:=enrollment.updated_at;
        UPDATE public.enrollments SET cohort_code=coalesce(nullif(btrim(pair.pc_customer->>'cohort_code'),''),cohort_code),
          owner_employee_id=CASE WHEN mapping->>'version' IN ('pc-vh1-v2','pc-vh1-v3') THEN coalesce(nullif(pair.pc_customer->>'owner_employee_id','')::uuid,owner_employee_id) WHEN pair.pc_customer ? 'owner_employee_id' THEN nullif(pair.pc_customer->>'owner_employee_id','')::uuid ELSE owner_employee_id END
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
