-- New batches can use customer code as their sole identity key. Older snapshots retain their captured review policy.
CREATE OR REPLACE FUNCTION public.lean_sync_prepare_pc_v2(pc jsonb, vh jsonb, batch_key uuid) RETURNS jsonb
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
   IF pc#>>'{mapping,customer_identity_policy}' IS DISTINCT FROM 'code_only'
      AND group_value->'needs_review'='true'::jsonb THEN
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

CREATE OR REPLACE FUNCTION public.lean_sync_prepare_contact_v3(pc jsonb,vh jsonb,batch_key uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE source_rows jsonb:=public.lean_sync_contact_source_rows(pc,vh);observations jsonb;pair jsonb;decision jsonb;status jsonb;
 candidates jsonb:='[]';skipped jsonb:='[]';used jsonb:='[]';issues jsonb:='[]';code text;field text;pc_run uuid;
BEGIN
 -- Evidence comes from raw cells plus the database locked for this apply, never only the preview.
 IF (SELECT coalesce(jsonb_agg(r ORDER BY r->>'source_id',(r->>'source_sheet_id')::integer,(r->>'source_row')::integer,r->>'customer_code'),'[]')
  FROM jsonb_array_elements(coalesce(pc->'normalized'->'contact_source_rows','[]')||coalesce(vh->'normalized'->'contact_source_rows','[]')) r) IS DISTINCT FROM source_rows THEN
  RAISE EXCEPTION 'Contact source evidence differs from raw snapshot' USING ERRCODE='23514'; END IF;
 IF pc#>>'{mapping,customer_identity_policy}'='code_only' THEN
  RETURN jsonb_build_object('pc',pc,'vh',vh,'skipped',skipped,'candidates',candidates,
   'observations','[]'::jsonb,'used',used,'issues',issues);
 END IF;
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

