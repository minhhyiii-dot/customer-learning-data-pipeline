-- Align SQL with ECMAScript Unicode whitespace; no tables/columns or business data change.
CREATE FUNCTION public.lean_sync_contact_whitespace() RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
 SELECT U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
$$;

CREATE OR REPLACE FUNCTION public.lean_sync_contact_phone(value text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public AS $$
DECLARE key text:=translate(normalize(coalesce(value,''),NFC),public.lean_sync_contact_whitespace()||'().-','');
BEGIN
 IF key ~ '^(\+84|0084|84)[1-9][0-9]{8}$' THEN key:='0'||regexp_replace(key,'^(\+84|0084|84)',''); END IF;
 RETURN CASE WHEN key ~ '^\+?[0-9]{6,15}$' THEN key ELSE NULL END;
END;
$$;

CREATE OR REPLACE FUNCTION public.lean_sync_contact_email(value text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
 SELECT CASE WHEN k ~ '^[^@]+@[^@]+\.[^@]+$' AND translate(k,public.lean_sync_contact_whitespace(),'')=k THEN k ELSE NULL END
 FROM (SELECT lower(btrim(normalize(coalesce(value,''),NFC),public.lean_sync_contact_whitespace())) AS k) v;
$$;

CREATE FUNCTION public.lean_sync_contact_name(value text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
 SELECT nullif(lower(btrim(regexp_replace(translate(normalize(coalesce(value,''),NFC),public.lean_sync_contact_whitespace(),repeat(' ',length(public.lean_sync_contact_whitespace()))),' +',' ','g'))),'');
$$;

CREATE OR REPLACE FUNCTION public.lean_sync_contact_observe(source_rows jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
 WITH RECURSIVE records AS (
  SELECT r->>'customer_code' AS code,NULL::uuid AS customer_id,r->>'full_name' AS name,r->>'phone_raw' AS phone,r->>'email' AS email
   FROM jsonb_array_elements(source_rows) r
  UNION ALL SELECT customer_code,customer_id,full_name,phone_raw,email FROM public.customers
 ),people AS (
  SELECT code,max(customer_id::text)::uuid AS customer_id,coalesce(jsonb_agg(DISTINCT public.lean_sync_contact_name(name) COLLATE "C"
   ORDER BY public.lean_sync_contact_name(name) COLLATE "C") FILTER(WHERE public.lean_sync_contact_name(name) IS NOT NULL),'[]') AS name_keys,
   coalesce(jsonb_agg(DISTINCT public.lean_sync_contact_phone(phone) COLLATE "C" ORDER BY public.lean_sync_contact_phone(phone) COLLATE "C") FILTER(WHERE public.lean_sync_contact_phone(phone) IS NOT NULL),'[]') AS phone_keys,
   coalesce(jsonb_agg(DISTINCT public.lean_sync_contact_email(email) COLLATE "C" ORDER BY public.lean_sync_contact_email(email) COLLATE "C") FILTER(WHERE public.lean_sync_contact_email(email) IS NOT NULL),'[]') AS email_keys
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


REVOKE ALL ON FUNCTION public.lean_sync_contact_whitespace(),public.lean_sync_contact_name(text) FROM PUBLIC,luahoa_n8n_sync;
-- CREATE OR REPLACE preserves the restricted ACLs of the existing internal functions.
