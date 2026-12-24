/** Main-canvas presentation only. No names, parameters or execution paths change.
 * Rows progress down the canvas. Block 6 returns from right to left on its second
 * lane so the review path remains beside its upstream memory/recovery checks.
 * Coordinates leave room for node labels; this is static layout, not native UI QA.
 */
export function arrangeMainCanvas(workflow) {
  const placements = new Map([
    ['23:00 Vietnam', [120, 180]],
    ['Manual preview / apply / recover', [120, 420]],
    ['1. Request', [400, 300]],
    ['1. Recover existing request', [680, 300]],
    ['1. Existing receipt and recovery', [960, 180]],
    ['1. Classify immutable recovery', [1240, 180]],
    ['1. Existing captured request can resume', [1520, 180]],
    ['1. Uncaptured recovery can read source', [1800, 420]],
    ['1. Recovery reads name memory', [1800, 180]],
    ['1. Recovery memory guard', [2080, 180]],
    ['1. Recovery memory is valid', [2360, 180]],
    ['1. Preview skips registration', [960, 510]],
    ['1. Preview read only context', [1240, 510]],
    ['1. Register source pair', [1520, 510]],
    ['1. Registered running receipt', [2080, 510]],
    ['1. Read registered context', [2360, 510]],
    ['1. Read context failure', [3060, 510]],
    ['2. Source context', [2780, 300]],

    ['PC. Retry changed source once', [2220, 960]],
    ['PC. Complete source envelope', [2760, 1140]],
    ['VH1. Retry changed source once', [2220, 1680]],
    ['VH1. Complete source envelope', [2760, 1860]],

    ['3. Merge source envelopes', [100, 2700]],
    ['3. One batch envelope', [340, 2700]],
    ['4. Preview no memory writes', [680, 2690]],
    ['4. Read name memory Return All', [940, 2900]],
    ['4. Normalize and validate batch', [1200, 2690]],
    ['4. Memory unavailable blocks batch', [1200, 2900]],
    ['4. Preview final gate', [1460, 2690]],
    ['4. Preview result — no side effects', [1720, 2900]],
    ['5. Capture immutable envelopes', [2020, 2700]],
    ['5. Batch has no blocking issues', [2300, 2700]],
    ['5. Atomic apply captured batch', [2580, 2700]],
    ['5. Fail uncommitted batch', [2580, 2910]],
    ['5. Reconcile after database error', [2020, 3120]],
    ['5. Recovered receipt classification', [2300, 3120]],
    ['5. Receipt still running', [2580, 3120]],
    ['5. Fail only confirmed running receipt', [2860, 3120]],
    ['5. Commit status unknown', [3140, 3120]],

    ['6. Receipt report', [120, 3630]],
    ['6. Business receipt committed', [400, 3630]],
    ['6. Read latest review context', [680, 3630]],
    ['6. Read memory after commit', [960, 3630]],
    ['6. Plan canonical review inserts', [1240, 3630]],
    ['6. Canonical review memory valid', [1520, 3630]],
    ['6. New memory rows', [1800, 3630]],
    ['6. Emit new canonical rows', [2080, 3630]],
    ['6. Insert canonical memory rows', [2360, 3630]],
    ['6. Collapse memory inserts', [2640, 3630]],
    ['6. Recheck memory Return All', [2920, 3630]],
    ['6. Review recovery tasks', [3200, 3630]],
    ['6. Recovery task memory valid', [3480, 3630]],
    ['6. Source pair or attempt superseded', [3480, 4030]],
    ['6. Mark obsolete proposal stale', [3760, 3910]],
    ['6. Existing helper execution', [3200, 4030]],
    ['6. Query helper execution state', [2920, 3910]],
    ['6. Never resend uncertain approval', [2640, 3910]],
    ['6. New or approved pending helper', [2920, 4150]],
    ['6. Dispatch permitted', [2360, 4030]],
    ['6. Helper row input', [2080, 4030]],
    ['6. Pace review dispatch', [1800, 4030]],
    ['6. Dispatch each proposal independently', [1520, 4030]],
    ['6. Space review email starts', [1240, 4030]],
    ['6. Report post commit operational error', [1240, 4450]],
    ['6. Notify through shared workflow', [680, 4450]],
    ['6. Notification failure recorded', [400, 4660]],
  ]);
  const steps = [
    'Version before', 'Metadata', 'Read plan', 'Layout readable',
    'Grid values', 'Version after', 'Source envelope',
  ];
  for (const [source, firstRow] of [['PC', 960], ['VH1', 1680]]) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const row = firstRow + (attempt - 1) * 360;
      steps.forEach((step, index) => placements.set(`${source}.${attempt} ${step}`, [120 + index * 300, row]));
      placements.set(`${source}.${attempt} Layout error envelope`, [1320, row + 180]);
    }
  }
  const blocks = new Map([
    ['Block 1', { position: [0, 0], width: 4120, height: 740 }],
    ['Block 2', { position: [0, 800], width: 4120, height: 1660 }],
    ['Block 3', { position: [0, 2520], width: 560, height: 580 }],
    ['Block 4', { position: [600, 2520], width: 1320, height: 580 }],
    ['Block 5', { position: [1940, 2520], width: 2180, height: 860 }],
    ['Block 6', { position: [0, 3440], width: 4120, height: 1460 }],
  ]);
  // Validate before mutating: a future new/renamed node must receive a deliberate
  // placement rather than being silently left outside its labeled block.
  for (const node of workflow.nodes) {
    const positions = node.type.endsWith('.stickyNote') ? blocks : placements;
    if (!positions.has(node.name)) throw new Error(`Main canvas has no placement for ${node.name}`);
  }
  for (const node of workflow.nodes) {
    if (node.type.endsWith('.stickyNote')) {
      const block = blocks.get(node.name);
      node.position = [...block.position];
      node.parameters.width = block.width;
      node.parameters.height = block.height;
    } else node.position = [...placements.get(node.name)];
  }
  return workflow;
}
