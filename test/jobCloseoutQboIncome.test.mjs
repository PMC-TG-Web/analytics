import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProfitAndLoss } from '../scripts/lib/jobCloseoutQbo.mjs';

test('QBO income accounts beside the Income subsection count once and reconcile to net income', () => {
  const cols = (...values) => values.map(value => ({ value }));
  const transaction = amount => ({ ColData: cols('Invoice', '1', '2026-12-01', '', amount, '') });
  const section = (heading, rows) => ({ Header: { ColData: cols(heading) }, Rows: { Row: rows } });
  const wrapper = section('Ordinary Income/Expenses', [
    section('Income', [transaction('100.00')]), section('Equipment income', [transaction('23.00')]),
  ]);
  wrapper.Summary = { ColData: cols('Total for Income') };
  const net = { Summary: { ColData: cols('Net Income', '', '', '', '', '123.00') } };
  const report = { Header: { Customer: '8', Currency: 'USD', ReportBasis: 'Accrual' },
    Columns: { Column: ['txn_type', 'doc_num', 'tx_date', 'name', 'subt_nat_amount', 'rbal_nat_amount'].map(ColType => ({ ColType })) },
    Rows: { Row: [wrapper, net] } };
  assert.equal(parseProfitAndLoss(report, '8').sales, 12300);
  net.Summary.ColData.at(-1).value = '122.00';
  assert.throws(() => parseProfitAndLoss(report, '8'), /does not tie/);
  wrapper.Summary.ColData = cols('Unrecognized subtotal');
  assert.throws(() => parseProfitAndLoss(report, '8'), /Unrecognized QBO detail section/);
});
