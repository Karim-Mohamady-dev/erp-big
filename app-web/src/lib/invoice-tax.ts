/**
 * نسبة ضريبة سطر الفاتورة: نسبة المنتج تتغلب فقط إن كانت مضبوطة
 * صراحةً (أكبر من صفر)؛ غير ذلك تُستخدم نسبة الشركة الافتراضية من
 * الإعدادات — حتى لا يصفّر منتجٌ بلا ضريبة مضبوطة ضريبةَ السطر.
 */
export function resolveLineTax(
  productTaxRate: number | string | null | undefined,
  companyTaxRate: number,
): number {
  const productTax = Number(productTaxRate);
  if (Number.isFinite(productTax) && productTax > 0) return productTax;
  return Number.isFinite(companyTaxRate) && companyTaxRate >= 0
    ? companyTaxRate
    : 14;
}
