/* Shared by Apps Script V8 and node:test. No network or account access. */
function LH_text_(v) { return String(v == null ? '' : v).normalize('NFC').trim(); }
function LH_name_(v) { return LH_text_(v).replace(/\s+/g, ' ').toLocaleLowerCase('vi'); }
function LH_email_(v) { return LH_text_(v).toLowerCase(); }
function LH_phone_(v) {
  let s = LH_text_(v).replace(/[\s().\-]/g, '');
  if (/^(?:\+84|0084|84)[1-9]\d{8}$/.test(s)) s = '0' + s.replace(/^(?:\+84|0084|84)/, '');
  return s;
}
function LH_cohort_(name) {
  const m = /^K(\d+)$/i.exec(LH_text_(name));
  if (!m || !Number.isSafeInteger(Number(m[1])) || Number(m[1]) < 1) throw Error('Tab không phải khóa K + số.');
  return 'K' + Number(m[1]);
}
function LH_profile_(row) { return {name:row[2] || '',phone:row[3] || '',email:row[4] || '',zalo:row[5] || ''}; }
function LH_eligible_(p) { return [p.name,p.phone,p.email,p.zalo].some(v => LH_text_(v)); }
function LH_candidates_(p, records) {
  const grouped = {};
  records.forEach(r => {
    const code = LH_text_(r.code).toUpperCase(); if (!code) return;
    const phone = !!LH_phone_(p.phone) && LH_phone_(p.phone) === LH_phone_(r.phone);
    const email = !!LH_email_(p.email) && LH_email_(p.email) === LH_email_(r.email);
    const name = !!LH_name_(p.name) && LH_name_(p.name) === LH_name_(r.name);
    if (!phone && !email && !name) return;
    const x = grouped[code] || (grouped[code] = {code,name:r.name,phone:r.phone,email:r.email,locations:[],phoneMatch:false,emailMatch:false,nameMatch:false});
    x.phoneMatch = x.phoneMatch || phone; x.emailMatch = x.emailMatch || email; x.nameMatch = x.nameMatch || name;
    if (r.location && x.locations.indexOf(r.location) < 0) x.locations.push(r.location);
  });
  return Object.values(grouped).sort((a,b) => (Number(b.phoneMatch)+Number(b.emailMatch))*10+Number(b.nameMatch) - ((Number(a.phoneMatch)+Number(a.emailMatch))*10+Number(a.nameMatch)) || a.code.localeCompare(b.code));
}
function LH_nextCode_(cohort, codes, counter) {
  const prefix = LH_cohort_(cohort), used = new Set(codes.map(c => LH_text_(c).toUpperCase()));
  let n = Number(counter) || 0;
  used.forEach(code => { const tail=code.slice(prefix.length); if(code.startsWith(prefix) && /^\d{3,}$/.test(tail)) n=Math.max(n,Number(tail)); });
  if(!Number.isSafeInteger(n)) throw Error('Bộ đếm không hợp lệ.');
  let code; do { n++; code=prefix+String(n).padStart(3,'0'); } while(used.has(code));
  return {code,sequence:n};
}
function LH_blankRow_(row, formulas) {
  return row.every((v,i) => i === 0 || ((v === '' || v == null || v === false) && !(formulas && formulas[i])));
}
function LH_sameTabDuplicates_(records) {
  const seen={}, out=[];
  records.forEach(r => {const key=r.sheetId+'|'+r.code;if(!r.code)return;if(seen[key])out.push({keep:seen[key],remove:r});else seen[key]=r;});
  return out;
}
function LH_pendingRequest_(rows, request) {
  const latest=new Map();rows.forEach(row=>latest.set(String(row[0]),row));
  return Array.from(latest.values()).reverse().find(x=>x[1]===request.kind&&Number(x[4])===request.sheetId&&Number(x[6])===request.row&&x[7]===request.fingerprint&&x[2]!=='DONE');
}
/* Store must be used under a document lock. reserve() is durable before write(). */
function LH_allocate_(store, request, choice) {
  if(request.status==='DONE') return {code:request.code,recovered:true};
  const row=store.readTarget(request), expected=request.fingerprint;
  const reservation=store.reservation(request.id);
  const code=reservation ? reservation.code : choice.code;
  if(row.code) {
    if(code && row.code===code && row.fingerprintWithoutCode===request.fingerprintWithoutCode) {
      store.finish(request,code); return {code,recovered:true};
    }
    throw Error('Dòng đã có mã hoặc đã thay đổi. Hãy mở lại menu.');
  }
  if(row.fingerprint!==expected) throw Error('Hồ sơ đã thay đổi trong lúc mở hộp thoại. Hãy mở lại menu.');
  let selected=reservation;
  if(!selected) selected=store.reserve(request,choice);
  store.write(request,selected.code);
  store.finish(request,selected.code);
  return {code:selected.code,recovered:!!reservation};
}
