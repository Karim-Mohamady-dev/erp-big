'use strict';

/**
 * accounting.js — pure double-entry accounting engine (no dependencies, CommonJS).
 *
 * Money handling
 *   All amounts are converted to integer cents internally (Math.round(x * 100))
 *   so sums/comparisons never suffer float error. Every amount returned is a
 *   plain number rounded to 2 decimals (cents / 100).
 *
 * Conventions
 *   - Account codes are strings (numbers are accepted and stringified).
 *   - vatRate is a FRACTION: 0.14 means 14%. Values > 1 throw, to catch the
 *     common mistake of passing 14 instead of 0.14.
 *   - Every post*() function returns a validated journal ENTRY object
 *     { date, description, lines, totalDebit, totalCredit } — push it into an
 *     entries array and pass that array to trialBalance / incomeStatement /
 *     balanceSheet. `date` and `description` may be passed through in the
 *     argument object of any post*() function.
 *   - Zero-amount lines are omitted (e.g. no VAT line when vatRate is 0,
 *     no COGS lines when cogs is 0, no deductions line when deductions is 0).
 *   - Sign conventions: trialBalance `net` is debit-positive (debit - credit).
 *     Revenue/liability/equity balances are reported credit-positive in the
 *     income statement and balance sheet.
 *
 * Account types are resolved in this order: explicit `accountTypes` argument,
 * then CHART_OF_ACCOUNTS, then by first digit (1 asset, 2 liability, 3 equity,
 * 4 revenue, 5 expense) — so custom codes like 5040 (إيجار) classify as
 * expenses automatically. A code that matches none of these throws.
 */

const CHART_OF_ACCOUNTS = {
  '1010': { name: 'صندوق', type: 'asset' },
  '1020': { name: 'بنوك', type: 'asset' },
  '1030': { name: 'عملاء', type: 'asset' },
  '1040': { name: 'مخزون', type: 'asset' },
  '2010': { name: 'موردون', type: 'liability' },
  '2020': { name: 'ضرائب مستحقة', type: 'liability' },
  '2030': { name: 'رواتب مستحقة', type: 'liability' },
  '3010': { name: 'رأس المال', type: 'equity' },
  '4010': { name: 'مبيعات', type: 'revenue' },
  '5010': { name: 'تكلفة بضاعة مباعة', type: 'expense' },
  '5020': { name: 'رواتب', type: 'expense' },
  '5030': { name: 'مصروفات عامة', type: 'expense' },
};

const ACCOUNT_CODES = {
  CASH: '1010',
  BANK: '1020',
  CUSTOMERS: '1030',
  INVENTORY: '1040',
  SUPPLIERS: '2010',
  TAXES_PAYABLE: '2020',
  SALARIES_PAYABLE: '2030',
  CAPITAL: '3010',
  SALES: '4010',
  COGS: '5010',
  SALARIES: '5020',
  GENERAL_EXPENSES: '5030',
};

const VALID_TYPES = new Set(['asset', 'liability', 'equity', 'revenue', 'expense']);
const TYPE_BY_FIRST_DIGIT = {
  1: 'asset',
  2: 'liability',
  3: 'equity',
  4: 'revenue',
  5: 'expense',
};

// ---------------------------------------------------------------------------
// Money helpers (integer cents)
// ---------------------------------------------------------------------------

function toCents(amount, label) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new TypeError(`${label} must be a finite number, got: ${amount}`);
  }
  if (amount < 0) {
    throw new RangeError(`${label} must not be negative, got: ${amount}`);
  }
  return Math.round(amount * 100);
}

function fromCents(cents) {
  return cents / 100;
}

/** Require a strictly positive amount; returns integer cents. */
function positiveCents(amount, label) {
  const cents = toCents(amount, label);
  if (cents <= 0) {
    throw new RangeError(`${label} must be greater than zero, got: ${amount}`);
  }
  return cents;
}

function vatCents(subtotalCents, vatRate) {
  const rate = vatRate === undefined ? 0 : vatRate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new RangeError(
      `vatRate must be a fraction between 0 and 1 (0.14 for 14%), got: ${vatRate}`
    );
  }
  return Math.round(subtotalCents * rate);
}

