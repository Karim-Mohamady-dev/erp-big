/**
 * اختبارات عكس صرف الرواتب (تعرف مصروف المسير + ترتيب العكس) —
 * node + assert بلا تبعيات، على نمط expense-deletion.test.mjs.
 * التشغيل من app-web: npm test
 *
 * المحاكاة تحاكي دلالات الخطوات الحقيقية: reverseJournalEntries
 * يعكس posted فقط ويعلّم الأصل reversed فلا عكس مكرر عند إعادة
 * المحاولة، وإلغاء الخزينة يمس completed فقط، وإرجاع المسير
 * مشروط ببقائه paid.
 */
import assert from "node:assert";
import {
  canReversePayrollRun,
  findPayrollRunExpenses,
  isPayrollRunExpense,
  payrollExpenseDeleteBlockMessage,
  payrollPeriodLabel,
  reversePayrollRunPayment,
} from "./payroll-reversal.ts";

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

const payrollExpense = (over = {}) => ({
  id: "exp-1",
  category: "رواتب",
  description: "رواتب ديسمبر 2026",
  status: "paid",
  amount: 21000,
  ...over,
});

await test("تسمية الفترة كما ينشئها الصرف", () => {
  assert.strictEqual(payrollPeriodLabel("2026-12-01"), "رواتب ديسمبر 2026");
  assert.strictEqual(payrollPeriodLabel("2027-01-01"), "رواتب يناير 2027");
});

await test("تعرف مصروف المسير: البصمة الكاملة فقط", () => {
  assert.strictEqual(isPayrollRunExpense(payrollExpense()), true);
  assert.strictEqual(
    isPayrollRunExpense(payrollExpense({ description: " رواتب مايو 2026 " })),
    true,
  );
  // مصروف يدوي بتصنيف رواتب ووصف حر: لا يُمنع حذفه
  assert.strictEqual(
    isPayrollRunExpense(payrollExpense({ description: "رواتب موظفين" })),
    false,
  );
  assert.strictEqual(
    isPayrollRunExpense(payrollExpense({ description: "رواتب ديسمبر" })),
    false,
  );
  assert.strictEqual(
    isPayrollRunExpense(
      payrollExpense({ description: "رواتب شهر ديسمبر 2026" }),
    ),
    false,
  );
  // تصنيف آخر أو حالة غير مدفوعة: ليس مصروف صرف مسير
  assert.strictEqual(
    isPayrollRunExpense(payrollExpense({ category: "أخرى" })),
    false,
  );
  assert.strictEqual(
    isPayrollRunExpense(payrollExpense({ status: "unpaid" })),
    false,
  );
  assert.strictEqual(
    isPayrollRunExpense(payrollExpense({ status: "pending_approval" })),
    false,
  );
});

await test("رسالة منع الحذف توجه لشاشة الرواتب وتقول لم يُحذف شيء", () => {
  const msg = payrollExpenseDeleteBlockMessage("رواتب ديسمبر 2026");
  assert.ok(msg.includes("شاشة الرواتب"));
  assert.ok(msg.includes("عكس صرف الرواتب"));
  assert.ok(msg.includes("لم يُحذف شيء"));
});

await test("العكس لمسير مدفوع فقط", () => {
  assert.strictEqual(canReversePayrollRun("paid"), true);
  for (const s of ["draft", "approved", "cancelled"])
    assert.strictEqual(canReversePayrollRun(s), false);
});

await test("مطابقة مصروف مسير بعينه: التسمية والمبلغ والحالة", () => {
  const rows = [
    payrollExpense(),
    payrollExpense({ id: "exp-2", amount: 20000 }), // مبلغ مختلف
    payrollExpense({ id: "exp-3", description: "رواتب نوفمبر 2026" }),
    payrollExpense({ id: "exp-4", status: "cancelled" }),
    payrollExpense({ id: "exp-5", description: "رواتب موظفين" }),
  ];
  const found = findPayrollRunExpenses(rows, {
    label: "رواتب ديسمبر 2026",
    totalNet: 21000,
  });
  assert.deepStrictEqual(found.map((e) => e.id), ["exp-1"]);
  // كسور عشرية تُقارن بالسنتات
  assert.strictEqual(
    findPayrollRunExpenses([payrollExpense({ amount: 21000.1 })], {
      label: "رواتب ديسمبر 2026",
      totalNet: 21000.1,
    }).length,
    1,
  );
  // لا مصروف (حُذف بالثغرة القديمة/فشل إنشاؤه): صفر، والعكس يكمل بالقيد
  assert.strictEqual(
    findPayrollRunExpenses([], { label: "رواتب ديسمبر 2026", totalNet: 1 })
      .length,
    0,
  );
  // أكثر من واحد: التباس يوقفه المتصل قبل أي كتابة
  assert.strictEqual(
    findPayrollRunExpenses([payrollExpense(), payrollExpense({ id: "x" })], {
      label: "رواتب ديسمبر 2026",
      totalNet: 21000,
    }).length,
    2,
  );
});

