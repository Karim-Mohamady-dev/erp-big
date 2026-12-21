/**
 * اختبارات نسبة ضريبة سطر الفاتورة — node + assert بلا تبعيات.
 * التشغيل من app-web: npm test
 */
import assert from "node:assert";
import { resolveLineTax } from "./invoice-tax.ts";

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

test("منتج بلا ضريبة مضبوطة (0) لا يصفّر ضريبة الشركة 14%", () => {
  assert.equal(resolveLineTax(0, 14), 14);
});

test("منتج بضريبة null/undefined يستخدم ضريبة الشركة", () => {
  assert.equal(resolveLineTax(null, 14), 14);
  assert.equal(resolveLineTax(undefined, 14), 14);
});

test("ضريبة منتج مضبوطة صراحةً تتغلب على ضريبة الشركة", () => {
  assert.equal(resolveLineTax(5, 14), 5);
  assert.equal(resolveLineTax("14.00", 0), 14);
});

test("شركة بلا ضريبة (0) ومنتج بلا ضريبة = 0", () => {
  assert.equal(resolveLineTax(0, 0), 0);
});

test("إجمالي فاتورة 54000 قبل الضريبة بضريبة 14% = 61560", () => {
  const rate = resolveLineTax(0, 14);
  const tax = Math.round(54000 * (rate / 100) * 100) / 100;
  assert.equal(tax, 7560);
  assert.equal(54000 + tax, 61560);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
