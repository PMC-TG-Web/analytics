import { defineGuide } from './defineGuide.ts';

export const payStubsGuide = defineGuide('pay-stubs', {
  updated: '2026-12-02',
  purpose: 'Review and print historical QuickBooks-style pay stubs. Access is limited to approved users with page permission.',
  steps: [
    { title: 'Import the archive once', body: 'Choose Import payroll files and select the payroll-detail workbook and, optionally, the address and SSN workbooks together. The saved archive is not overwritten by another import.' },
    { title: 'Find a check', body: 'Search for an employee, select a paycheck, and review or print its stub. The SSN is masked initially; uncheck the option to show the full SSN.' },
  ],
  data: [
    'The grouped payroll report supplies employee detail amounts. Totals and employer-only items are excluded.',
    'Address and SSN reports match by normalized employee name; unmatched fields remain blank and ambiguous matches are rejected.',
    'The archive is encrypted before it is saved in PostgreSQL. Full SSNs are retained when supplied.',
    'YTD sums only the dated history in the import; incomplete history produces incomplete YTD.',
  ],
  terms: [
    ['Current', 'The imported amount for the selected employee, item and date.'],
    ['YTD Amount', 'The sum of imported amounts for that item in the same year through the selected date.'],
    ['Net Pay', 'The sum of imported employee stub lines unless the source supplies a net figure.'],
  ],
  example: 'If two dated wage lines for the same employee are included, the later stub’s wage YTD includes both.',
  checks: [
    'Check the source workbooks if an employee address or SSN is missing; a name that cannot be matched is left blank.',
    'The source does not establish check number, pay period, historical payment method or deposit allocation.',
    'If the archive is unavailable, an administrator must check server diagnostics, database access and the payroll encryption key. Large archives must use the compressed encrypted format to stay within database-proxy limits.',
  ],
});
