(function () {
  'use strict';

  const P = window.Payroll;
  const $ = (id) => document.getElementById(id);

  const state = {
    data: null,
    sourceName: '',
    employeeId: null,
    paycheckId: null,
    query: '',
    year: 'all',
    maskSsn: true,
  };

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'className') node.className = value;
      else if (key in node && typeof value !== 'string') node[key] = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children) {
      if (child !== null && child !== undefined && child !== '') node.append(child);
    }
    return node;
  }

  function plural(n, word) {
    return `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
  }

  function addressLines(value) {
    return String(value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  // Paychecks for the selected employee, newest first, limited to the chosen year.
  function visibleChecks() {
    if (!state.data || !state.employeeId) return [];
    const all = P.paychecksFor(state.data, state.employeeId).reverse();
    return state.year === 'all' ? all : all.filter((p) => p.payDate.startsWith(state.year));
  }

  // One tab stop per list: the current row, or the first row when the current one is not listed.
  function setCurrent(list, id) {
    const buttons = [...list.querySelectorAll('button')];
    const current = buttons.find((button) => button.dataset.id === id);
    for (const button of buttons) {
      if (button === current) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
      button.tabIndex = button === (current || buttons[0]) ? 0 : -1;
    }
  }

  function renderHeader() {
    const { data } = state;
    const hasSsn = Boolean(data && data.employees.some((e) => e.ssn));
    const prompt = hasSsn ? 'name or SSN' : 'name';
    $('employee-search').placeholder = `Find by ${prompt}`;
    $('employee-search-label').textContent = `Find an employee by ${prompt}`;
    $('company').textContent = data ? data.company.name : '';
    $('source').textContent = !data ? '' : data.sample ? 'Sample data' : state.sourceName;
    $('source').classList.toggle('is-sample', Boolean(data && data.sample));
  }

  function renderEmployees() {
    const list = $('employee-list');
    const empty = $('employee-empty');
    list.replaceChildren();

    if (!state.data) {
      $('employee-count').textContent = '';
      empty.textContent = 'No payroll archive is saved. Choose Import payroll files to create one.';
      empty.hidden = false;
      return;
    }

    const matches = P.searchEmployees(state.data, state.query);
    $('employee-count').textContent = state.query
      ? `${matches.length} of ${state.data.employees.length}`
      : plural(state.data.employees.length, 'employee');

    for (const employee of matches) {
      list.append(
        el('li', null, el('button', { type: 'button', className: 'row', 'data-id': employee.id, title: employee.name }, employee.name))
      );
    }
    setCurrent(list, state.employeeId);

    empty.hidden = matches.length > 0;
    if (matches.length === 0) {
      const how = state.data.employees.some((e) => e.ssn) ? 'part of a name or by SSN digits' : 'part of a name';
      empty.textContent = state.data.employees.length
        ? `No employee matches “${state.query}”. Search by ${how}.`
        : 'This file has no employees.';
    }
  }

  function renderYears() {
    const select = $('year-filter');
    const years = state.employeeId
      ? [...new Set(P.paychecksFor(state.data, state.employeeId).map((p) => p.payDate.slice(0, 4)))].sort().reverse()
      : [];
    select.replaceChildren(
      el('option', { value: 'all' }, 'All years'),
      ...years.map((y) => el('option', { value: y }, y))
    );
    select.value = state.year;
    select.disabled = years.length === 0;
  }

  function renderChecks() {
    const list = $('check-list');
    const empty = $('check-empty');
    const checks = visibleChecks();
    list.replaceChildren();

    for (const check of checks) {
      const date = P.formatDate(check.payDate);
      const net = P.formatMoney(P.netCents(check));
      list.append(
        el(
          'li',
          null,
          el(
            'button',
            {
              type: 'button',
              className: 'row check-cols',
              'data-id': check.id,
              'aria-label': `${date}, check ${check.checkNumber || 'not numbered'}, net pay ${net}`,
            },
            el('span', null, date),
            el('span', null, check.checkNumber),
            el('span', { className: 'num' }, net)
          )
        )
      );
    }
    setCurrent(list, state.paycheckId);

    $('check-count').textContent = state.employeeId ? plural(checks.length, 'paycheck') : '';
    empty.hidden = checks.length > 0;
    if (checks.length === 0) {
      empty.textContent = !state.employeeId
        ? 'Select an employee to list their paychecks.'
        : state.year === 'all'
          ? 'This employee has no paychecks in the file.'
          : `No paychecks in ${state.year}. Choose another year.`;
    }
  }

  function amountTable(section) {
    // Qty and Rate columns exist only where the section has them, so item names keep the width.
    const cols = section.qtyRate ? ['col-qty', 'col-rate'] : [];
    const figures = (values) => values.map((value, i) => el('td', { className: `num ${cols[i]}` }, value));
    const head = el(
      'tr',
      null,
      el('th', { scope: 'col' }, section.title),
      ...['Qty', 'Rate'].slice(0, cols.length).map((label, i) => el('th', { scope: 'col', className: `num ${cols[i]}` }, label)),
      el('th', { scope: 'col', className: 'num col-current' }, 'Current'),
      el('th', { scope: 'col', className: 'num col-ytd' }, 'YTD Amount')
    );
    const body = el('tbody');
    for (const row of section.rows) {
      body.append(
        el(
          'tr',
          null,
          el('td', null, row.item),
          ...figures([P.formatQty(row.qty), P.formatRate(row.rate)].slice(0, cols.length)),
          el('td', { className: 'num col-current' }, P.formatMoney(row.current)),
          el('td', { className: 'num col-ytd' }, P.formatMoney(row.ytd))
        )
      );
    }
    if (section.subtotal) {
      body.append(
        el(
          'tr',
          { className: 'subtotal' },
          el('td', null, el('span', { className: 'sr-only' }, `Total ${section.title}`)),
          ...figures([P.formatQty(section.subtotal.qty), ''].slice(0, cols.length)),
          el('td', { className: 'num col-current' }, P.formatMoney(section.subtotal.current)),
          el('td', { className: 'num col-ytd' }, P.formatMoney(section.subtotal.ytd))
        )
      );
    }
    return el('table', { className: 'stub-table' }, el('thead', null, head), body);
  }

  function stubSheet(stub) {
    const { check, employee } = stub;
    const period =
      check.periodStart || check.periodEnd
        ? `${P.formatDate(check.periodStart)} - ${P.formatDate(check.periodEnd)}`
        : '';
    const ssn = state.maskSsn ? P.maskSsn(employee.ssn) : employee.ssn;
    const company = state.data.company;
    const deposits = check.directDeposits;
    const hasPaymentDetails = Boolean(check.paymentMethod || deposits.length || check.memo);
    const depositRows = deposits.map((deposit) =>
      el(
        'tr',
        null,
        el('td', null, P.maskAccountLabel(deposit.accountLabel)),
        el('td', { className: 'num' }, P.formatMoney(deposit.amount))
      )
    );
    const companyFooter = [...addressLines(company.address), company.name].filter(Boolean).join(' · ');

    return el(
      'article',
      { className: 'stub', 'aria-label': `Pay stub for ${employee.name}, ${P.formatDate(check.payDate)}` },
      el(
        'div',
        { className: 'stub-mailer' },
        el(
          'div',
          { className: 'stub-company' },
          company.name ? el('p', null, company.name) : null,
          ...addressLines(company.address).map((line) => el('p', null, line))
        ),
        el(
          'div',
          { className: 'stub-recipient' },
          el('p', null, employee.name),
          ...addressLines(employee.address).map((line) => el('p', null, line))
        ),
        el('p', { className: 'stub-distribution' }, check.paymentMethod)
      ),
      el(
        'div',
        { className: 'stub-head' },
        el('h3', null, 'Employee Pay Stub'),
        el('p', null, `Check number: ${check.checkNumber}`),
        el('p', { className: 'stub-period' }, 'Pay Period', el('span', null, period)),
        el('p', { className: 'stub-pay-date' }, 'Pay Date', el('span', null, P.formatDate(check.payDate)))
      ),
      el(
        'dl',
        { className: 'stub-who' },
        el(
          'div',
          null,
          el('dt', null, 'Employee'),
          el('dd', null, [employee.name, addressLines(employee.address).join(', ')].filter(Boolean).join(', '))
        ),
        el('div', { className: 'stub-ssn' }, el('dt', null, 'SSN'), el('dd', null, ssn))
      ),
      el(
        'div',
        { className: 'stub-columns' },
        el(
          'div',
          { className: 'stub-amounts' },
          ...stub.sections.map(amountTable),
          el(
            'table',
            { className: 'stub-table stub-net' },
            el(
              'tbody',
              null,
              el(
                'tr',
                null,
                el('th', { scope: 'row' }, 'Net Pay'),
                el('td', { className: 'num col-current' }, P.formatMoney(stub.net.current)),
                el('td', { className: 'num col-ytd' }, P.formatMoney(stub.net.ytd))
              )
            )
          )
        ),
        hasPaymentDetails
          ? el(
              'section',
              { className: 'stub-deposit', 'aria-label': check.paymentMethod || 'Payment details' },
              el(
                'table',
                { className: 'stub-table' },
                el(
                  'thead',
                  null,
                  el(
                    'tr',
                    null,
                    el('th', { scope: 'col' }, check.paymentMethod || 'Payment Details'),
                    el('th', { scope: 'col', className: 'num' }, 'Amount')
                  )
                ),
                el('tbody', null, ...depositRows)
              ),
              check.memo ? el('div', { className: 'stub-memo' }, el('h4', null, 'Memo'), el('p', null, check.memo)) : null
            )
          : null
      ),
      el('footer', { className: 'stub-footer' }, companyFooter ? el('p', null, companyFooter) : null)
    );
  }

  function renderStub() {
    const preview = $('preview');
    const checks = visibleChecks();
    const position = checks.findIndex((p) => p.id === state.paycheckId);
    const stub = state.data && state.paycheckId ? P.buildStub(state.data, state.paycheckId) : null;

    // The list is newest first, so the previous (earlier) paycheck is the next row down.
    $('prev-check').disabled = position < 0 || position >= checks.length - 1;
    $('next-check').disabled = position <= 0;
    $('print-stub').disabled = !stub;
    $('mask-ssn').disabled = !stub || !stub.employee.ssn;

    const notices = [];
    if (stub && stub.mismatch) {
      notices.push(
        el(
          'p',
          { className: 'notice notice-warn' },
          `The export lists net pay as ${P.formatMoney(stub.mismatch.imported)}, but the lines on this stub add up to ` +
            `${P.formatMoney(stub.mismatch.lines)}. The exported net pay is shown.`
        )
      );
    }
    if (stub) {
      const { check, employee } = stub;
      const blank = [
        !state.data.company.name && 'employer name',
        !state.data.company.address && 'employer address',
        !employee.ssn && 'SSN',
        !employee.address && 'address',
        !check.checkNumber && 'check number',
        !check.periodStart && !check.periodEnd && 'pay period',
        !check.paymentMethod && 'payment method',
        check.paymentMethod === 'Direct Deposit' && !check.directDeposits.length && 'deposit account and amount',
        !stub.ytdKnown && 'year-to-date amounts',
      ].filter(Boolean);
      if (blank.length) {
        const list = blank.length > 1 ? `${blank.slice(0, -1).join(', ')} or ${blank[blank.length - 1]}` : blank[0];
        const pronoun = blank.length > 1 || blank[0] === 'year-to-date amounts' ? 'those are' : 'that is';
        notices.push(
          el('p', { className: 'notice notice-info' }, `The data for this paycheck has no ${list}, so ${pronoun} blank on the stub.`)
        );
      }
    }
    $('stub-notices').replaceChildren(...notices);

    preview.replaceChildren(
      stub
        ? stubSheet(stub)
        : el('p', { className: 'empty empty-on-ground' }, state.data ? 'Select a paycheck to see its stub.' : 'Open a payroll data file to see pay stubs.')
    );
  }

  function selectPaycheck(id) {
    state.paycheckId = id;
    setCurrent($('check-list'), id);
    renderStub();
  }

  function selectEmployee(id) {
    state.employeeId = id;
    state.year = 'all';
    setCurrent($('employee-list'), id);
    renderYears();
    renderChecks();
    const [newest] = visibleChecks();
    selectPaycheck(newest ? newest.id : null);
  }

  function load(data, sourceName) {
    state.data = data;
    state.sourceName = sourceName;
    state.query = '';
    $('employee-search').value = '';
    renderHeader();
    renderEmployees();
    selectEmployee(data.employees.length ? data.employees[0].id : null);
  }

  function showLoadError(message) {
    const box = $('load-error');
    box.textContent = message;
    box.hidden = !message;
  }

  function wireList(list, onSelect) {
    list.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (button) onSelect(button.dataset.id);
    });
    list.addEventListener('keydown', (event) => {
      const buttons = [...list.querySelectorAll('button')];
      const at = buttons.indexOf(document.activeElement);
      const target = {
        ArrowDown: buttons[at + 1],
        ArrowUp: buttons[at - 1],
        Home: buttons[0],
        End: buttons[buttons.length - 1],
      }[event.key];
      if (at < 0 || !target) return;
      event.preventDefault();
      target.focus();
      onSelect(target.dataset.id);
    });
  }

  function step(offset) {
    const checks = visibleChecks();
    const target = checks[checks.findIndex((p) => p.id === state.paycheckId) + offset];
    if (!target) return;
    selectPaycheck(target.id);
    const row = $('check-list').querySelector('[aria-current]');
    if (row) row.scrollIntoView({ block: 'nearest' });
  }

  wireList($('employee-list'), selectEmployee);
  wireList($('check-list'), selectPaycheck);

  $('employee-search').addEventListener('input', (event) => {
    state.query = event.target.value;
    renderEmployees();
  });
  $('employee-search').addEventListener('keydown', (event) => {
    const first = $('employee-list').querySelector('button');
    if (event.key !== 'ArrowDown' || !first) return;
    event.preventDefault();
    first.focus();
  });

  $('year-filter').addEventListener('change', (event) => {
    state.year = event.target.value;
    renderChecks();
    const checks = visibleChecks();
    if (!checks.some((p) => p.id === state.paycheckId)) selectPaycheck(checks.length ? checks[0].id : null);
    else renderStub();
  });

  $('prev-check').addEventListener('click', () => step(1));
  $('next-check').addEventListener('click', () => step(-1));
  $('print-stub').addEventListener('click', () => window.print());

  $('mask-ssn').addEventListener('change', (event) => {
    state.maskSsn = event.target.checked;
    renderStub();
  });

  // One JSON file, Payroll Summary CSV exports, or one YTD workbook plus optional profile reports.
  async function readFiles(files) {
    const isCsv = (file) => /\.csv$/i.test(file.name);
    const isJson = (file) => /\.json$/i.test(file.name);
    const isExcel = (file) => /\.(xlsx|xlsm)$/i.test(file.name);

    if (files.every(isCsv)) {
      const imports = [];
      for (const file of files) {
        const content = await file.text();
        try {
          imports.push(window.QbImport.parsePayrollSummary(content, file.name));
        } catch (error) {
          throw new Error(`${file.name} could not be loaded. ${error.message}`);
        }
      }
      try {
        return window.QbImport.mergeImports(imports);
      } catch (error) {
        throw new Error(`${files[0].name} could not be loaded. ${error.message}`);
      }
    }

    if (files.length === 1 && isJson(files[0])) {
      const file = files[0];
      let raw;
      try {
        raw = JSON.parse(await file.text());
      } catch {
        throw new Error(`${file.name} could not be loaded. It is not valid JSON.`);
      }
      try {
        return raw;
      } catch (error) {
        throw new Error(`${file.name} could not be loaded. ${error.message}`);
      }
    }

    if (!files.every(isExcel)) {
      throw new Error('Choose one JSON file, CSV exports, or Excel payroll and profile workbooks; do not mix formats.');
    }

    const sources = [];
    for (const file of files) {
      try {
        const workbook = await window.ExcelReader.readWorkbook(await file.arrayBuffer());
        sources.push({ file, source: window.QbImport.parseExcelSource(workbook) });
      } catch (error) {
        throw new Error(`${file.name} could not be loaded. ${error.message}`);
      }
    }

    const payrollSources = sources.filter(({ source }) => source.type === 'payroll');
    if (payrollSources.length !== 1) {
      throw new Error('Choose exactly one payroll workbook, with at most one employee-info and one SSN workbook.');
    }
    const profiles = sources.filter(({ source }) => source.type !== 'payroll').map(({ source }) => source);
    if (new Set(profiles.map((source) => source.type)).size !== profiles.length) {
      throw new Error('Choose no more than one employee-info workbook and one SSN workbook.');
    }
    try {
      const merged = window.QbImport.mergeEmployeeProfiles(payrollSources[0].source.data, profiles);
      return merged;
    } catch (error) {
      throw new Error(`${payrollSources[0].file.name} could not be loaded. ${error.message}`);
    }
  }

  $('open-file').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', async (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    if (files.length === 0) return;
    try {
      const raw = await readFiles(files);
      const data = P.normalizeData(raw);
      if (!window.confirm(
        `Save ${plural(data.employees.length, 'employee')} and ${plural(data.paychecks.length, 'paycheck')} in the encrypted payroll archive? ` +
        'Select the payroll, address and SSN workbooks together. This initial archive cannot be replaced from this screen.'
      )) return;
      const response = await fetch('/api/accounting/pay-stubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(raw),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'The payroll archive could not be saved.');
      showLoadError('');
      load(data, 'Saved payroll archive');
      $('open-file').disabled = true;
    } catch (error) {
      const kept = state.data ? ' The data already on screen has not changed.' : '';
      showLoadError(`${error.message}${kept}`);
    }
  });

  async function loadArchive() {
    renderHeader();
    renderEmployees();
    renderYears();
    renderChecks();
    renderStub();
    try {
      const response = await fetch('/api/accounting/pay-stubs', { credentials: 'same-origin', cache: 'no-store' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'The payroll archive could not be loaded.');
      if (result.data) {
        load(P.normalizeData(result.data), 'Saved payroll archive');
        $('open-file').disabled = true;
      }
    } catch (error) {
      showLoadError(error.message);
    }
  }
  void loadArchive();
})();