function normalizeCode(accountCode, label) {
  if (accountCode === undefined || accountCode === null || String(accountCode).trim() === '') {
    throw new TypeError(`${label} is required`);
  }
  return String(accountCode).trim();
}

/** Build a line from integer cents (exactly one side non-zero). */
function line(accountCode, debitCents, creditCents) {
  return {
    accountCode,
    debit: fromCents(debitCents),
    credit: fromCents(creditCents),
  };
}

function cashOrBankCode(method, { allowCredit = false } = {}) {
  const m = method === undefined ? 'cash' : method;
  if (m === 'cash') return ACCOUNT_CODES.CASH;
  if (m === 'bank') return ACCOUNT_CODES.BANK;
  if (allowCredit && m === 'credit') return ACCOUNT_CODES.SUPPLIERS;
  throw new RangeError(
    `method must be ${allowCredit ? "'cash', 'bank' or 'credit'" : "'cash' or 'bank'"}, got: ${method}`
  );
}

// ---------------------------------------------------------------------------
// Journal entries
// ---------------------------------------------------------------------------

/**
 * Validate and build a journal entry.
 * @param {{date?: string, description?: string,
 *          lines: Array<{accountCode: string|number, debit?: number, credit?: number}>}} input
 * @returns {{date: string, description: string, lines: Array, totalDebit: number, totalCredit: number}}
 * Throws on: empty/missing lines, missing accountCode, negative or non-finite
 * amounts, a line with both debit and credit, a line with neither (after
 * rounding to cents), or unbalanced totals (debits !== credits).
 */
function createJournalEntry({ date, description, lines } = {}) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new TypeError('lines must be a non-empty array');
  }

  let totalDebitCents = 0;
  let totalCreditCents = 0;

  const normalized = lines.map((raw, i) => {
    if (!raw || typeof raw !== 'object') {
      throw new TypeError(`lines[${i}] must be an object`);
    }
    const accountCode = normalizeCode(raw.accountCode, `lines[${i}].accountCode`);
    const debitCents = toCents(raw.debit === undefined ? 0 : raw.debit, `lines[${i}].debit`);
    const creditCents = toCents(raw.credit === undefined ? 0 : raw.credit, `lines[${i}].credit`);

    if (debitCents > 0 && creditCents > 0) {
      throw new RangeError(
        `lines[${i}] (account ${accountCode}) has both debit and credit; a line is one side only`
      );
    }
    if (debitCents === 0 && creditCents === 0) {
      throw new RangeError(`lines[${i}] (account ${accountCode}) has neither debit nor credit`);
    }

    totalDebitCents += debitCents;
    totalCreditCents += creditCents;
    return line(accountCode, debitCents, creditCents);
  });

  if (totalDebitCents !== totalCreditCents) {
    throw new RangeError(
      `unbalanced journal entry: total debits ${fromCents(totalDebitCents)} !== ` +
        `total credits ${fromCents(totalCreditCents)}`
    );
  }

  return {
    date: date === undefined ? new Date().toISOString().slice(0, 10) : date,
    description: description === undefined ? '' : description,
    lines: normalized,
    totalDebit: fromCents(totalDebitCents),
    totalCredit: fromCents(totalCreditCents),
  };
}

// ---------------------------------------------------------------------------
// Posting helpers — each returns a validated journal entry
// ---------------------------------------------------------------------------

/**
 * Sales invoice:
 *   Dr عملاء 1030 (total) / Cr مبيعات 4010 (subtotal) / Cr ضرائب مستحقة 2020 (VAT)
 *   plus, when cogs > 0: Dr تكلفة بضاعة مباعة 5010 / Cr مخزون 1040
 */
