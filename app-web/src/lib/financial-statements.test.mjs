/**
 * اختبارات القوائم المالية (ميزان مراجعة/قائمة دخل/ميزانية) من القيود —
 * node + assert بلا تبعيات. التشغيل من app-web: npm test
 *
 * السيناريو يحاكي قيود النظام الفعلية: رأس مال من الخزينة، فاتورة
 * مشتريات، فاتورة مبيعات بتكلفة بضاعة، تحصيل، مصروف مدفوع، صرف
 * رواتب، مسودة غير مرحَّلة، وقيد معكوس بقيد عكسي.
 */
import assert from "node:assert";
import {
  balanceSheet,
  incomeStatement,
  trialBalance,
} from "./financial-statements.ts";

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
    console.log(`  ${String(err.stack).split("\n").slice(0, 3).join("\n  ")}`);
  }
}

const ACC = (code, name_ar, account_type, normal_balance) => ({
  id: `acc-${code}`,
  code,
  name_ar,
  account_type,
  normal_balance,
});
const accounts = [
  ACC("1010", "نقدية بالصندوق", "asset", "debit"),
  ACC("1030", "عملاء", "asset", "debit"),
  ACC("1040", "مخزون", "asset", "debit"),
  ACC("2010", "موردون", "liability", "credit"),
  ACC("2020", "ضرائب مستحقة", "liability", "credit"),
  ACC("2030", "رواتب مستحقة", "liability", "credit"),
  ACC("3010", "رأس المال", "equity", "credit"),
  ACC("4010", "مبيعات", "revenue", "credit"),
  ACC("5010", "تكلفة بضاعة مباعة", "expense", "debit"),
  ACC("5020", "رواتب", "expense", "debit"),
  ACC("5090", "مصروفات أخرى", "expense", "debit"),
];

const L = (code, debit, credit, entry_date, status = "posted") => ({
  account_id: `acc-${code}`,
  debit,
  credit,
  entry_date,
  status,
});

const lines = [
  // رأس مال من المالك 100,000 (سند قبض خزينة)
  L("1010", 100000, 0, "2026-12-01"),
  L("3010", 0, 100000, "2026-12-01"),
  // فاتورة مشتريات: مخزون 40,000 + ضريبة 14% مقابل موردين
  L("1040", 40000, 0, "2026-12-05"),
  L("2020", 5600, 0, "2026-12-05"),
  L("2010", 0, 45600, "2026-12-05"),
  // فاتورة مبيعات: 54,000 + ضريبة 14%، وتكلفة بضاعة 30,000
  L("1030", 61560, 0, "2026-12-10"),
  L("4010", 0, 54000, "2026-12-10"),
  L("2020", 0, 7560, "2026-12-10"),
  L("5010", 30000, 0, "2026-12-10"),
  L("1040", 0, 30000, "2026-12-10"),
  // تحصيل جزئي من عميل
  L("1010", 20000, 0, "2026-12-12"),
  L("1030", 0, 20000, "2026-12-12"),
  // مصروف مدفوع نقدًا
  L("5090", 1500, 0, "2026-12-15"),
  L("1010", 0, 1500, "2026-12-15"),
  // قيد مصروف عُكس لاحقًا: الأصل 'reversed' والعكسي 'posted' = صفر صافي
  L("5090", 500, 0, "2026-12-16", "reversed"),
  L("1010", 0, 500, "2026-12-16", "reversed"),
  L("1010", 500, 0, "2026-12-17"),
  L("5090", 0, 500, "2026-12-17"),
  // مسودة غير مرحَّلة — يجب ألا تظهر في أي قائمة
  L("5090", 999, 0, "2026-12-18", "draft"),
  L("1010", 0, 999, "2026-12-18", "draft"),
  // صرف رواتب: إجمالي 21,000 مقابل نقدية وضرائب ورواتب مستحقة
  L("5020", 21000, 0, "2026-12-20"),
  L("1010", 0, 18000, "2026-12-20"),
  L("2020", 0, 2000, "2026-12-20"),
  L("2030", 0, 1000, "2026-12-20"),
];

const DEC = { from: "2026-12-01", to: "2026-12-31" };

