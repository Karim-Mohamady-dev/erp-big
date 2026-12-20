/**
 * اختبارات منطق عكس الدفعات النقي — node + assert بلا تبعيات،
 * على نمط core/*.test.js. التشغيل من app-web:
 *   npm test        (أو: node src/lib/payment-reversal.test.mjs)
 * الأرقام المتوقعة محسوبة يدويًا في التعليقات.
 */
import assert from "node:assert";
import {
  canReversePayment,
  invoiceAfterPaymentReversal,
  reversedPaymentNotes,
} from "./payment-reversal.ts";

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

test("عكس الدفعة الوحيدة: مدفوع صفر والفاتورة صادرة (مبيعات) فيمكن إلغاؤها", () => {
  // فاتورة 300 مدفوعة بالكامل، عكس 300 → 0 / issued
  const r = invoiceAfterPaymentReversal({
    kind: "sales", total: 300, paidAmount: 300, amount: 300,
  });
  assert.strictEqual(r.newPaidAmount, 0);
  assert.strictEqual(r.status, "issued");
  assert.strictEqual(r.clamped, false);
});

test("عكس دفعة من دفعتين: يبقى جزء مدفوع جزئيًا", () => {
  // فاتورة 1000، مدفوع 700 (400+300)، عكس 300 → 400 / partially_paid
  const r = invoiceAfterPaymentReversal({
    kind: "sales", total: 1000, paidAmount: 700, amount: 300,
  });
  assert.strictEqual(r.newPaidAmount, 400);
  assert.strictEqual(r.status, "partially_paid");
});

test("مشتريات: عكس الكل يرجعها مستلمة لا صادرة", () => {
  const r = invoiceAfterPaymentReversal({
    kind: "purchases", total: 500, paidAmount: 500, amount: 500,
  });
  assert.strictEqual(r.newPaidAmount, 0);
  assert.strictEqual(r.status, "received");
});

test("كسور عشرية بالسنتات بلا بقايا", () => {
  // 0.30 مدفوعة، عكس 0.10 → 0.20 بالضبط لا 0.19999…
  const r = invoiceAfterPaymentReversal({
    kind: "sales", total: 0.3, paidAmount: 0.3, amount: 0.1,
  });
  assert.strictEqual(r.newPaidAmount, 0.2);
  assert.strictEqual(r.status, "partially_paid");
});

test("مدفوع مسجَّل أقل من الدفعة: يُقصّ عند صفر مع علامة clamped", () => {
  // بيانات غير متسقة: مدفوع 100 ودفعة 250 → 0 لا ‎-150‎
  const r = invoiceAfterPaymentReversal({
    kind: "sales", total: 1000, paidAmount: 100, amount: 250,
  });
  assert.strictEqual(r.newPaidAmount, 0);
  assert.strictEqual(r.status, "issued");
  assert.strictEqual(r.clamped, true);
});

test("حارس العكس المزدوج: المكتملة فقط تُعكس", () => {
  assert.strictEqual(canReversePayment({ status: "completed" }), true);
  assert.strictEqual(canReversePayment({ status: "cancelled" }), false);
  assert.strictEqual(canReversePayment({ status: "pending" }), false);
  assert.strictEqual(canReversePayment({ status: "bounced" }), false);
  // دفعة مصروف مكتملة لا تُعكس من الخزينة/الفواتير
  assert.strictEqual(
    canReversePayment({ status: "completed", expense_id: "x" }),
    false,
  );
});

test("ملاحظة العكس تُلحق ولا تمسح الأصلية", () => {
  assert.strictEqual(
    reversedPaymentNotes(null, "2026-12-19"),
    "[عُكست الدفعة في 2026-12-19]",
  );
  assert.strictEqual(
    reversedPaymentNotes("شيك 123", "2026-12-19", "ارتد الشيك"),
    "شيك 123 [عُكست الدفعة في 2026-12-19 — ارتد الشيك]",
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
