/**
 * اختبارات رصيد النقدية/البنك والتحذير من السالب — node + assert
 * بلا تبعيات، على نمط بقية اختبارات app-web. التشغيل من app-web:
 *   npm test   (أو: node src/lib/cash-balance.test.mjs)
 * الأرقام المتوقعة محسوبة يدويًا في التعليقات.
 */
import assert from "node:assert";
import {
  cashAccountForMethod,
  cashBalance,
  overdraftWarning,
} from "./cash-balance.ts";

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

const mv = (direction, method, amount, status = "completed") => ({
  direction,
  method,
  amount,
  status,
});

test("تجميع الطرق: cash/wallet نقدية، bank/transfer/card بنك", () => {
  assert.equal(cashAccountForMethod("cash"), "1010");
  assert.equal(cashAccountForMethod("wallet"), "1010");
  assert.equal(cashAccountForMethod("bank"), "1020");
  assert.equal(cashAccountForMethod("transfer"), "1020");
  assert.equal(cashAccountForMethod("card"), "1020");
});

test("الرصيد من المكتملة فقط وبحساب الطريقة وحده", () => {
  // نقدية: قبض 1000 − صرف 250 = 750 (المعكوسة 500 خارجة)
  // بنك: قبض 2000 − صرف 300 = 1700
  const rows = [
    mv("receipt", "cash", 1000),
    mv("payment", "cash", 250),
    mv("payment", "cash", 500, "cancelled"),
    mv("receipt", "bank", 2000),
    mv("payment", "transfer", 300),
  ];
  assert.equal(cashBalance(rows, "cash"), 750);
  assert.equal(cashBalance(rows, "wallet"), 750);
  assert.equal(cashBalance(rows, "bank"), 1700);
});

test("صرف في حدود الرصيد: لا تحذير", () => {
  const rows = [mv("receipt", "cash", 1000)];
  // 1000 − 1000 = 0 بالضبط: لا تحذير
  assert.equal(
    overdraftWarning({ movements: rows, method: "cash", amount: 1000 }),
    null,
  );
  assert.equal(
    overdraftWarning({ movements: rows, method: "cash", amount: 999.99 }),
    null,
  );
});

test("صرف يتجاوز الرصيد: تحذير عربي بالرصيدين ولا منع", () => {
  // رصيد نقدية 750، صرف 1000 → −250
  const rows = [mv("receipt", "cash", 1000), mv("payment", "cash", 250)];
  const w = overdraftWarning({ movements: rows, method: "cash", amount: 1000 });
  assert.ok(w && w.includes("النقدية") && w.includes("750.00"));
  assert.ok(w.includes("-250.00") && w.includes("يمكنك المتابعة"));
});

test("رصيد بنك سالب أصلًا: التحذير يذكر البنك", () => {
  // بنك: صرف 500 بلا قبض → −500، صرف 100 آخر → −600
  const rows = [mv("payment", "bank", 500)];
  const w = overdraftWarning({ movements: rows, method: "transfer", amount: 100 });
  assert.ok(w && w.includes("البنك") && w.includes("-600.00"));
});

test("مبلغ صفر أو سالب: لا تحذير", () => {
  assert.equal(
    overdraftWarning({ movements: [], method: "cash", amount: 0 }),
    null,
  );
  assert.equal(
    overdraftWarning({ movements: [], method: "cash", amount: -50 }),
    null,
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