function postSalesInvoice({ subtotal, vatRate = 0, cogs = 0, date, description } = {}) {
  const subtotalC = positiveCents(subtotal, 'subtotal');
  const vatC = vatCents(subtotalC, vatRate);
  const cogsC = toCents(cogs, 'cogs');

  const lines = [
    line(ACCOUNT_CODES.CUSTOMERS, subtotalC + vatC, 0),
    line(ACCOUNT_CODES.SALES, 0, subtotalC),
  ];
  if (vatC > 0) lines.push(line(ACCOUNT_CODES.TAXES_PAYABLE, 0, vatC));
  if (cogsC > 0) {
    lines.push(line(ACCOUNT_CODES.COGS, cogsC, 0));
    lines.push(line(ACCOUNT_CODES.INVENTORY, 0, cogsC));
  }

  return createJournalEntry({
    date,
    description: description === undefined ? 'فاتورة مبيعات' : description,
    lines,
  });
}

/** Customer payment: Dr صندوق 1010 (cash) or بنوك 1020 (bank) / Cr عملاء 1030 */
function postCustomerPayment({ amount, method = 'cash', date, description } = {}) {
  const amountC = positiveCents(amount, 'amount');
  return createJournalEntry({
    date,
    description: description === undefined ? 'تحصيل من عميل' : description,
    lines: [
      line(cashOrBankCode(method), amountC, 0),
      line(ACCOUNT_CODES.CUSTOMERS, 0, amountC),
    ],
  });
}

/**
 * Purchase invoice (goods into inventory, input VAT netted in ضرائب مستحقة):
 *   Dr مخزون 1040 (subtotal) / Dr ضرائب مستحقة 2020 (VAT) / Cr موردون 2010 (total)
 */
function postPurchaseInvoice({ subtotal, vatRate = 0, date, description } = {}) {
  const subtotalC = positiveCents(subtotal, 'subtotal');
  const vatC = vatCents(subtotalC, vatRate);

  const lines = [line(ACCOUNT_CODES.INVENTORY, subtotalC, 0)];
  if (vatC > 0) lines.push(line(ACCOUNT_CODES.TAXES_PAYABLE, vatC, 0));
  lines.push(line(ACCOUNT_CODES.SUPPLIERS, 0, subtotalC + vatC));

  return createJournalEntry({
    date,
    description: description === undefined ? 'فاتورة مشتريات' : description,
    lines,
  });
}

/** Supplier payment: Dr موردون 2010 / Cr صندوق 1010 (cash) or بنوك 1020 (bank) */
function postSupplierPayment({ amount, method = 'cash', date, description } = {}) {
  const amountC = positiveCents(amount, 'amount');
  return createJournalEntry({
    date,
    description: description === undefined ? 'سداد لمورد' : description,
    lines: [
      line(ACCOUNT_CODES.SUPPLIERS, amountC, 0),
      line(cashOrBankCode(method), 0, amountC),
    ],
  });
}

/**
 * Expense: Dr <accountCode> / Cr صندوق 1010 (cash), بنوك 1020 (bank),
 * or موردون 2010 when method is 'credit' (bought on account).
 */
function postExpense({ amount, accountCode, method = 'cash', date, description } = {}) {
  const amountC = positiveCents(amount, 'amount');
  const code = normalizeCode(accountCode, 'accountCode');
  return createJournalEntry({
    date,
    description: description === undefined ? 'مصروف' : description,
    lines: [
      line(code, amountC, 0),
      line(cashOrBankCode(method, { allowCredit: true }), 0, amountC),
    ],
  });
}

/**
 * Payroll accrual:
 *   Dr رواتب 5020 (gross) / Cr رواتب مستحقة 2030 (net) /
 *   Cr ضرائب مستحقة 2020 (deductions, when > 0)
 */
