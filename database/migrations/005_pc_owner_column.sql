-- New captures explicitly select owner column L (zero-based 11).
-- Historical captures without this mapping field continue to read K (10).
-- No core tables, data or public routine signatures change.
CREATE OR REPLACE FUNCTION public.lean_sync_pc_raw_groups(snapshot jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE sheet jsonb; block jsonb; row_entry record; cells jsonb; rows jsonb := '[]'; title text;
 sheet_id integer; row_number integer; offset_column integer; source_code text;
 owner_column integer := coalesce((snapshot->'mapping'->>'pc_owner_column_index')::integer,10);
BEGIN
 IF owner_column NOT IN (10,11) THEN RAISE EXCEPTION 'Unsupported Phocap owner column'; END IF;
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
           WHERE public.lean_sync_cohort_name_key(a.key)=public.lean_sync_cohort_name_key(public.lean_sync_pc_cell_text(cells->(owner_column-offset_column))) LIMIT 1),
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

REVOKE ALL ON FUNCTION public.lean_sync_pc_raw_groups(jsonb) FROM PUBLIC, luahoa_n8n_sync;
