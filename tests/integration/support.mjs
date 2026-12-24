/** Insert synthetic source registry rows inside the caller's rollback transaction. */
export async function registerSources(db,sources){
 for(const s of sources)await db.query(`INSERT INTO public.sync_sources(source_id,name,spreadsheet_id,program_id,layout_version)
   SELECT $1,$2,$3,program_id,$4 FROM public.programs WHERE code=$5 ON CONFLICT(source_id) DO NOTHING`,[s.source_id,'Fixture '+s.program_code,s.spreadsheet_id,s.layout_version,s.program_code]);
}
