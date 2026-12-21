/**
 * اختبارات ترتيب حذف المصروف (عكس القيد ← إلغاء الخزينة ← الحذف) —
 * node + assert بلا تبعيات، على نمط payment-reversal.test.mjs.
 * التشغيل من app-web: npm test
 *
 * المحاكاة تحاكي دلالات الخطوات الحقيقية: reverseJournalEntries
 * يعكس posted فقط ويعلّم الأصل reversed فلا عكس مكرر عند إعادة
 * المحاولة، وإلغاء الخزينة يمس completed فقط، وحذف الصف أخيرًا.
 */
import assert from "node:assert";
import { deleteExpenseWithReversal } from "./expense-deletion.ts";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL - ${name}`);
    console.log(`  ${String(err.stack).split("\n").slice(0, 3).join("\n  ")}`);
  }
}

/** حالة مصروف مدفوع: قيد مرحَّل واحد + حركة خزينة مكتملة + الصف. */
function paidExpense(failures = {}) {
  const state = {
    order: [],
    entryStatus: "posted", // posted → reversed عند العكس
    reversingEntries: 0,
    treasuryStatus: "completed", // completed → cancelled
    expenseExists: true,
  };
  const steps = {
    reverseJournal: async () => {
      state.order.push("journal");
      if (failures.journal) return [failures.journal];
      if (state.entryStatus === "posted") {
        state.entryStatus = "reversed";
        state.reversingEntries += 1;
      }
      return [];
    },
    cancelTreasury: async () => {
      state.order.push("treasury");
      if (failures.treasury) return failures.treasury;
      if (state.treasuryStatus === "completed")
        state.treasuryStatus = "cancelled";
      return null;
    },
    deleteExpense: async () => {
      state.order.push("delete");
      if (failures.delete) return failures.delete;
      state.expenseExists = false;
      return null;
    },
  };
  return { state, steps };
}

await test("مصروف مدفوع: عكس القيد ثم إلغاء الخزينة ثم الحذف", async () => {
  const { state, steps } = paidExpense();
  const r = await deleteExpenseWithReversal(steps);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(state.order, ["journal", "treasury", "delete"]);
  assert.strictEqual(state.entryStatus, "reversed");
  assert.strictEqual(state.reversingEntries, 1);
  assert.strictEqual(state.treasuryStatus, "cancelled");
  assert.strictEqual(state.expenseExists, false);
});

await test("فشل عكس القيد: لا إلغاء خزينة ولا حذف، والمصروف يبقى للمحاولة", async () => {
  const { state, steps } = paidExpense({ journal: "تعذّر ترحيل القيد العكسي" });
  const r = await deleteExpenseWithReversal(steps);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.stage, "journal");
  assert.deepStrictEqual(state.order, ["journal"]);
  assert.strictEqual(state.treasuryStatus, "completed");
  assert.strictEqual(state.expenseExists, true);
});

await test("فشل إلغاء الخزينة بعد عكس القيد: إعادة المحاولة لا تعكس مرتين", async () => {
  const failures = { treasury: "تعذّر إلغاء حركة الخزينة" };
  const { state, steps } = paidExpense(failures);
  const first = await deleteExpenseWithReversal(steps);
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.stage, "treasury");
  assert.strictEqual(state.expenseExists, true);
  assert.strictEqual(state.reversingEntries, 1);

  failures.treasury = null; // زال سبب الفشل
  const retry = await deleteExpenseWithReversal(steps);
  assert.strictEqual(retry.ok, true);
  // القيد الأصلي صار reversed فلم يُنشأ قيد عكسي ثانٍ
  assert.strictEqual(state.reversingEntries, 1);
  assert.strictEqual(state.treasuryStatus, "cancelled");
  assert.strictEqual(state.expenseExists, false);
});

await test("فشل حذف الصف أخيرًا: إعادة المحاولة آمنة بلا عكس أو إلغاء مكرر", async () => {
  const failures = { delete: "تعذّر حذف المصروف" };
  const { state, steps } = paidExpense(failures);
  const first = await deleteExpenseWithReversal(steps);
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.stage, "delete");

  failures.delete = null;
  const retry = await deleteExpenseWithReversal(steps);
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(state.reversingEntries, 1);
  assert.strictEqual(state.expenseExists, false);
});

await test("مصروف بلا قيد ولا حركة (غير مدفوع/معلّق): يُحذف مباشرة", async () => {
  const { state, steps } = paidExpense();
  state.entryStatus = "none";
  state.treasuryStatus = "none";
  const r = await deleteExpenseWithReversal(steps);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(state.reversingEntries, 0);
  assert.strictEqual(state.expenseExists, false);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