test("ميزان المراجعة متوازن: إجمالي المدين = الدائن والأرصدة متوازنة", () => {
  const tb = trialBalance(accounts, lines, DEC);
  assert.equal(tb.balanced, true);
  assert.equal(tb.totalDebit, tb.totalCredit);
  assert.equal(tb.totalBalanceDebit, tb.totalBalanceCredit);
  const cash = tb.rows.find((r) => r.account.code === "1010");
  // مدين: 100,000 رأس مال + 20,000 تحصيل + 500 عكسي (المسودة خارجة)
  assert.equal(cash.debitTotal, 120500);
  // دائن: 1,500 مصروف + 500 أصل معكوس + 18,000 رواتب
  assert.equal(cash.creditTotal, 20000);
  assert.equal(cash.balanceDebit, 100500);
  assert.equal(cash.balanceCredit, 0);
  const sales = tb.rows.find((r) => r.account.code === "4010");
  assert.equal(sales.balanceCredit, 54000);
  assert.equal(sales.balanceDebit, 0);
});

test("القيد المعكوس وعكسه يصفّران بعضهما والمسودة لا تُحتسب", () => {
  const tb = trialBalance(accounts, lines, DEC);
  const other = tb.rows.find((r) => r.account.code === "5090");
  // 1,500 مصروف فعلي فقط: 500 معكوسة صفّرها عكسها، و999 مسودة خارجة
  assert.equal(other.balanceDebit, 1500);
});

test("قائمة الدخل: إيراد 54,000 − تكلفة 30,000 − تشغيلية 22,500 = صافي 1,500", () => {
  const is = incomeStatement(accounts, lines, DEC);
  assert.equal(is.totalRevenue, 54000);
  assert.equal(is.cogs, 30000);
  assert.equal(is.grossProfit, 24000);
  assert.equal(is.totalOperatingExpenses, 22500); // رواتب 21,000 + أخرى 1,500
  assert.equal(is.netProfit, 1500);
  assert.equal(is.revenueRows.length, 1);
  assert.equal(is.operatingExpenseRows.length, 2);
});

test("قائمة الدخل تحترم حدود الفترة (يوم البيع وحده)", () => {
  const is = incomeStatement(accounts, lines, {
    from: "2026-12-10",
    to: "2026-12-10",
  });
  assert.equal(is.totalRevenue, 54000);
  assert.equal(is.cogs, 30000);
  assert.equal(is.totalOperatingExpenses, 0);
  assert.equal(is.netProfit, 24000);
});

test("الميزانية تتوازن والأرباح المرحلة = صافي الربح التراكمي", () => {
  const bs = balanceSheet(accounts, lines, "2026-12-31");
  // أصول: صندوق 100,500 + عملاء 41,560 + مخزون 10,000
  assert.equal(bs.totalAssets, 152060);
  // خصوم: موردون 45,600 + ضرائب 3,960 + رواتب مستحقة 1,000
  assert.equal(bs.totalLiabilities, 50560);
  assert.equal(bs.totalEquityAccounts, 100000);
  assert.equal(bs.retainedEarnings, 1500);
  assert.equal(bs.totalLiabilitiesAndEquity, 152060);
  assert.equal(bs.difference, 0);
  assert.equal(bs.balanced, true);
});

test("الميزانية كما في تاريخ سابق تتجاهل ما بعده (قبل البيع)", () => {
  const bs = balanceSheet(accounts, lines, "2026-12-05");
  // أصول: صندوق 100,000 + مخزون 40,000
  assert.equal(bs.totalAssets, 140000);
  // خصوم: موردون 45,600 − ضريبة مدفوعة للمورد 5,600 (رصيد مدين)
  assert.equal(bs.totalLiabilities, 40000);
  assert.equal(bs.retainedEarnings, 0);
  assert.equal(bs.balanced, true);
});

test("فترة فارغة: قوائم صفرية متوازنة بلا صفوف", () => {
  const empty = { from: "2027-01-01", to: "2027-01-31" };
  const tb = trialBalance(accounts, lines, empty);
  assert.equal(tb.rows.length, 0);
  assert.equal(tb.totalDebit, 0);
  assert.equal(tb.balanced, true);
  const is = incomeStatement(accounts, lines, empty);
  assert.equal(is.totalRevenue, 0);
  assert.equal(is.cogs, 0);
  assert.equal(is.netProfit, 0);
  const bs = balanceSheet(accounts, lines, "2026-11-30");
  assert.equal(bs.totalAssets, 0);
  assert.equal(bs.retainedEarnings, 0);
  assert.equal(bs.balanced, true);
});

test("قيد غير متوازن يظهر كفرق صريح لا يُخفى", () => {
  const broken = [L("1010", 100, 0, "2026-12-01")];
  const tb = trialBalance(accounts, broken, DEC);
  assert.equal(tb.balanced, false);
  assert.equal(tb.totalDebit - tb.totalCredit, 100);
  const bs = balanceSheet(accounts, broken, "2026-12-31");
  assert.equal(bs.balanced, false);
  assert.equal(bs.difference, 100);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
