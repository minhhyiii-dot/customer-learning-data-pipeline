import test from 'node:test';
import assert from 'node:assert/strict';
import { persistedDecisionReport, notificationDecision } from '../../src/sync/runtime-code.mjs';

const batchKey = 'fixture-name-review-batch';
const executionId = 'fixture-name-review-execution';
const original = {
  id: 37,
  decision_state: 'approved_pending_apply',
  claim: { proposal: { customer_code: 'K21001', proposal_key: 'fixture-proposal' } },
};

for (const decision of ['approve', 'reject']) {
  test(`zero-row ${decision} reports an unrecorded decision instead of success`, () => {
    const input = { ...original, decision, stored: false,
      decision_state: decision === 'approve' ? 'approved_pending_apply' : 'rejected' };
    const result = persistedDecisionReport(input, batchKey, executionId);
    assert.equal(result.status, 'name_decision_not_recorded');
    assert.equal(result.batch_key, batchKey);
    assert.equal(result.execution_id, executionId);
    assert.equal(result.id, original.id);
    assert.equal(result.claim.proposal.proposal_key, 'fixture-proposal');
    assert.equal(result.decision_state, input.decision_state);
    assert.equal(result.stored, false);
    assert.equal(result.issues.length, 1);
    assert.equal(result.issues[0].code, 'approval_decision_not_recorded');
    assert.equal(result.issues[0].severity, 'blocking');
    assert.match(result.issues[0].message, /có thể không còn hiệu lực hoặc đã thay đổi/u);
    assert.match(result.issues[0].message, /quyết định chưa được ghi nhận, tên chưa được đổi/u);
    assert.equal(notificationDecision([], batchKey, { emails_enabled: true }, result.issues), 'create');
    assert.deepEqual(input, { ...original, decision, stored: false, decision_state: input.decision_state });
  });
}

test('missing persistence evidence fails closed', () => {
  const result = persistedDecisionReport({ ...original, decision: 'reject' }, batchKey, 42);
  assert.equal(result.status, 'name_decision_not_recorded');
  assert.equal(result.execution_id, '42');
  assert.equal(result.issues[0].code, 'approval_decision_not_recorded');
});

test('a recorded rejection reports success without an error email', () => {
  const result = persistedDecisionReport({ ...original, decision: 'reject', stored: true,
    decision_state: 'rejected' }, batchKey, executionId);
  assert.equal(result.status, 'rejected');
  assert.deepEqual(result.issues, []);
  assert.equal(notificationDecision([], batchKey, { emails_enabled: true }, result.issues), 'skip');
});

test('a recorded approval remains pending until guarded database apply', () => {
  const result = persistedDecisionReport({ ...original, decision: 'approve', stored: true }, batchKey, executionId);
  assert.equal(result.status, 'approved_pending_apply');
  assert.deepEqual(result.issues, []);
  assert.equal(result.stored, true);
});

test('an unknown recorded response remains a reconciliation issue', () => {
  const result = persistedDecisionReport({ ...original, decision: 'unknown', stored: true,
    decision_state: 'delivery_unknown', decision_issue: {
      code: 'approval_response_unknown', message: 'Fixture invalid response password=not-a-real-secret',
    } }, batchKey, executionId);
  assert.equal(result.status, 'helper_requires_reconciliation');
  assert.equal(result.issues[0].code, 'approval_response_unknown');
  assert.equal(result.issues[0].severity, 'blocking');
  assert.match(result.issues[0].message, /password=\[redacted\]/u);
  assert.doesNotMatch(result.issues[0].message, /not-a-real-secret/u);
});

test('unknown response without a diagnostic still creates a useful issue', () => {
  const result = persistedDecisionReport({ ...original, decision: 'unknown', stored: true }, batchKey, executionId);
  assert.equal(result.status, 'helper_requires_reconciliation');
  assert.equal(result.issues[0].code, 'approval_response_unknown');
  assert.match(result.issues[0].message, /tên chưa được đổi/u);
});
