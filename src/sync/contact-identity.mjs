/** Pure contact evidence and quarantine. No identity inference or source mutations. */
export function contactPhoneKey(value) {
  let key = String(value ?? '').normalize('NFC').trim().replace(/[\s().-]/gu, '');
  if (/^(?:\+84|0084|84)[1-9]\d{8}$/.test(key)) key = '0' + key.replace(/^(?:\+84|0084|84)/, '');
  return /^\+?\d{6,15}$/.test(key) ? key : null;
}

export function contactEmailKey(value) {
  const key = String(value ?? '').normalize('NFC').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(key) ? key : null;
}

function contactNameKey(value) {
  return String(value ?? '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('vi') || null;
}

export function contactStableJson(value) {
  if (Array.isArray(value)) return `[${value.map(contactStableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${contactStableJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** Pair-specific evidence, plus connected codes for keeping the whole unresolved group. */
export function contactObservations(sourceRows, databaseRows = []) {
  const people = new Map(), indexes = new Map(), databaseByCode = new Map(databaseRows.map(r => [r.customer_code, r]));
  const add = (row, database) => {
    const code = String(row.customer_code ?? '').trim().toUpperCase();
    if (!code) return;
    let person = people.get(code);
    if (!person) { person = { customer_code: code, customer_id: null, names: new Set(), phones: new Set(), emails: new Set(), rows: [] }; people.set(code, person); }
    if (database) person.customer_id = row.customer_id ?? null;
    const name = contactNameKey(row.full_name); if (name) person.names.add(name);
    if (!database) person.rows.push(row);
    for (const [kind, value] of [['phone', contactPhoneKey(row.phone_raw)], ['email', contactEmailKey(row.email)]]) {
      if (!value) continue;
      (kind === 'phone' ? person.phones : person.emails).add(value);
      const key = contactStableJson([kind, value]);
      if (!indexes.has(key)) indexes.set(key, { kind, value, codes: new Set() });
      indexes.get(key).codes.add(code);
    }
  };
  for (const row of databaseRows) add(row, true);
  for (const row of sourceRows) add(row, false);
  const pairs = new Map(), adjacent = new Map();
  for (const { kind, value, codes } of indexes.values()) {
    const sorted = [...codes].sort();
    for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) {
      const customer_codes = [sorted[i], sorted[j]], key = contactStableJson(customer_codes);
      if (!pairs.has(key)) pairs.set(key, { customer_codes, contacts: [] });
      pairs.get(key).contacts.push({ kind, value });
      for (const [a, b] of [[sorted[i], sorted[j]], [sorted[j], sorted[i]]]) {
        if (!adjacent.has(a)) adjacent.set(a, new Set()); adjacent.get(a).add(b);
      }
    }
  }
  const components = new Map();
  for (const code of adjacent.keys()) {
    if (components.has(code)) continue;
    const seen = new Set([code]), pending = [code];
    while (pending.length) for (const peer of adjacent.get(pending.pop()) ?? []) if (!seen.has(peer)) { seen.add(peer); pending.push(peer); }
    const group = [...seen].sort(); for (const member of group) components.set(member, group);
  }
  return [...pairs.values()].map(pair => ({
    customer_codes: pair.customer_codes, group_codes: components.get(pair.customer_codes[0]),
    contact_group: {
      members: pair.customer_codes.map(code => { const p = people.get(code); return { customer_code: code, customer_id: p.customer_id, name_keys: [...p.names].sort(), phone_keys: [...p.phones].sort(), email_keys: [...p.emails].sort() }; }),
      contacts: pair.contacts.sort((a, b) => a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
    },
    source_rows: pair.customer_codes.flatMap(code => people.get(code).rows),
    database_rows: pair.customer_codes.map(code => databaseByCode.get(code)).filter(Boolean),
  })).sort((a, b) => contactStableJson(a.customer_codes).localeCompare(contactStableJson(b.customer_codes)));
}

export function resolveContactIdentity(envelopes, context = {}) {
  const pc = envelopes.find(e => e.source?.program_code === 'PHO_CAP');
  if (pc?.mapping?.version !== 'pc-vh1-v3') return envelopes;
  const codeOnly = pc.mapping.customer_identity_policy === 'code_only';
  const observations = codeOnly ? [] : contactObservations(envelopes.flatMap(e => e.normalized.contact_source_rows ?? []),
    context.contact_customers ?? []);
  const approvals = (codeOnly ? [] : context.memory_rows ?? []).filter(r => r.entry_kind === 'contact_identity_proposal' && r.state === 'approved')
    .map(r => ({ ...JSON.parse(r.context_json || '{}'), memory_row_id: r.id }));
  const valid = context.contact_identity_valid_observations ?? [], used = [], blocked = new Set();
  for (const observation of observations) {
    const approval = approvals.find(p => valid.some(v => v.proposal_key === p.proposal_key && v.observed_run_id === p.observed_run_id &&
      contactStableJson(v.current_contact_group) === contactStableJson(observation.contact_group)));
    if (approval) used.push(approval); else for (const code of observation.group_codes) blocked.add(code);
  }
  const excluded = [...blocked].sort();
  return envelopes.map(envelope => {
    const payloadFields = ['customers', 'weekly_progress', 'stage_assessments', 'vh1_enrollments', 'name_pairs'];
    const normalized = { ...envelope.normalized, contact_identity_observations: observations,
      contact_prepared_payload: Object.fromEntries(payloadFields.map(field => [field, envelope.normalized[field] ?? []])),
      contact_identity_decisions: used, contact_skipped_customer_codes: excluded };
    for (const field of payloadFields) {
      normalized[field] = (normalized[field] ?? []).filter(row => !blocked.has(row.customer_code));
    }
    const issues = envelope.issues.filter(i => i.code !== 'CONTACT_IDENTITY_REVIEW_REQUIRED');
    if (envelope === pc && excluded.length) issues.push({ severity: 'warning', code: 'CONTACT_IDENTITY_REVIEW_REQUIRED',
      message: 'Khác mã nhưng trùng SĐT/email: giữ nguyên DB của nhóm và chờ đối soát.', customer_codes: excluded, row_skipped: true });
    return { ...envelope, normalized, issues };
  });
}
