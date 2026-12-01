(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QbImport = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Reads a QuickBooks Desktop "Payroll Summary" report exported to CSV: one Hours / Rate / amount
  // column group per employee, with payroll items listed down the rows under section headings.

  // Report heading -> pay stub section. null = not printed on the employee's stub.
  const SECTION_BY_HEADING = {
    'gross pay': 'earnings',
    'deductions from gross pay': 'deductions',
    'taxes withheld': 'taxes',
    'additions to net pay': 'adjustments',
    'deductions from net pay': 'adjustments',
    'adjustments to net pay': 'adjustments',
    'employer taxes and contributions': null,
  };
  const IGNORED_ROWS = ['employee wages, taxes and adjustments', 'adjusted gross pay'];
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const EMPLOYER_ITEMS = new Set([
    'federal unemployment',
    'pa unemployment company',
    'medicare company',
    'social security company',
    'simple ira company',
    'qualified ot tracking',
  ]);

  function fail(message) {
    throw new Error(message);
  }

  function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    const src = text.replace(/^\uFEFF/, '');

    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (quoted) {
        if (ch === '"' && src[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') {
        row.push(cell);
        cell = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else cell += ch;
    }
    if (cell !== '' || row.length) {
      row.push(cell);
      rows.push(row);
    }
    return rows.map((r) => r.map((c) => c.trim()));
  }

  function isoDate(year, month, day) {
    const y = year < 100 ? 2000 + year : year;
    const date = new Date(Date.UTC(y, month - 1, day));
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
    return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // The amount column is headed with the report date: "20-Nov-26", "Nov 20, 26" or "11/20/2026".
  // A date range heading cannot give one pay date, so the file name (…YYYYMMDD…) is the fallback.
  function payDateFrom(heading, fileName) {
    let m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(heading);
    if (m) return isoDate(Number(m[3]), MONTHS.indexOf(m[2].toLowerCase()) + 1, Number(m[1]));
    m = /^([A-Za-z]{3}) (\d{1,2}), (\d{2}|\d{4})$/.exec(heading);
    if (m) return isoDate(Number(m[3]), MONTHS.indexOf(m[1].toLowerCase()) + 1, Number(m[2]));
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(heading);
    if (m) return isoDate(Number(m[3]), Number(m[1]), Number(m[2]));
    m = /(?:^|\D)(20\d{2})(\d{2})(\d{2})(?:\D|$)/.exec(fileName || '');
    if (m) return isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
    return '';
  }

  function parsePayrollSummary(csvText, fileName) {
    const rows = parseCsv(csvText).filter((r) => r.some((c) => c !== ''));
    const [names = [], heads = []] = rows;

    const groups = [];
    for (let c = 1; c + 2 < names.length; c++) {
      const isGroup =
        (heads[c] || '').toLowerCase() === 'hours' &&
        (heads[c + 1] || '').toLowerCase() === 'rate' &&
        names[c] !== '' &&
        names[c] === names[c + 1] &&
        names[c] === names[c + 2];
      if (!isGroup) continue;
      if (names[c].toLowerCase() !== 'total') groups.push({ name: names[c], col: c, heading: heads[c + 2], lines: [], netPay: null });
      c += 2;
    }
    if (groups.length === 0) {
      fail('It is not a QuickBooks Payroll Summary export: expected Hours, Rate and a date column for each employee.');
    }
    const seen = new Set();
    for (const g of groups) {
      if (seen.has(g.name)) fail(`Employee "${g.name}" appears more than once.`);
      seen.add(g.name);
    }

    const payDate = payDateFrom(groups[0].heading, fileName);
    if (!payDate) {
      fail(
        `The pay date could not be read from the column heading "${groups[0].heading}". ` +
          'Export the report for a single pay date, or put the date in the file name as YYYYMMDD.'
      );
    }

    const number = (value, label, name) => {
      const s = (value || '').replace(/,/g, '');
      if (s === '') return null;
      const n = Number(s);
      if (!Number.isFinite(n)) fail(`Row "${label}", ${name}: "${value}" is not a number.`);
      return n;
    };

    let section = null;
    for (const row of rows.slice(2)) {
      const label = row[0];
      const key = label.toLowerCase();
      if (!label) continue;

      const hasFigures = row.slice(1).some((c) => c !== '');
      if (!hasFigures) {
        if (IGNORED_ROWS.includes(key)) continue;
        if (key in SECTION_BY_HEADING) section = { heading: key, kind: SECTION_BY_HEADING[key] };
        else if (!section) fail(`Section "${label}" is not one this importer knows, so its lines cannot be placed on the stub.`);
        continue;
      }

      if (section && key === `total ${section.heading}`) {
        section = null;
        continue;
      }
      if (!section) {
        if (key === 'net pay') {
          for (const g of groups) g.netPay = number(row[g.col + 2], label, g.name);
          continue;
        }
        if (IGNORED_ROWS.includes(key)) continue;
        fail(`Row "${label}" is outside every section this importer knows, so it cannot be placed on the stub.`);
      }
      if (section.kind === null || key.startsWith('total ')) continue;

      for (const g of groups) {
        const qty = number(row[g.col], label, g.name);
        const rate = number(row[g.col + 1], label, g.name);
        const amount = number(row[g.col + 2], label, g.name) || 0;
        // The report lists every item for every employee; zero rows are items not on this paycheck.
        if (amount === 0 && qty === null) continue;
        g.lines.push({ section: section.kind, item: label, qty, rate, amount });
      }
    }

    const paid = groups.filter((g) => g.lines.length > 0 || g.netPay);
    return {
      ytd: 'none',
      employees: paid.map((g) => ({ id: g.name, name: g.name })),
      paychecks: paid.map((g) => ({
        id: `${g.name}|${payDate}`,
        employeeId: g.name,
        payDate,
        netPay: g.netPay,
        lines: g.lines,
      })),
    };
  }

  function cell(row, column) {
    return row && row.cells ? row.cells[column] : undefined;
  }

  function stringValue(value) {
    return value === null || value === undefined ? '' : String(value).trim();
  }

  function normalizedHeader(value) {
    return stringValue(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function findHeader(workbook, required) {
    const matches = [];
    for (const sheet of workbook.sheets || []) {
      for (const row of sheet.rows || []) {
        if (row.rowNumber > 30) break;
        const columns = new Map();
        for (const [column, value] of Object.entries(row.cells || {})) {
          const label = normalizedHeader(value);
          if (label) columns.set(label, column);
        }
        if (required.every((label) => columns.has(label))) matches.push({ sheet, row, columns });
      }
    }
    if (matches.length > 1) fail('The Excel workbook has more than one matching report table.');
    return matches[0] || null;
  }

  function nameAliases(value) {
    const parts = stringValue(value).split(',');
    let tokens;
    if (parts.length === 2) {
      tokens = [...parts[1].match(/[\p{L}\p{N}]+/gu) || [], ...parts[0].match(/[\p{L}\p{N}]+/gu) || []];
    } else {
      tokens = stringValue(value).match(/[\p{L}\p{N}]+/gu) || [];
    }
    tokens = tokens.map((token) => token.toLocaleLowerCase());
    if (!tokens.length) return [];
    const full = tokens.join(' ');
    const withoutMiddleInitials = tokens
      .filter((token, index) => !(index > 0 && index < tokens.length - 1 && [...token].length === 1))
      .join(' ');
    return [...new Set([full, withoutMiddleInitials])];
  }

  function excelDate(value, rowNumber) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value < 0 || value > 2958465) fail(`Payroll row ${rowNumber}: the date is invalid.`);
      const date = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000);
      if (Number.isNaN(date.getTime())) fail(`Payroll row ${rowNumber}: the date is invalid.`);
      return date.toISOString().slice(0, 10);
    }

    const source = stringValue(value);
    let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(source);
    if (match) {
      const date = isoDate(Number(match[1]), Number(match[2]), Number(match[3]));
      if (date) return date;
    }
    match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(source);
    if (match) {
      const date = isoDate(Number(match[3]), Number(match[1]), Number(match[2]));
      if (date) return date;
    }
    fail(`Payroll row ${rowNumber}: the date is not a recognized Excel date.`);
  }

  function reportNumber(value, label, rowNumber) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') {
      if (Number.isFinite(value)) return value;
      fail(`Payroll row ${rowNumber}: ${label} is not a number.`);
    }
    let source = stringValue(value).replace(/[$,]/g, '');
    if (/^\(.*\)$/.test(source)) source = `-${source.slice(1, -1)}`;
    const number = Number(source);
    if (!Number.isFinite(number)) fail(`Payroll row ${rowNumber}: ${label} is not a number.`);
    return number;
  }

  function sectionForItem(item) {
    const key = normalizedHeader(item);
    if (EMPLOYER_ITEMS.has(key) || key.endsWith(' company')) return null;
    if (
      key.includes('withholding') ||
      key.includes('unemployment employee') ||
      key.includes('medicare employee') ||
      key.includes('social security employee') ||
      key === 'local' ||
      key === 'lst'
    ) {
      return 'taxes';
    }
    if (key.includes('insurance') || key === 'simple ira employee') return 'deductions';
    if (key.includes('wage garnishment') || key.includes('child support') || key.includes('cash advance repayment')) {
      return 'adjustments';
    }
    if (
      key.startsWith('pw ') ||
      /\b(wage|wages|salary|overtime|bonus|vacation|blended rate|bereavement|holiday|commission|prevailing wage|carpenter|finisher|iron work|iron worker|laborer)\b/.test(
        key
      )
    ) {
      return 'earnings';
    }
    return undefined;
  }

  function catalogFor(workbook, payrollSheet) {
    const candidates = [];
    for (const sheet of workbook.sheets || []) {
      if (sheet === payrollSheet) continue;
      const values = [];
      let isSingleColumn = true;
      for (const row of sheet.rows || []) {
        const populated = Object.values(row.cells || {}).map(stringValue).filter(Boolean);
        if (populated.length > 1) isSingleColumn = false;
        if (populated.length === 1) values.push(populated[0]);
      }
      const items = [...new Set(values.filter((value) => !['group', 'item', 'payroll item'].includes(normalizedHeader(value))))];
      const recognizedItems = items.filter((item) => sectionForItem(item) !== undefined);
      if (isSingleColumn && items.length >= 5 && recognizedItems.length >= 5) {
        candidates.push(new Set(items));
      }
    }
    if (candidates.length !== 1) {
      fail('The payroll workbook needs one separate worksheet listing its payroll-item groups.');
    }
    return candidates[0];
  }

  function parsePayrollDetailWorkbook(workbook) {
    const header = findHeader(workbook, ['date', 'name', 'amount']);
    if (!header) return null;

    const columns = Object.fromEntries(
      ['date', 'name', 'amount'].map((key) => [key, header.columns.get(key)])
    );
    const groupCatalog = catalogFor(workbook, header.sheet);
    const groupColumnCounts = new Map();
    for (const row of header.sheet.rows) {
      if (row.rowNumber <= header.row.rowNumber) continue;
      for (const [column, value] of Object.entries(row.cells || {})) {
        if (typeof value === 'string' && groupCatalog.has(value.trim())) {
          groupColumnCounts.set(column, (groupColumnCounts.get(column) || 0) + 1);
        }
      }
    }
    const groupColumns = [...groupColumnCounts].sort((a, b) => b[1] - a[1]);
    if (groupColumns.length === 0 || (groupColumns[1] && groupColumns[0][1] === groupColumns[1][1])) {
      fail('The payroll-item group column could not be identified.');
    }
    const groupColumn = groupColumns[0][0];
    const sectionByItem = new Map();
    for (const item of groupCatalog) {
      const section = sectionForItem(item);
      if (section === undefined) fail(`Payroll item "${item}" is not mapped to a pay-stub section.`);
      sectionByItem.set(item, section);
    }

    const employees = new Map();
    const paychecks = new Map();
    let currentGroup = '';
    for (const row of header.sheet.rows) {
      if (row.rowNumber <= header.row.rowNumber) continue;
      const group = stringValue(cell(row, groupColumn));
      const employeeName = stringValue(cell(row, columns.name));
      if (!employeeName && groupCatalog.has(group)) {
        currentGroup = group;
        continue;
      }
      if (!employeeName || /^total\b/i.test(employeeName)) continue;

      const dateValue = cell(row, columns.date);
      if (dateValue === null || dateValue === undefined || dateValue === '') {
        fail(`Payroll row ${row.rowNumber}: an employee detail row has no date.`);
      }
      if (!currentGroup) fail(`Payroll row ${row.rowNumber}: the detail row is not under a recognized payroll-item group.`);

      const amount = reportNumber(cell(row, columns.amount), 'Amount', row.rowNumber);
      if (amount === null) fail(`Payroll row ${row.rowNumber}: an employee detail row has no Amount.`);
      const section = sectionByItem.get(currentGroup);
      if (section === null || amount === 0) continue;

      const aliases = nameAliases(employeeName);
      if (!aliases.length) fail(`Payroll row ${row.rowNumber}: the employee name is blank.`);
      const employeeId = aliases[0];
      const existing = employees.get(employeeId);
      if (!existing) employees.set(employeeId, { id: employeeId, name: employeeName });

      const payDate = excelDate(dateValue, row.rowNumber);
      const paycheckId = `${employeeId}|${payDate}`;
      let paycheck = paychecks.get(paycheckId);
      if (!paycheck) {
        paycheck = { id: paycheckId, employeeId, payDate, lines: new Map() };
        paychecks.set(paycheckId, paycheck);
      }
      const lineKey = `${section}\u0000${currentGroup}`;
      const cents = Math.round(amount * 100);
      paycheck.lines.set(lineKey, (paycheck.lines.get(lineKey) || 0) + cents);
    }

    if (paychecks.size === 0) fail('The payroll workbook has no employee pay lines to import.');
    return {
      ytd: 'computed',
      employees: [...employees.values()],
      paychecks: [...paychecks.values()].map((paycheck) => ({
        ...paycheck,
        lines: [...paycheck.lines].map(([key, amount]) => {
          const [section, item] = key.split('\u0000');
          return { section, item, qty: null, rate: null, amount: amount / 100 };
        }),
      })),
    };
  }

  function parseEmployeeInfoWorkbook(workbook) {
    const header = findHeader(workbook, ['employee first name', 'employee last name', 'home street address']);
    if (!header) return null;
    const col = (name) => header.columns.get(name);
    const cityColumn = col('home city');
    const stateColumn = col('home state');
    const zipColumn = col('home zip');
    const middleColumn = col('m i');
    const records = [];

    for (const row of header.sheet.rows) {
      if (row.rowNumber <= header.row.rowNumber) continue;
      const first = stringValue(cell(row, col('employee first name')));
      const last = stringValue(cell(row, col('employee last name')));
      if (!first && !last) continue;
      if (!first || !last) fail(`Employee-info row ${row.rowNumber} is missing a first or last name.`);
      const middle = middleColumn ? stringValue(cell(row, middleColumn)) : '';
      const name = [first, middle, last].filter(Boolean).join(' ');
      const street = stringValue(cell(row, col('home street address')));
      const city = cityColumn ? stringValue(cell(row, cityColumn)) : '';
      const state = stateColumn ? stringValue(cell(row, stateColumn)) : '';
      const zip = zipColumn ? stringValue(cell(row, zipColumn)) : '';
      const cityLine = [city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
      records.push({
        name,
        address: [street, cityLine].filter(Boolean).join('\n'),
        rowNumber: row.rowNumber,
      });
    }
    if (records.length === 0) fail('The employee-info workbook contains no employee records.');
    return { type: 'employee-info', records };
  }

  function parseSsnWorkbook(workbook) {
    const header = findHeader(workbook, ['employee', 'ss no']);
    if (!header) return null;
    const nameColumn = header.columns.get('employee');
    const ssnColumn = header.columns.get('ss no');
    const records = [];
    for (const row of header.sheet.rows) {
      if (row.rowNumber <= header.row.rowNumber) continue;
      const name = stringValue(cell(row, nameColumn));
      const ssn = stringValue(cell(row, ssnColumn));
      if (!name && !ssn) continue;
      if (!name || !ssn) fail(`SSN row ${row.rowNumber} is missing an employee name or SSN.`);
      records.push({ name, ssn, rowNumber: row.rowNumber });
    }
    if (records.length === 0) fail('The SSN workbook contains no employee records.');
    return { type: 'ssn', records };
  }

  function parseExcelSource(workbook) {
    const payroll = parsePayrollDetailWorkbook(workbook);
    if (payroll) return { type: 'payroll', data: payroll };
    const employeeInfo = parseEmployeeInfoWorkbook(workbook);
    if (employeeInfo) return employeeInfo;
    const ssn = parseSsnWorkbook(workbook);
    if (ssn) return ssn;
    fail('The Excel workbook is not a supported payroll, employee-info, or SSN report.');
  }

  function mergeEmployeeProfiles(data, profileSources) {
    const employees = data.employees.map((employee) => ({ ...employee }));
    for (const source of profileSources) {
      const byAlias = new Map();
      const usedRecords = new Set();
      for (const record of source.records) {
        for (const alias of nameAliases(record.name)) {
          if (!byAlias.has(alias)) byAlias.set(alias, []);
          byAlias.get(alias).push(record);
        }
      }

      for (const employee of employees) {
        let match = null;
        for (const alias of nameAliases(employee.name)) {
          const candidates = byAlias.get(alias) || [];
          if (candidates.length > 1) {
            fail(`The ${source.type} report has an ambiguous employee name at row ${candidates[0].rowNumber}.`);
          }
          if (candidates.length === 1) {
            match = candidates[0];
            break;
          }
        }
        if (!match) continue;
        if (usedRecords.has(match)) {
          fail(`The ${source.type} report has a name that matches more than one payroll employee.`);
        }
        usedRecords.add(match);

        const fields = source.type === 'employee-info' ? ['address'] : ['ssn'];
        for (const field of fields) {
          const value = stringValue(match[field]);
          if (!value) continue;
          if (employee[field] && employee[field] !== value) {
            fail(`The ${source.type} report conflicts with existing ${field} data.`);
          }
          employee[field] = value;
        }
      }
    }
    return { ...data, employees };
  }

  // Several exports (one per pay date) become one data set. A pay date loaded twice is kept once.
  function mergeImports(imports) {
    const employees = new Map();
    const paychecks = new Map();
    for (const data of imports) {
      for (const e of data.employees) employees.set(e.id, e);
      for (const p of data.paychecks) paychecks.set(p.id, p);
    }
    return { ytd: 'none', employees: [...employees.values()], paychecks: [...paychecks.values()] };
  }

  return {
    parsePayrollSummary,
    parseExcelSource,
    mergeEmployeeProfiles,
    mergeImports,
  };
});
