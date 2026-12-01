(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Payroll = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Stub sections in QuickBooks print order. Every section counts toward net pay.
  const SECTIONS = [
    { key: 'earnings', title: 'Earnings and Hours', qtyRate: true },
    { key: 'deductions', title: 'Deductions From Gross', qtyRate: false },
    { key: 'taxes', title: 'Taxes', qtyRate: false },
    { key: 'adjustments', title: 'Adjustments to Net Pay', qtyRate: false },
  ];
  const SECTION_KEYS = SECTIONS.map((s) => s.key);
  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

  function fail(message) {
    throw new Error(message);
  }

  function text(value) {
    return value === null || value === undefined ? '' : String(value).trim();
  }

  function optionalNumber(value, label) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be a number.`);
    return value;
  }

  function toCents(value) {
    return value === null ? null : Math.round(value * 100);
  }

  function optionalDate(value, label) {
    const s = text(value);
    if (!s) return '';
    if (!ISO_DATE.test(s)) fail(`${label} must be a date written as YYYY-MM-DD.`);
    return s;
  }

  function normalizeData(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.employees) || !Array.isArray(raw.paychecks)) {
      fail('The file needs an "employees" list and a "paychecks" list.');
    }

    const employeeIds = new Set();
    const employees = raw.employees.map((e, i) => {
      const where = `Employee ${i + 1}`;
      const id = text(e && e.id);
      const name = text(e && e.name);
      if (!id) fail(`${where}: "id" is required.`);
      if (!name) fail(`${where}: "name" is required.`);
      if (employeeIds.has(id)) fail(`${where}: id "${id}" is used more than once.`);
      employeeIds.add(id);
      return { id, name, address: text(e.address), ssn: text(e.ssn) };
    });
    employees.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));

    const paycheckIds = new Set();
    const paychecks = raw.paychecks.map((p, i) => {
      const checkNumber = text(p && p.checkNumber);
      const where = `Paycheck ${i + 1}${checkNumber ? ` (check ${checkNumber})` : ''}`;
      const employeeId = text(p && p.employeeId);
      if (!employeeIds.has(employeeId)) fail(`${where}: employeeId "${employeeId}" is not in the employees list.`);
      const payDate = optionalDate(p.payDate, `${where}: "payDate"`);
      if (!payDate) fail(`${where}: "payDate" is required.`);
      if (!Array.isArray(p.lines)) fail(`${where}: "lines" must be a list.`);

      const id = text(p.id) || `paycheck-${i + 1}`;
      if (paycheckIds.has(id)) fail(`${where}: id "${id}" is used more than once.`);
      paycheckIds.add(id);

      const lines = p.lines.map((line, j) => {
        const at = `${where}, line ${j + 1}`;
        const section = text(line && line.section);
        const item = text(line && line.item);
        if (!SECTION_KEYS.includes(section)) {
          fail(`${at}: "section" must be one of ${SECTION_KEYS.join(', ')}.`);
        }
        if (!item) fail(`${at}: "item" is required.`);
        return {
          section,
          item,
          qty: optionalNumber(line.qty, `${at}: "qty"`),
          rate: optionalNumber(line.rate, `${at}: "rate"`),
          amount: toCents(optionalNumber(line.amount, `${at}: "amount"`)),
          ytd: toCents(optionalNumber(line.ytd, `${at}: "ytd"`)),
        };
      });
      const directDeposits = p.directDeposits === undefined ? [] : p.directDeposits;
      if (!Array.isArray(directDeposits)) fail(`${where}: "directDeposits" must be a list.`);
      const deposits = directDeposits.map((deposit, j) => {
        const at = `${where}, direct deposit ${j + 1}`;
        const accountLabel = text(deposit && deposit.accountLabel);
        if (!accountLabel) fail(`${at}: "accountLabel" is required.`);
        const amount = optionalNumber(deposit && deposit.amount, `${at}: "amount"`);
        if (amount === null) fail(`${at}: "amount" is required.`);
        return { accountLabel, amount: toCents(amount) };
      });

      return {
        id,
        index: i,
        employeeId,
        checkNumber,
        payDate,
        periodStart: optionalDate(p.periodStart, `${where}: "periodStart"`),
        periodEnd: optionalDate(p.periodEnd, `${where}: "periodEnd"`),
        paymentMethod: text(p.paymentMethod),
        directDeposits: deposits,
        memo: text(p.memo),
        netPay: toCents(optionalNumber(p.netPay, `${where}: "netPay"`)),
        lines,
      };
    });

    return {
      sample: raw.sample === true,
      // 'none' means the export carries no year-to-date history, so YTD is left blank, not guessed.
      ytd: raw.ytd === 'none' ? 'none' : 'computed',
      company: { name: text(raw.company && raw.company.name), address: text(raw.company && raw.company.address) },
      employees,
      paychecks,
    };
  }

  function compareChecks(a, b) {
    return (
      a.payDate.localeCompare(b.payDate) ||
      a.checkNumber.localeCompare(b.checkNumber, 'en', { numeric: true }) ||
      a.index - b.index
    );
  }

  // Oldest first.
  function paychecksFor(data, employeeId) {
    return data.paychecks.filter((p) => p.employeeId === employeeId).sort(compareChecks);
  }

  function linesTotal(check) {
    return check.lines.reduce((sum, line) => sum + (line.amount || 0), 0);
  }

  function netCents(check) {
    return check.netPay !== null ? check.netPay : linesTotal(check);
  }

  function buildStub(data, paycheckId) {
    const check = data.paychecks.find((p) => p.id === paycheckId);
    if (!check) return null;
    const employee = data.employees.find((e) => e.id === check.employeeId);

    const year = check.payDate.slice(0, 4);
    const yearChecks = paychecksFor(data, check.employeeId).filter((p) => p.payDate.slice(0, 4) === year);
    const throughThisCheck = yearChecks.slice(0, yearChecks.indexOf(check) + 1);

    // Year-to-date per section and item, summed from every check in the year up to this one.
    const computedYtd = new Map();
    for (const p of data.ytd === 'none' ? [] : throughThisCheck) {
      for (const line of p.lines) {
        const key = `${line.section}\u0000${line.item}`;
        computedYtd.set(key, (computedYtd.get(key) || 0) + (line.amount || 0));
      }
    }

    const sections = [];
    let netCurrent = 0;
    let netYtd = 0;
    let ytdKnown = true;

    for (const def of SECTIONS) {
      const rows = new Map();
      for (const line of check.lines) {
        if (line.section !== def.key) continue;
        let row = rows.get(line.item);
        if (!row) {
          row = { item: line.item, qty: null, rate: line.rate, mixedRate: false, current: null, ytd: null };
          rows.set(line.item, row);
        }
        if (line.qty !== null) row.qty = (row.qty || 0) + line.qty;
        if (line.rate !== row.rate) row.mixedRate = true;
        if (line.amount !== null) row.current = (row.current || 0) + line.amount;
        if (line.ytd !== null) row.ytd = line.ytd;
      }

      for (const row of rows.values()) {
        if (row.mixedRate) row.rate = null;
        delete row.mixedRate;
        if (row.ytd === null && data.ytd !== 'none') row.ytd = computedYtd.get(`${def.key}\u0000${row.item}`) || 0;
      }

      // Items paid earlier this year but not on this check still print with a YTD amount.
      for (const [key, ytd] of computedYtd) {
        const [section, item] = key.split('\u0000');
        if (section !== def.key || rows.has(item) || ytd === 0) continue;
        rows.set(item, { item, qty: null, rate: null, current: null, ytd });
      }

      if (rows.size === 0) continue;
      const list = [...rows.values()];
      const current = list.reduce((sum, r) => sum + (r.current || 0), 0);
      const sectionYtdKnown = list.every((r) => r.ytd !== null);
      const ytd = sectionYtdKnown ? list.reduce((sum, r) => sum + r.ytd, 0) : null;
      const hasQty = list.some((r) => r.qty !== null);
      netCurrent += current;
      netYtd += ytd || 0;
      ytdKnown = ytdKnown && sectionYtdKnown;

      sections.push({
        key: def.key,
        title: def.title,
        qtyRate: def.qtyRate,
        rows: list,
        subtotal:
          list.length > 1
            ? { qty: def.qtyRate && hasQty ? list.reduce((sum, r) => sum + (r.qty || 0), 0) : null, current, ytd }
            : null,
      });
    }

    const imported = check.netPay;
    return {
      check,
      employee,
      sections,
      net: { current: imported !== null ? imported : netCurrent, ytd: ytdKnown ? netYtd : null },
      ytdKnown,
      mismatch: imported !== null && imported !== netCurrent ? { imported, lines: netCurrent } : null,
    };
  }

  function searchEmployees(data, query) {
    const q = text(query).toLowerCase();
    if (!q) return data.employees;
    const digits = q.replace(/\D/g, '');
    const digitsOnly = digits.length > 0 && /^[\d\s-]+$/.test(q);
    return data.employees.filter((e) =>
      digitsOnly ? e.ssn.replace(/\D/g, '').includes(digits) : e.name.toLowerCase().includes(q)
    );
  }

  function formatMoney(cents) {
    if (cents === null || cents === undefined) return '';
    const abs = Math.abs(cents);
    const whole = Math.floor(abs / 100).toLocaleString('en-US');
    const frac = String(abs % 100).padStart(2, '0');
    return `${cents < 0 ? '-' : ''}${whole}.${frac}`;
  }

  function formatQty(qty) {
    if (qty === null || qty === undefined) return '';
    return qty.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  function formatRate(rate) {
    if (rate === null || rate === undefined) return '';
    return rate.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  }

  function formatDate(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    return `${m}/${d}/${y}`;
  }

  function maskSsn(ssn) {
    const digits = text(ssn).replace(/\D/g, '');
    return digits.length >= 4 ? `***-**-${digits.slice(-4)}` : text(ssn);
  }

  function maskAccountLabel(value) {
    return text(value).replace(/\d(?:[\s-]*\d){4,}/g, (match) => {
      const digits = match.replace(/\D/g, '');
      return `****${digits.slice(-4)}`;
    });
  }

  return {
    SECTIONS,
    normalizeData,
    paychecksFor,
    netCents,
    buildStub,
    searchEmployees,
    formatMoney,
    formatQty,
    formatRate,
    formatDate,
    maskSsn,
    maskAccountLabel,
  };
});
