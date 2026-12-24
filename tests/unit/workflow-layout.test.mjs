import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkflows } from '../../src/sync/build-workflows.mjs';
import { arrangeMainCanvas } from '../../src/sync/workflow-layout.mjs';

function logicWithoutLayout(workflow) {
  const value = structuredClone(workflow);
  for (const node of value.nodes) {
    delete node.position;
    if (node.type.endsWith('.stickyNote')) {
      delete node.parameters.width;
      delete node.parameters.height;
    }
  }
  return value;
}

function nodeBlock(node) {
  if (node.name.startsWith('PC.') || node.name.startsWith('VH1.') || node.name === '2. Source context') return 2;
  if (node.name === '23:00 Vietnam' || node.name === 'Manual preview / apply / recover') return 1;
  return Number(node.name[0]);
}

test('compact main canvas preserves every execution property and is idempotent', async () => {
  const { main } = await buildWorkflows();
  const before = logicWithoutLayout(main);
  const arranged = arrangeMainCanvas(main);
  assert.equal(arranged, main);
  assert.deepEqual(logicWithoutLayout(arranged), before);
  const once = structuredClone(arranged);
  arrangeMainCanvas(arranged);
  assert.deepEqual(arranged, once);
});

test('all executable nodes have separate icon/label footprints inside their block', async () => {
  const { main } = await buildWorkflows();
  arrangeMainCanvas(main);
  const blocks = new Map(main.nodes.filter(node => node.type.endsWith('.stickyNote')).map(node => [Number(node.name.at(-1)), node]));
  const nodes = main.nodes.filter(node => !node.type.endsWith('.stickyNote'));
  // Conservative static icon/label footprint. Native n8n rendering still needs
  // visual acceptance; long labels can wrap differently with browser font/zoom.
  const box = node => ({ left: node.position[0] - 60, top: node.position[1],
    right: node.position[0] + 140, bottom: node.position[1] + 160 });
  for (const node of nodes) {
    const blockNumber = node.name === '2. Source context' ? 1 : nodeBlock(node);
    const block = blocks.get(blockNumber); const area = box(node);
    assert.ok(block, `Block assigned for ${node.name}`);
    assert.ok(area.left >= block.position[0] && area.right <= block.position[0] + block.parameters.width,
      `Horizontal bounds: ${node.name}`);
    assert.ok(area.top >= block.position[1] + 130 && area.bottom <= block.position[1] + block.parameters.height,
      `Vertical bounds / heading clearance: ${node.name}`);
  }
  for (let index = 0; index < nodes.length; index++) {
    const a = box(nodes[index]);
    for (const other of nodes.slice(index + 1)) {
      const b = box(other);
      assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
        `Footprint overlap: ${nodes[index].name} / ${other.name}`);
    }
  }
  const right = Math.max(...blocks.values().map(block => block.position[0] + block.parameters.width));
  const bottom = Math.max(...blocks.values().map(block => block.position[1] + block.parameters.height));
  assert.ok(right >= 3600 && right <= 4200, `Canvas width ${right}`);
  assert.equal(bottom, 4900);
});

test('reader attempts occupy four ordered rows and unknown nodes fail before mutation', async () => {
  const { main } = await buildWorkflows();
  arrangeMainCanvas(main);
  const nodes = new Map(main.nodes.map(node => [node.name, node]));
  const rows = ['PC.1 Version before', 'PC.2 Version before', 'VH1.1 Version before', 'VH1.2 Version before']
    .map(name => nodes.get(name).position[1]);
  assert.deepEqual(rows, [960, 1320, 1680, 2040]);
  main.nodes.push({ id: 'fixture-only', name: '6. Future node needs a placement', type: 'n8n-nodes-base.code',
    position: [9999, 9999], parameters: { jsCode: 'return $input.all();' } });
  const before = structuredClone(main);
  assert.throws(() => arrangeMainCanvas(main), /no placement/u);
  assert.deepEqual(main, before);
});
