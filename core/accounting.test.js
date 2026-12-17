'use strict';

/**
 * Tests for accounting.js — plain node + assert, no dependencies.
 * Run:  node core/accounting.test.js      (from ~/workspace/erp-big)
 * Prints a PASS/FAIL summary; exits non-zero if any test fails.
 */

const assert = require('assert');
const {
  CHART_OF_ACCOUNTS,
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
} = require('./accounting');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL - ${name}`);
    console.log(`  ${err.message}`);
  }
}

/** Sum an entry's lines per account: { code: { debit, credit } } */
function byCode(entry) {
  const map = {};
  for (const l of entry.lines) {
    if (!map[l.accountCode]) map[l.accountCode] = { debit: 0, credit: 0 };
    map[l.accountCode].debit += l.debit;
    map[l.accountCode].credit += l.credit;
  }
  return map;
}

// ---------------------------------------------------------------------------
// createJournalEntry validation
// ---------------------------------------------------------------------------

test('unbalanced entry throws', () => {
  assert.throws(
    () =>
      createJournalEntry({
        lines: [
          { accountCode: '1010', debit: 100 },
          { accountCode: '4010', credit: 90 },
        ],
      }),
    /unbalanced/
  );
});

test('empty lines throws', () => {
  assert.throws(() => createJournalEntry({ lines: [] }), /non-empty/);
  assert.throws(() => createJournalEntry({}), /non-empty/);
});

test('negative amount throws', () => {
  assert.throws(
    () =>
      createJournalEntry({
        lines: [
          { accountCode: '1010', debit: -100 },
          { accountCode: '4010', credit: -100 },
        ],
      }),
    /negative/
  );
});

test('line with both debit and credit throws', () => {
  assert.throws(
    () =>
      createJournalEntry({
        lines: [
          { accountCode: '1010', debit: 100, credit: 100 },
          { accountCode: '4010', credit: 100 },
        ],
      }),
    /both debit and credit/
  );
});

test('amounts are rounded to 2 decimals (integer cents)', () => {
  const entry = createJournalEntry({
    date: '2026-12-17',
    description: 'rounding',
    lines: [
      { accountCode: '1010', debit: 10.126 },
      { accountCode: '4010', credit: 10.126 },
    ],
  });
  assert.strictEqual(entry.lines[0].debit, 10.13);
  assert.strictEqual(entry.lines[1].credit, 10.13);
  assert.strictEqual(entry.totalDebit, 10.13);
  assert.strictEqual(entry.totalCredit, 10.13);
  assert.strictEqual(entry.date, '2026-12-17');
});

// ---------------------------------------------------------------------------
// Posting helpers
// ---------------------------------------------------------------------------

test('sales invoice with 14% VAT and COGS: lines correct', () => {
  // subtotal 1000, VAT 14% = 140, total 1140, COGS 600
  const entry = postSalesInvoice({ subtotal: 1000, vatRate: 0.14, cogs: 600 });
  const m = byCode(entry);
  assert.deepStrictEqual(m['1030'], { debit: 1140, credit: 0 }); // عملاء
  assert.deepStrictEqual(m['4010'], { debit: 0, credit: 1000 }); // مبيعات
  assert.deepStrictEqual(m['2020'], { debit: 0, credit: 140 }); // ضرائب مستحقة
  assert.deepStrictEqual(m['5010'], { debit: 600, credit: 0 }); // تكلفة بضاعة مباعة
  assert.deepStrictEqual(m['1040'], { debit: 0, credit: 600 }); // مخزون
  assert.strictEqual(entry.totalDebit, 1740);
  assert.strictEqual(entry.totalCredit, 1740);
});

test('sales invoice VAT rounding: 99.99 at 14% -> VAT 14.00, total 113.99', () => {
  const entry = postSalesInvoice({ subtotal: 99.99, vatRate: 0.14 });
  const m = byCode(entry);
  assert.strictEqual(m['2020'].credit, 14);
  assert.strictEqual(m['1030'].debit, 113.99);
  assert.strictEqual(m['5010'], undefined); // no COGS lines when cogs omitted
});

test('customer payment: cash -> صندوق, bank -> بنوك, credit عملاء', () => {
  const cash = byCode(postCustomerPayment({ amount: 500, method: 'cash' }));
  assert.deepStrictEqual(cash['1010'], { debit: 500, credit: 0 });
  assert.deepStrictEqual(cash['1030'], { debit: 0, credit: 500 });

  const bank = byCode(postCustomerPayment({ amount: 500, method: 'bank' }));
  assert.deepStrictEqual(bank['1020'], { debit: 500, credit: 0 });
  assert.deepStrictEqual(bank['1030'], { debit: 0, credit: 500 });
});

test('purchase invoice with 14% VAT: Dr مخزون + Dr ضرائب / Cr موردون', () => {
  // subtotal 5000, VAT 700, total 5700
  const entry = postPurchaseInvoice({ subtotal: 5000, vatRate: 0.14 });
  const m = byCode(entry);
  assert.deepStrictEqual(m['1040'], { debit: 5000, credit: 0 });
  assert.deepStrictEqual(m['2020'], { debit: 700, credit: 0 });
  assert.deepStrictEqual(m['2010'], { debit: 0, credit: 5700 });
});

test('supplier payment: Dr موردون / Cr صندوق or بنوك', () => {
  const m = byCode(postSupplierPayment({ amount: 5700, method: 'bank' }));
  assert.deepStrictEqual(m['2010'], { debit: 5700, credit: 0 });
  assert.deepStrictEqual(m['1020'], { debit: 0, credit: 5700 });
});

test('expense: cash, bank and credit (موردون) methods', () => {
  const cash = byCode(postExpense({ amount: 300, accountCode: '5030', method: 'cash' }));
  assert.deepStrictEqual(cash['5030'], { debit: 300, credit: 0 });
  assert.deepStrictEqual(cash['1010'], { debit: 0, credit: 300 });

  const bank = byCode(postExpense({ amount: 300, accountCode: '5030', method: 'bank' }));
  assert.deepStrictEqual(bank['1020'], { debit: 0, credit: 300 });

  const credit = byCode(postExpense({ amount: 300, accountCode: '5030', method: 'credit' }));
  assert.deepStrictEqual(credit['5030'], { debit: 300, credit: 0 });
  assert.deepStrictEqual(credit['2010'], { debit: 0, credit: 300 });
});

test('payroll with deductions: Dr رواتب gross / Cr رواتب مستحقة net / Cr ضرائب', () => {
  // gross 10000, deductions 1000, net 9000
  const entry = postPayroll({ gross: 10000, deductions: 1000 });
  const m = byCode(entry);
  assert.deepStrictEqual(m['5020'], { debit: 10000, credit: 0 });
  assert.deepStrictEqual(m['2030'], { debit: 0, credit: 9000 });
  assert.deepStrictEqual(m['2020'], { debit: 0, credit: 1000 });

  const noDeductions = byCode(postPayroll({ gross: 10000 }));
  assert.deepStrictEqual(noDeductions['2030'], { debit: 0, credit: 10000 });
  assert.strictEqual(noDeductions['2020'], undefined);
});

test('invalid inputs throw (vatRate as percent, bad method, deductions > gross)', () => {
  assert.throws(() => postSalesInvoice({ subtotal: 100, vatRate: 14 }), /vatRate/);
  assert.throws(() => postCustomerPayment({ amount: 100, method: 'card' }), /method/);
  assert.throws(() => postPayroll({ gross: 100, deductions: 200 }), /deductions/);
  assert.throws(() => postExpense({ amount: 0, accountCode: '5030' }), /greater than zero/);
});

test('chart of accounts has the required codes with Arabic names and types', () => {
  const expected = {
    1010: ['صندوق', 'asset'],
    1020: ['بنوك', 'asset'],
    1030: ['عملاء', 'asset'],
    1040: ['مخزون', 'asset'],
    2010: ['موردون', 'liability'],
    2020: ['ضرائب مستحقة', 'liability'],
    2030: ['رواتب مستحقة', 'liability'],
    4010: ['مبيعات', 'revenue'],
    5010: ['تكلفة بضاعة مباعة', 'expense'],
    5020: ['رواتب', 'expense'],
  };
  for (const [code, [name, type]] of Object.entries(expected)) {
    assert.strictEqual(CHART_OF_ACCOUNTS[code].name, name, code);
    assert.strictEqual(CHART_OF_ACCOUNTS[code].type, type, code);
  }
});

// ---------------------------------------------------------------------------
// Full scenario — all expected numbers computed by hand:
//
// 1. Capital injection   Dr بنوك 100,000 / Cr رأس المال 100,000
// 2. Purchase            subtotal 20,000, VAT 14% = 2,800, total 22,800
//                        Dr مخزون 20,000, Dr ضرائب 2,800 / Cr موردون 22,800
// 3. Sale with COGS      subtotal 30,000, VAT 4,200, total 34,200, COGS 12,000
//                        Dr عملاء 34,200 / Cr مبيعات 30,000 / Cr ضرائب 4,200
//                        Dr تكلفة بضاعة مباعة 12,000 / Cr مخزون 12,000
// 4. Customer payment    bank 34,200: Dr بنوك / Cr عملاء
// 5. Expense             مصروفات عامة 3,000 by bank: Dr 5030 / Cr بنوك
// 6. Payroll             gross 8,000, deductions 800, net 7,200
//                        Dr رواتب 8,000 / Cr رواتب مستحقة 7,200 / Cr ضرائب 800
//
// Trial balance grand totals:
//   debits  = 100,000 + 22,800 + 46,200 + 34,200 + 3,000 + 8,000 = 214,200
//   credits = 214,200
// Account nets (debit-positive):
//   بنوك 1020: 100,000 + 34,200 - 3,000 = 131,200 Dr
//   عملاء 1030: 34,200 - 34,200 = 0
//   مخزون 1040: 20,000 - 12,000 = 8,000 Dr
//   موردون 2010: 22,800 Cr
//   ضرائب 2020: Dr 2,800 vs Cr 4,200 + 800 = 5,000 -> 2,200 Cr
//   رواتب مستحقة 2030: 7,200 Cr
//   رأس المال 3010: 100,000 Cr
// P&L: revenue 30,000; expenses 12,000 + 8,000 + 3,000 = 23,000;
//      net profit = 7,000
// Balance sheet:
//   assets = بنوك 131,200 + مخزون 8,000 = 139,200
//   liabilities = موردون 22,800 + ضرائب 2,200 + رواتب مستحقة 7,200 = 32,200
//   equity = رأس المال 100,000 + retained earnings 7,000 = 107,000
//   liabilities + equity = 139,200 = assets ✓
// ---------------------------------------------------------------------------

function fullScenario() {
  return [
    createJournalEntry({
      description: 'رأس مال',
      lines: [
        { accountCode: '1020', debit: 100000 },
        { accountCode: '3010', credit: 100000 },
      ],
    }),
    postPurchaseInvoice({ subtotal: 20000, vatRate: 0.14 }),
    postSalesInvoice({ subtotal: 30000, vatRate: 0.14, cogs: 12000 }),
    postCustomerPayment({ amount: 34200, method: 'bank' }),
    postExpense({ amount: 3000, accountCode: '5030', method: 'bank' }),
    postPayroll({ gross: 8000, deductions: 800 }),
  ];
}

test('full scenario: trial balance debits = credits = 214,200', () => {
  const tb = trialBalance(fullScenario());
  assert.strictEqual(tb.totalDebit, 214200);
  assert.strictEqual(tb.totalCredit, 214200);
  assert.strictEqual(tb.balanced, true);

  assert.strictEqual(tb.accounts['1020'].net, 131200);
  assert.strictEqual(tb.accounts['1020'].side, 'debit');
  assert.strictEqual(tb.accounts['1030'].net, 0);
  assert.strictEqual(tb.accounts['1030'].side, 'zero');
  assert.strictEqual(tb.accounts['1040'].net, 8000);
  assert.strictEqual(tb.accounts['2010'].net, -22800);
  assert.strictEqual(tb.accounts['2010'].balance, 22800);
  assert.strictEqual(tb.accounts['2010'].side, 'credit');
  assert.strictEqual(tb.accounts['2020'].debit, 2800);
  assert.strictEqual(tb.accounts['2020'].credit, 5000);
  assert.strictEqual(tb.accounts['2020'].net, -2200);
  assert.strictEqual(tb.accounts['2030'].net, -7200);
  assert.strictEqual(tb.accounts['3010'].net, -100000);
});

test('full scenario: income statement net profit = 7,000', () => {
  const pl = incomeStatement(fullScenario());
  assert.strictEqual(pl.revenue, 30000);
  assert.strictEqual(pl.expenses, 23000); // 12,000 COGS + 8,000 salaries + 3,000 general
  assert.strictEqual(pl.netProfit, 7000);
  assert.strictEqual(pl.revenueAccounts['4010'].amount, 30000);
  assert.strictEqual(pl.expenseAccounts['5010'].amount, 12000);
  assert.strictEqual(pl.expenseAccounts['5020'].amount, 8000);
  assert.strictEqual(pl.expenseAccounts['5030'].amount, 3000);
});

test('income statement accepts an explicit accountTypes map', () => {
  const pl = incomeStatement(fullScenario(), CHART_OF_ACCOUNTS);
  assert.strictEqual(pl.netProfit, 7000);
});

test('full scenario: balance sheet balances (assets 139,200 = L 32,200 + E 107,000)', () => {
  const bs = balanceSheet(fullScenario());
  assert.strictEqual(bs.assets, 139200);
  assert.strictEqual(bs.liabilities, 32200);
  assert.strictEqual(bs.equityAccounts, 100000);
  assert.strictEqual(bs.retainedEarnings, 7000);
  assert.strictEqual(bs.equity, 107000);
  assert.strictEqual(bs.totalLiabilitiesAndEquity, 139200);
  assert.strictEqual(bs.balanced, true);
  assert.strictEqual(bs.difference, 0);
});

// ---------------------------------------------------------------------------

console.log('');
if (failed > 0) {
  console.log(`FAIL: ${failed} of ${passed + failed} tests failed (${passed} passed)`);
  process.exit(1);
}
console.log(`PASS: all ${passed} tests passed`);