/** حالة مسير مدفوع: قيد مرحَّل + حركة خزينة + مصروف + بنود مدفوعة. */
function paidRun(failures = {}) {
  const state = {
    order: [],
    entryStatus: "posted", // posted → reversed عند العكس
    reversingEntries: 0,
    treasuryStatus: "completed", // completed → cancelled
    expenseExists: true,
    itemsStatus: "paid", // paid → pending
    runStatus: "paid", // paid → draft أخيرًا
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
      state.order.push("expense");
      if (failures.expense) return failures.expense;
      state.expenseExists = false;
      return null;
    },
    resetItems: async () => {
      state.order.push("items");
      if (failures.items) return failures.items;
      state.itemsStatus = "pending";
      return null;
    },
    resetRun: async () => {
      state.order.push("run");
      if (failures.run) return failures.run;
      // مشروط ببقاء المسير مدفوعًا — حارس العكس المزدوج
      if (state.runStatus !== "paid") return "المسير ليس مدفوعًا";
      state.runStatus = "draft";
      return null;
    },
  };
  return { state, steps };
}

await test("عكس كامل: قيد ثم خزينة ثم مصروف ثم بنود ثم مسودة", async () => {
  const { state, steps } = paidRun();
  const r = await reversePayrollRunPayment(steps);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(state.order, [
    "journal",
    "treasury",
    "expense",
    "items",
    "run",
  ]);
  assert.strictEqual(state.entryStatus, "reversed");
  assert.strictEqual(state.treasuryStatus, "cancelled");
  assert.strictEqual(state.expenseExists, false);
  assert.strictEqual(state.itemsStatus, "pending");
  assert.strictEqual(state.runStatus, "draft");
});

await test("فشل عكس القيد: لا خطوة بعده والمسير يبقى مدفوعًا", async () => {
  const { state, steps } = paidRun({ journal: "تعذّر ترحيل القيد العكسي" });
  const r = await reversePayrollRunPayment(steps);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.stage, "journal");
  assert.deepStrictEqual(state.order, ["journal"]);
  assert.strictEqual(state.treasuryStatus, "completed");
  assert.strictEqual(state.expenseExists, true);
  assert.strictEqual(state.runStatus, "paid");
});

await test("فشل الخزينة بعد عكس القيد: إعادة المحاولة لا تعكس مرتين", async () => {
  const failures = { treasury: "تعذّر إلغاء حركة الخزينة" };
  const { state, steps } = paidRun(failures);
  const first = await reversePayrollRunPayment(steps);
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.stage, "treasury");
  assert.strictEqual(state.runStatus, "paid"); // زر العكس يبقى ظاهرًا
  assert.strictEqual(state.reversingEntries, 1);

  failures.treasury = null;
  const retry = await reversePayrollRunPayment(steps);
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(state.reversingEntries, 1);
  assert.strictEqual(state.runStatus, "draft");
});

await test("فشل حذف المصروف/البنود/المسير: توقف صريح وإعادة محاولة آمنة", async () => {
  for (const stage of ["expense", "items", "run"]) {
    const failures = { [stage]: "فشل مؤقت" };
    const { state, steps } = paidRun(failures);
    const first = await reversePayrollRunPayment(steps);
    assert.strictEqual(first.ok, false);
    assert.strictEqual(first.stage, stage);
    assert.strictEqual(state.runStatus, "paid");
    failures[stage] = null;
    const retry = await reversePayrollRunPayment(steps);
    assert.strictEqual(retry.ok, true);
    assert.strictEqual(state.reversingEntries, 1);
    assert.strictEqual(state.runStatus, "draft");
  }
});

await test("عكس ثانٍ بعد نجاح الأول: إرجاع المسير يرفض (ليس مدفوعًا)", async () => {
  const { state, steps } = paidRun();
  assert.strictEqual((await reversePayrollRunPayment(steps)).ok, true);
  // الشاشة ترفض قبل البدء بـ canReversePayrollRun، وحتى لو وصلت
  // الخطوات فإرجاع المسير المشروط يرفض ولا قيد عكسي ثانٍ يُنشأ
  const again = await reversePayrollRunPayment(steps);
  assert.strictEqual(again.ok, false);
  assert.strictEqual(again.stage, "run");
  assert.strictEqual(state.reversingEntries, 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
