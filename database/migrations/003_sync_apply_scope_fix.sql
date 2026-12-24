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
  UPDATE public.sync_runs SET status=outcome,finished_at=clock_timestamp(),issues=sync_apply.issues,
    counts=CASE WHEN sync_run_id=vh_run THEN sync_apply.counts ELSE jsonb_build_object('batch_totals_in_vh1_receipt',true) END
    WHERE request_key=batch_key::text AND status='running';
  RETURN public.lean_sync_receipt(batch_key);
END;
$$;
