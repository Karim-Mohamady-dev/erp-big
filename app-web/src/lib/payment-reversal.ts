/**
 * منطق عكس الدفعات النقي (بلا Supabase) — مرآة reversePayment في
 * core/domain.js: الدفعة المكتملة فقط تُعكس، ومدفوع الفاتورة ينقص
 * بمبلغها، وحالتها ترجع «صادرة/مستلمة» عند صفر أو «مدفوعة جزئيًا»
 * عند بقاء جزء. الحساب بالسنتات لتفادي أخطاء الكسور العشرية.
 * في قاعدة البيانات تُعلَّم الدفعة المعكوسة `cancelled` مع قيد عكسي
 * (لا حذف) — انظر خريطة Supabase في core/repository.js؛ لذلك لا
 * حاجة لأي migration: حالة `cancelled` موجودة أصلًا في قيد
 * payments.status، والخزينة والوكلاء يحسبان `completed` فقط.
 */

export function canReversePayment(payment: {
  status: string;
  expense_id?: string | null;
}): boolean {
  // دفعات المصروفات لا تُعكس من هنا: لا شاشة تنشئها بعد، وعكسها
  // دون تحديث المصروف المرتبط يفصل السجلات عن بعضها.
  return payment.status === "completed" && !payment.expense_id;
}

export interface InvoiceAfterReversal {
  newPaidAmount: number;
  status: string;
  /** المدفوع المسجَّل كان أقل من مبلغ الدفعة (بيانات غير متسقة) فقُصّ عند صفر. */
  clamped: boolean;
}

export function invoiceAfterPaymentReversal(opts: {
  kind: "sales" | "purchases";
  total: number;
  paidAmount: number;
  amount: number;
}): InvoiceAfterReversal {
  const totalCents = Math.round(Number(opts.total) * 100);
  const paidCents = Math.round(Number(opts.paidAmount) * 100);
  const amountCents = Math.round(Number(opts.amount) * 100);
  const rawNewPaidCents = paidCents - amountCents;
  const newPaidCents = Math.max(0, rawNewPaidCents);
  const status =
    newPaidCents <= 0
      ? opts.kind === "sales"
        ? "issued"
        : "received"
      : totalCents > 0 && newPaidCents >= totalCents
        ? "paid"
        : "partially_paid";
  return {
    newPaidAmount: newPaidCents / 100,
    status,
    clamped: rawNewPaidCents < 0,
  };
}

/** ملاحظة تدقيق تُلحق بملاحظات الدفعة عند عكسها (لا تُمسح الملاحظة الأصلية). */
export function reversedPaymentNotes(
  existing: string | null | undefined,
  date: string,
  reason?: string,
): string {
  const mark = `[عُكست الدفعة في ${date}${reason?.trim() ? ` — ${reason.trim()}` : ""}]`;
  return existing?.trim() ? `${existing.trim()} ${mark}` : mark;
}