function postPayroll({ gross, deductions = 0, date, description } = {}) {
  const grossC = positiveCents(gross, 'gross');
  const deductionsC = toCents(deductions, 'deductions');
  if (deductionsC > grossC) {
    throw new RangeError(`deductions (${deductions}) must not exceed gross (${gross})`);
  }
  const netC = grossC - deductionsC;

  const lines = [line(ACCOUNT_CODES.SALARIES, grossC, 0)];
  if (netC > 0) lines.push(line(ACCOUNT_CODES.SALARIES_PAYABLE, 0, netC));
  if (deductionsC > 0) lines.push(line(ACCOUNT_CODES.TAXES_PAYABLE, 0, deductionsC));

  return createJournalEntry({
    date,
    description: description === undefined ? 'رواتب' : description,
    lines,
  });
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

function resolveType(accountCode, accountTypes) {
  if (accountTypes && Object.prototype.hasOwnProperty.call(accountTypes, accountCode)) {
    const entry = accountTypes[accountCode];
    const type = typeof entry === 'string' ? entry : entry && entry.type;
    if (!VALID_TYPES.has(type)) {
      throw new TypeError(`accountTypes['${accountCode}'] has invalid type: ${type}`);
    }
    return type;
  }
  if (CHART_OF_ACCOUNTS[accountCode]) return CHART_OF_ACCOUNTS[accountCode].type;
  const byDigit = TYPE_BY_FIRST_DIGIT[accountCode[0]];
  if (byDigit) return byDigit;
  throw new TypeError(
    `unknown account code '${accountCode}': add it to accountTypes or use a ` +
      '1xxxx/2xxxx/3xxxx/4xxxx/5xxxx code'
  );
}

function resolveName(accountCode, accountTypes) {
  const fromTypes = accountTypes && accountTypes[accountCode];
  if (fromTypes && typeof fromTypes === 'object' && fromTypes.name) return fromTypes.name;
  if (CHART_OF_ACCOUNTS[accountCode]) return CHART_OF_ACCOUNTS[accountCode].name;
  return accountCode;
}

/**
 * Aggregate entries per account, in integer cents.
 * Accepts entry objects ({lines: [...]}) or bare lines arrays.
 * Returns a Map code -> {debitCents, creditCents}.
 */
function aggregate(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array of journal entries');
  }
  const byAccount = new Map();
  entries.forEach((entry, i) => {
    const lines = Array.isArray(entry) ? entry : entry && entry.lines;
    if (!Array.isArray(lines)) {
      throw new TypeError(`entries[${i}] must be a journal entry with a lines array`);
    }
    lines.forEach((raw, j) => {
      const accountCode = normalizeCode(raw.accountCode, `entries[${i}].lines[${j}].accountCode`);
      const debitC = toCents(raw.debit === undefined ? 0 : raw.debit, `entries[${i}].lines[${j}].debit`);
      const creditC = toCents(raw.credit === undefined ? 0 : raw.credit, `entries[${i}].lines[${j}].credit`);
      if (!byAccount.has(accountCode)) byAccount.set(accountCode, { debitCents: 0, creditCents: 0 });
      const agg = byAccount.get(accountCode);
      agg.debitCents += debitC;
      agg.creditCents += creditC;
    });
  });
  return byAccount;
}

/**
 * Trial balance: per-account debit/credit totals and net (debit-positive),
 * plus grand totals. `balanced` is true when grand debits === grand credits.
 * @returns {{accounts: Object, totalDebit: number, totalCredit: number, balanced: boolean}}
 *   accounts[code] = {accountCode, name, type, debit, credit, net, balance, side}
 *   where balance = |net| and side is 'debit' | 'credit' | 'zero'.
 */
function trialBalance(entries, accountTypes) {
  const byAccount = aggregate(entries);
  const accounts = {};
  let totalDebitC = 0;
  let totalCreditC = 0;

  for (const [accountCode, agg] of byAccount) {
    const netC = agg.debitCents - agg.creditCents;
    totalDebitC += agg.debitCents;
    totalCreditC += agg.creditCents;
    accounts[accountCode] = {
      accountCode,
      name: resolveName(accountCode, accountTypes),
      type: resolveType(accountCode, accountTypes),
      debit: fromCents(agg.debitCents),
      credit: fromCents(agg.creditCents),
      net: fromCents(netC),
      balance: fromCents(Math.abs(netC)),
      side: netC > 0 ? 'debit' : netC < 0 ? 'credit' : 'zero',
    };
  }

  return {
    accounts,
    totalDebit: fromCents(totalDebitC),
    totalCredit: fromCents(totalCreditC),
    balanced: totalDebitC === totalCreditC,
  };
}

/**
 * Income statement (قائمة الدخل).
 * @param {Array} entries
 * @param {Object} [accountTypes] optional map code -> 'revenue'|'expense'|...
 *        or code -> {type}; merged over CHART_OF_ACCOUNTS.
 * @returns {{revenue: number, expenses: number, netProfit: number,
 *            revenueAccounts: Object, expenseAccounts: Object}}
 *   Per-account amounts are credit-positive for revenue, debit-positive for
 *   expenses. netProfit = revenue - expenses (negative means a loss).
 */
