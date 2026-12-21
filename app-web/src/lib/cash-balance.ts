/**
 * رصيد النقدية/البنك من حركات الخزينة (منطق نقي بلا Supabase) —
 * لتحذير غير مانع قبل أي صرف يجعل الرصيد سالبًا. الشركات الصغيرة
 * تسحب على المكشوف أحيانًا، فالتحذير للتنبيه فقط ولا يمنع التنفيذ.
 *
 * تجميع الطرق يطابق cashCodeForMethod في accounting.ts:
 * cash/wallet ← حساب النقدية 1010، وغيرها (bank/transfer/card…)
 * ← حساب البنوك 1020. تُحتسب الحركات المكتملة فقط (completed) —
 * المعكوسة (cancelled) خارجة من الرصيد كما في صفحة الخزينة.
 * ملحوظة: الرصيد هنا من حركات payments فقط، وهو نفس أساس رصيد
 * الخزينة المعروض؛ أي رصيد افتتاحي مرحَّل بقيد دون حركة خزينة
 * لا يدخل فيه.
 */

export interface CashMovement {
  direction: string;
  method: string;
  amount: number | string;
  status: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** حساب النقدية/البنك الذي تخصم منه طريقة الدفع (1010 أو 1020). */
export function cashAccountForMethod(method: string): "1010" | "1020" {
  return method === "cash" || method === "wallet" ? "1010" : "1020";
}

/** اسم الحساب بالعربية لرسالة التحذير. */
export function cashAccountLabel(method: string): string {
  return cashAccountForMethod(method) === "1010" ? "النقدية" : "البنك";
}

/** رصيد حساب طريقة الدفع من الحركات المكتملة (قبض + / صرف −). */
export function cashBalance(
  movements: CashMovement[],
  method: string,
): number {
  const account = cashAccountForMethod(method);
  let balance = 0;
  for (const m of movements) {
    if (m.status !== "completed") continue;
    if (cashAccountForMethod(m.method) !== account) continue;
    const amount = Number(m.amount) || 0;
    balance += m.direction === "receipt" ? amount : -amount;
  }
  return round2(balance);
}

function fmt(n: number, currency: string): string {
  const v = round2(n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${v} ${currency}` : v;
}

/**
 * تحذير عربي غير مانع إن كان الصرف سيجعل رصيد النقدية/البنك سالبًا،
 * أو null إن كان الرصيد يكفي. لا يُستخدم لمنع التنفيذ أبدًا.
 */
export function overdraftWarning(opts: {
  movements: CashMovement[];
  method: string;
  amount: number;
  currency?: string;
}): string | null {
  const amount = round2(Number(opts.amount) || 0);
  if (amount <= 0) return null;
  const balance = cashBalance(opts.movements, opts.method);
  const after = round2(balance - amount);
  if (after >= 0) return null;
  const cur = opts.currency ?? "ج.م";
  return (
    `تنبيه: رصيد ${cashAccountLabel(opts.method)} الحالي ` +
    `${fmt(balance, cur)}، وبعد هذا الصرف سيصبح سالبًا ` +
    `(${fmt(after, cur)}). يمكنك المتابعة إن كان هذا مقصودًا.`
  );
}
