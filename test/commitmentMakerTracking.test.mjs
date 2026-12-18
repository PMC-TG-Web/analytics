import assert from 'node:assert/strict';
import test from 'node:test';
import { combineCommitmentMakerGroups, parseCommitmentMakerRows } from '../src/lib/procore/commitmentMaker.ts';
import { isProductionTrackingLine, TRACKING_BUDGET_CODE } from '../src/lib/procore/commitmentTracking.ts';
import { prepareTrackingCode } from '../src/lib/procore/commitmentTrackingSetup.ts';

test('workbook uses the unpriced Quantity column before combining, not Total Quantity or purchased items', () => {
  const rows = [
    ['Cost item', 'Budget Code', 'Quantity', 'UoM (Quantity)', 'Total Quantity', 'Unit Cost'],
    ['133 Sq Ft. - Slab', '*.*', '', 'Mixed'],
    ['Slab', '', '132.50', 'sq ft', '999', ''],
    ['Forms', '03-100-30-20', '40', 'sq ft', '40', '2'],
    ['Footings', '*.*', '', 'Mixed'],
    ['Length', '*.*', '1,203.26', 'ln ft', '5', '0'],
    ['Forms', '03-100-30-20', '50', 'sq ft', '50', '2'],
  ];
  const { groups, warnings } = parseCommitmentMakerRows(rows);
  assert.deepEqual(warnings, []);
  const [combined] = combineCommitmentMakerGroups(groups, groups.map(g => g.name), 'All work');
  assert.deepEqual(combined.lineItems.filter(isProductionTrackingLine).map(l => [l.quantity, l.uom]), [[132.5, 'sf'], [1203.26, 'lf']]);
  assert.equal(combined.lineItems[0].quantity, 90);
});

test('workbook title quantities stay with each scope after combining, including bare counts', () => {
  const titles = ['73.3 Sq Ft. Pit Leveler Bases (2 Each)', '1,200.25 Ln Ft. - Footings', '2 - CF5.5 Column Footings', '4 EA - Piers'];
  const { groups, warnings } = parseCommitmentMakerRows([
    ['Cost item', 'Budget Code', 'Quantity', 'UoM (Quantity)', 'Unit Cost'],
    ...titles.flatMap(title => [[title, '*.*', '', 'Mixed'], ['Labor', '03-300-20-10', 3, 'hours', 0]]),
  ]);
  assert.deepEqual(warnings, []);
  const [combined] = combineCommitmentMakerGroups(groups, titles, '100 SF - Combined');
  assert.deepEqual(combined.lineItems.filter(isProductionTrackingLine).map(l => [l.quantity, l.uom]),
    [[73.3, 'sf'], [1200.25, 'lf'], [2, 'ea'], [4, 'ea']]);
});

test('dimensions, invalid amounts, and scope identifiers do not generate quantities', () => {
  for (const title of ['11" Building Slab', 'WF3.5 Footings', '03-300-00-10', '0 SF', '-100 LF', '10,30 SF', '2 - 4 EA', '3 CY']) {
    const { groups, warnings } = parseCommitmentMakerRows([
      ['Cost item', 'Budget Code', 'Quantity', 'UoM (Quantity)', 'Unit Cost'],
      [title, '*.*', '', 'Mixed'], ['Labor', '03-300-20-10', 3, 'hours', 0],
    ]);
    assert.equal(groups[0].lineItems.some(isProductionTrackingLine), false, title);
    assert.match(warnings[0], /No production quantity/);
  }
});

function setup() {
  const written = [];
  const wbs = [];
  const costs = ['01', '01-300', '01-300-10'].map((path_code, i) =>
    ({ id: 100 + i, path_code, standard_cost_code_id: i + 1, status: 'active' }));
  const source = { id: 4, path_code: '01-300-10-90', name: 'Production Quantities', status: 'active', path_ids: [1, 2, 3, 4] };
  const other = { id: 11, code: 'O', status: 'active' };
  const io = {
    companyId: '21', projectId: '22', wbs: async () => wbs,
    read: async path => {
      if (path.endsWith('/segments')) return [{ id: 7, type: 'cost_code' }, { id: 8, type: 'line_item_type' }];
      if (path.endsWith('/lists')) return [{ id: 15, erp_integrated: true, segment_items_count: 1 }];
      if (path.includes('segment_item_list_id=15')) return [source];
      if (path.endsWith('/7/segment_items')) return costs;
      if (path.endsWith('/8/segment_items')) return [other];
      assert.fail(path);
    },
    post: async (path, body) => {
      written.push([path, body]);
      if (path.endsWith('/copy_subset_from_standard_list')) costs.push({ ...source, id: 9, standard_cost_code_id: 4 });
      else if (path.endsWith('/wbs_codes')) wbs.push({ id: 17, flat_code: TRACKING_BUDGET_CODE, status: 'active' });
      else assert.fail(path);
    },
  };
  return { written, wbs, io, costs, other, source };
}

test('setup copies only the verified company path, pairs Other, and reuses the confirmed project WBS', async () => {
  const { written, io } = setup();
  assert.equal((await prepareTrackingCode(io)).id, 17);
  assert.equal((await prepareTrackingCode(io)).id, 17);
  assert.deepEqual(written, [
    ['/rest/v1.0/cost_codes/copy_subset_from_standard_list', { project_id: 22, standard_cost_code_list_id: 15, standard_cost_code_ids: [1,2,3,4] }],
    ['/rest/v1.0/projects/22/work_breakdown_structure/wbs_codes', { description: 'Production Quantities', segment_items: [
      { segment_id: 7, segment_item_id: 9 }, { segment_id: 8, segment_item_id: 11 },
    ] }],
  ]);
});

test('conflicting project setup and incorrect company hierarchy never write', async () => {
  for (const change of [
    f => { f.wbs.push({ id: 32, flat_code: TRACKING_BUDGET_CODE, status: 'inactive' }); },
    f => { f.costs[0].standard_cost_code_id = 99; },
    f => { f.other.status = 'inactive'; },
    f => { f.source.name = 'Unrelated'; },
  ]) {
    const f = setup();
    change(f);
    await assert.rejects(prepareTrackingCode(f.io));
    assert.deepEqual(f.written, []);
  }
});

test('an uncertain copy is verified on the next setup with no duplicate copy', async () => {
  const { io, written } = setup();
  const original = io.post;
  await assert.rejects(prepareTrackingCode({ ...io, post: async (...args) => {
    await original(...args);
    throw new Error('connection lost');
  } }), /connection lost/);
  assert.equal(written.length, 1);
  assert.equal((await prepareTrackingCode(io)).id, 17);
  assert.equal(written.length, 2);
});