function incomeStatement(entries, accountTypes) {
  const byAccount = aggregate(entries);
  const revenueAccounts = {};
  const expenseAccounts = {};
  let revenueC = 0;
  let expensesC = 0;

  for (const [accountCode, agg] of byAccount) {
    const type = resolveType(accountCode, accountTypes);
    if (type === 'revenue') {
      const amountC = agg.creditCents - agg.debitCents;
      revenueC += amountC;
      revenueAccounts[accountCode] = {
        accountCode,
        name: resolveName(accountCode, accountTypes),
        amount: fromCents(amountC),
      };
    } else if (type === 'expense') {
      const amountC = agg.debitCents - agg.creditCents;
      expensesC += amountC;
      expenseAccounts[accountCode] = {
        accountCode,
        name: resolveName(accountCode, accountTypes),
        amount: fromCents(amountC),
      };
    }
  }

  return {
    revenue: fromCents(revenueC),
    expenses: fromCents(expensesC),
    netProfit: fromCents(revenueC - expensesC),
    revenueAccounts,
    expenseAccounts,
  };
}

/**
 * Balance sheet (الميزانية العمومية). Equity includes retained earnings,
 * taken as the net profit from the income statement over the same entries.
 * @returns {{assets: number, liabilities: number, equity: number,
 *            equityAccounts: number, retainedEarnings: number,
 *            totalLiabilitiesAndEquity: number, balanced: boolean,
 *            difference: number,
 *            assetAccounts: Object, liabilityAccounts: Object, equityAccountDetails: Object}}
 *   `balanced` is true when assets === liabilities + equity (exact, in cents);
 *   `difference` is assets - (liabilities + equity).
 */
function balanceSheet(entries, accountTypes) {
  const byAccount = aggregate(entries);
  const assetAccounts = {};
  const liabilityAccounts = {};
  const equityAccountDetails = {};
  let assetsC = 0;
  let liabilitiesC = 0;
  let equityAccountsC = 0;

  for (const [accountCode, agg] of byAccount) {
    const type = resolveType(accountCode, accountTypes);
    const name = resolveName(accountCode, accountTypes);
    if (type === 'asset') {
      const amountC = agg.debitCents - agg.creditCents;
      assetsC += amountC;
      assetAccounts[accountCode] = { accountCode, name, amount: fromCents(amountC) };
    } else if (type === 'liability') {
      const amountC = agg.creditCents - agg.debitCents;
      liabilitiesC += amountC;
      liabilityAccounts[accountCode] = { accountCode, name, amount: fromCents(amountC) };
    } else if (type === 'equity') {
      const amountC = agg.creditCents - agg.debitCents;
      equityAccountsC += amountC;
      equityAccountDetails[accountCode] = { accountCode, name, amount: fromCents(amountC) };
    }
  }

  const retainedEarningsC = Math.round(incomeStatement(entries, accountTypes).netProfit * 100);
  const equityC = equityAccountsC + retainedEarningsC;
  const liabilitiesAndEquityC = liabilitiesC + equityC;

  return {
    assets: fromCents(assetsC),
    liabilities: fromCents(liabilitiesC),
    equity: fromCents(equityC),
    equityAccounts: fromCents(equityAccountsC),
    retainedEarnings: fromCents(retainedEarningsC),
    totalLiabilitiesAndEquity: fromCents(liabilitiesAndEquityC),
    balanced: assetsC === liabilitiesAndEquityC,
    difference: fromCents(assetsC - liabilitiesAndEquityC),
    assetAccounts,
    liabilityAccounts,
    equityAccountDetails,
  };
}

module.exports = {
  CHART_OF_ACCOUNTS,
  ACCOUNT_CODES,
  createJournalEntry,
  postSalesInvoice,
  postCustomerPayment,
  postPurchaseInvoice,
  postSupplierPayment,
  postExpense,
  postPayroll,
  trialBalance,
  incomeStatement,
  balanceSheet,
};
