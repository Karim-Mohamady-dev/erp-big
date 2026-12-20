import { getSupabase } from "./supabase";
import { round2, today } from "./format";
import {
  canReversePayment,
  invoiceAfterPaymentReversal,
  reversedPaymentNotes,
} from "./payment-reversal";

/**
 * ترحيل قيود مزدوجة مبسّط (منقول من core/accounting.js إلى TypeScript).
 * أكواد الحسابات من دليل الحسابات المزروع بـ seed_company_defaults:
 * 1010 صندوق، 1020 بنوك، 1030 عملاء، 1040 مخزون، 2010 موردون،
 * 2020 ضرائب مستحقة، 4010 مبيعات، 5010 تكلفة بضاعة مباعة، 5090 مصروفات أخرى.
 */

export interface JournalLineInput {
  code: string;
  debit: number;
  credit: number;
  customer_id?: string | null;
  supplier_id?: string | null;
  description?: string;
}

export async function postJournalEntry(opts: {
  companyId: string;
  description: string;
  referenceType: string;
  referenceId: string;
  entryDate?: string;
  lines: JournalLineInput[];
}): Promise<{ error: string | null; entryId?: string }> {
  const supabase = getSupabase();
  const lines = opts.lines.filter((l) => round2(l.debit) > 0 || round2(l.credit) > 0);
  const totalDebit = round2(lines.reduce((s, l) => s + l.debit, 0));
  const totalCredit = round2(lines.reduce((s, l) => s + l.credit, 0));
  if (lines.length < 2 || Math.abs(totalDebit - totalCredit) > 0.005) {
    return { error: `قيد غير متوازن: مدين ${totalDebit} / دائن ${totalCredit}` };
  }

  const codes = [...new Set(lines.map((l) => l.code))];
  const { data: accounts, error: accErr } = await supabase
    .from("chart_of_accounts")
    .select("id, code")
    .eq("company_id", opts.companyId)
    .in("code", codes);
  if (accErr) return { error: accErr.message };
  const byCode = new Map(
    (accounts ?? []).map((a: { id: string; code: string }) => [a.code, a.id]),
  );
  for (const c of codes) {
    if (!byCode.has(c)) return { error: `الحساب ${c} غير موجود في دليل الحسابات` };
  }

  const entryNumber = `JE-${Date.now().toString(36).toUpperCase()}`;
  // عقد المخطط (trigger validate_journal_entry_balance): القيد يُنشأ
  // مسودة، تُضاف سطوره، ثم يُرحَّل بتحديث status إلى 'posted' فيتحقق
  // الـ trigger من وجود السطور وتوازنها ويضبط الإجماليات وposted_at.
  // الإدخال المباشر بـ 'posted' كان يتجاوز هذا التحقق تمامًا.
  const { data: entry, error: entryErr } = await supabase
    .from("journal_entries")
    .insert({
      company_id: opts.companyId,
      entry_number: entryNumber,
      entry_date: opts.entryDate ?? today(),
      description: opts.description,
      reference_type: opts.referenceType,
      reference_id: opts.referenceId,
      status: "draft",
      total_debit: totalDebit,
      total_credit: totalCredit,
    })
    .select("id")
    .single();
  if (entryErr) return { error: entryErr.message };

  // عند فشل أي خطوة تالية نحذف المسودة (سياسة الحذف تسمح بالمسودة)
  // حتى لا يتبقى قيد يتيم بلا سطور أو غير مرحَّل.
  const discardDraft = async () => {
    await supabase
      .from("journal_entries")
      .delete()
      .eq("id", entry.id)
      .eq("company_id", opts.companyId)
      .eq("status", "draft");
  };

  const { error: linesErr } = await supabase.from("journal_lines").insert(
    lines.map((l) => ({
      company_id: opts.companyId,
      entry_id: entry.id,
      account_id: byCode.get(l.code),
      debit: round2(l.debit),
      credit: round2(l.credit),
      customer_id: l.customer_id ?? null,
      supplier_id: l.supplier_id ?? null,
      description: l.description ?? opts.description,
    })),
  );
  if (linesErr) {
    await discardDraft();
    return { error: linesErr.message };
  }

  const { data: posted, error: postErr } = await supabase
    .from("journal_entries")
    .update({ status: "posted" })
    .eq("id", entry.id)
    .eq("company_id", opts.companyId)
    .eq("status", "draft")
    .select("id");
  if (postErr || !posted?.length) {
    await discardDraft();
    return {
      error: postErr?.message ?? "تعذّر ترحيل القيد (ربما لا تملك الصلاحية)",
    };
  }
  return { error: null, entryId: entry.id };
}

export function salesInvoiceLines(opts: {
  total: number;
  netSubtotal: number;
  tax: number;
  cogs: number;
  customerId: string;
}): JournalLineInput[] {
  return [
    { code: "1030", debit: opts.total, credit: 0, customer_id: opts.customerId },
    { code: "4010", debit: 0, credit: opts.netSubtotal },
    { code: "2020", debit: 0, credit: opts.tax },
    ...(opts.cogs > 0
      ? [
          { code: "5010", debit: opts.cogs, credit: 0 },
          { code: "1040", debit: 0, credit: opts.cogs },
        ]
      : []),
  ];
}

export function purchaseInvoiceLines(opts: {
  total: number;
  netSubtotal: number;
  tax: number;
  supplierId: string;
}): JournalLineInput[] {
  return [
    { code: "1040", debit: opts.netSubtotal, credit: 0 },
    { code: "2020", debit: opts.tax, credit: 0 },
    { code: "2010", debit: 0, credit: opts.total, supplier_id: opts.supplierId },
  ];
}

/** حساب النقدية/البنك حسب طريقة الدفع: النقدي والمحفظة صندوق، والباقي بنوك. */
export function cashCodeForMethod(method: string): string {
  return method === "cash" || method === "wallet" ? "1010" : "1020";
}

/**
 * عكس كل القيود المرحَّلة المرتبطة بمستند (المبدأ: عكس بقيد، لا حذف).
 * يُرجع تحذيرات بما لم يكتمل للمراجعة اليدوية، ولا يرمي استثناءات.
 */
export async function reverseJournalEntries(opts: {
  companyId: string;
  referenceType: string;
  referenceId: string;
  description: string;
  reversalReferenceType?: string;
}): Promise<string[]> {
  const warnings: string[] = [];
  const supabase = getSupabase();
  const { data: entries, error: jeErr } = await supabase
    .from("journal_entries")
    .select("id, description")
    .eq("company_id", opts.companyId)
    .eq("reference_type", opts.referenceType)
    .eq("reference_id", opts.referenceId)
    .eq("status", "posted")
    .is("reversed_entry_id", null);
  if (jeErr) return [`تعذّر فحص القيود المرتبطة: ${jeErr.message}`];

  for (const entry of entries ?? []) {
    const { data: lines, error: linesErr } = await supabase
      .from("journal_lines")
      .select("account_id, debit, credit, customer_id, supplier_id")
      .eq("entry_id", entry.id);
    if (linesErr || !lines?.length) {
      warnings.push(
        `تعذّرت قراءة سطور القيد الأصلي: ${linesErr?.message ?? "لا سطور"}`,
      );
      continue;
    }
    const accountIds = [...new Set(lines.map((l) => l.account_id))];
    const { data: accounts } = await supabase
      .from("chart_of_accounts")
      .select("id, code")
      .eq("company_id", opts.companyId)
      .in("id", accountIds);
    const codeById = new Map(
      ((accounts as { id: string; code: string }[]) ?? []).map((a) => [
        a.id,
        a.code,
      ]),
    );
    if (accountIds.some((id) => !codeById.has(id))) {
      warnings.push("تعذّر عكس القيد: حساب غير موجود في دليل الحسابات.");
      continue;
    }
    const { error: revErr, entryId } = await postJournalEntry({
      companyId: opts.companyId,
      description: opts.description,
      referenceType: opts.reversalReferenceType ?? `${opts.referenceType}_reversal`,
      referenceId: opts.referenceId,
      lines: lines.map((l) => ({
        code: codeById.get(l.account_id) as string,
        debit: Number(l.credit),
        credit: Number(l.debit),
        customer_id: l.customer_id,
        supplier_id: l.supplier_id,
      })),
    });
    if (revErr || !entryId) {
      warnings.push(`تعذّر ترحيل القيد العكسي: ${revErr ?? "خطأ غير معروف"}`);
      continue;
    }
    const { error: markErr } = await supabase
      .from("journal_entries")
      .update({ status: "reversed", reversed_entry_id: entryId })
      .eq("id", entry.id);
    if (markErr)
      warnings.push(
        `رُحِّل القيد العكسي لكن تعذّر تعليم القيد الأصلي كمعكوس: ${markErr.message}`,
      );
  }
  return warnings;
}

/**
 * رقم فاتورة تسلسلي لكل شركة: بادئة من الإعدادات
 * (invoice_prefix للمبيعات — مزروعة "INV-" — وpurchase_invoice_prefix
 * للمشتريات، افتراضي "PUR-") + أكبر لاحقة رقمية موجودة + 1،
 * أو عدد الفواتير + 1 إن لم توجد لاحقات رقمية.
 * ملحوظة: ليس ذرّيًا؛ عند تعارض الرقم (unique) يعيد النموذج المحاولة.
 */
export async function nextInvoiceNumber(
  companyId: string,
  kind: "sales" | "purchases",
): Promise<string> {
  const supabase = getSupabase();
  const table = kind === "sales" ? "sales_invoices" : "purchase_invoices";
  const settingKey =
    kind === "sales" ? "invoice_prefix" : "purchase_invoice_prefix";
  const fallbackPrefix = kind === "sales" ? "INV-" : "PUR-";
  const [{ data: setting }, { data: rows }] = await Promise.all([
    supabase
      .from("settings")
      .select("value")
      .eq("company_id", companyId)
      .eq("key", settingKey)
      .maybeSingle(),
    supabase.from(table).select("invoice_number").eq("company_id", companyId),
  ]);
  const prefix =
    typeof setting?.value === "string" && setting.value.trim()
      ? setting.value.trim()
      : fallbackPrefix;
  let maxSuffix = 0;
  for (const row of rows ?? []) {
    const m = String(row.invoice_number).match(/(\d+)\s*$/);
    // اللاحقات الطويلة جدًا (أرقام مولّدة بالوقت قديمًا) لا تُحتسب تسلسلًا
    if (m && m[1].length <= 6) maxSuffix = Math.max(maxSuffix, Number(m[1]));
  }
  const next = Math.max(maxSuffix, rows?.length ?? 0) + 1;
  return `${prefix}${String(next).padStart(4, "0")}`;
}

/** سطور قيد صرف الرواتب: مصروف رواتب إجمالي مقابل نقدية وضرائب ورواتب مستحقة. */
export function payrollLines(opts: {
  totalGross: number;
  totalNet: number;
  totalTaxInsurance: number;
  totalDeductions: number;
  method: string;
}): JournalLineInput[] {
  return [
    { code: "5020", debit: opts.totalGross, credit: 0 },
    { code: cashCodeForMethod(opts.method), debit: 0, credit: opts.totalNet },
    { code: "2020", debit: 0, credit: opts.totalTaxInsurance },
    { code: "2030", debit: 0, credit: opts.totalDeductions },
  ];
}

export interface ReversePaymentResult {
  /** false = رُفض العكس قبل أي كتابة (مكرر/غير مكتملة/مرتبطة بمصروف). */
  ok: boolean;
  error?: string;
  /** خطوات تابعة لم تكتمل بعد بدء العكس — للمراجعة اليدوية، لا إعادة تلقائية. */
  warnings: string[];
}

/**
 * عكس دفعة مكتملة (مرآة reversePayment في core/domain.js):
 * تُعلَّم الدفعة `cancelled` مع ملاحظة تدقيق (لا حذف — الحالة موجودة
 * في المخطط فلا migration)، ويُعكس قيدها بقيد عكسي، وينقص مدفوع
 * الفاتورة المرتبطة وتتحدث حالتها؛ بعدها يمكن إلغاء الفاتورة.
 * الخزينة والوكلاء يحسبان `completed` فقط فتخرج الدفعة من الرصيد.
 *
 * الحارس ضد العكس المزدوج ذرّي: تحديث مشروط بـ status='completed' —
 * من يسبق يكسب، والثاني لا يجد صفًا فيُرفض قبل أي قيد. الخطوات
 * ليست معاملة واحدة (لا RPC بعد): فشل خطوة تابعة يظهر تحذيرًا
 * صريحًا بما لم يكتمل للمراجعة اليدوية، على نمط الاعتمادات.
 */
export async function reversePayment(opts: {
  companyId: string;
  paymentId: string;
  reason?: string;
}): Promise<ReversePaymentResult> {
  const supabase = getSupabase();
  const { data: payment, error: payErr } = await supabase
    .from("payments")
    .select(
      "id, direction, sales_invoice_id, purchase_invoice_id, expense_id, amount, status, notes",
    )
    .eq("id", opts.paymentId)
    .eq("company_id", opts.companyId)
    .maybeSingle();
  if (payErr) return { ok: false, error: payErr.message, warnings: [] };
  if (!payment)
    return { ok: false, error: "الدفعة غير موجودة", warnings: [] };
  if (payment.expense_id)
    return {
      ok: false,
      error: "دفعة مرتبطة بمصروف — عكسها غير متاح من هذه الشاشة بعد",
      warnings: [],
    };
  if (!canReversePayment(payment))
    return {
      ok: false,
      error:
        payment.status === "cancelled"
          ? "هذه الدفعة عُكست من قبل — لا يمكن عكسها مرة ثانية"
          : `هذه الدفعة ليست مكتملة (حالتها: ${payment.status}) — لا يمكن عكسها`,
      warnings: [],
    };

  // الفاتورة المرتبطة (إن وجدت) تُقرأ طازجة قبل أي كتابة
  const kind = payment.sales_invoice_id
    ? "sales"
    : payment.purchase_invoice_id
      ? "purchases"
      : null;
  const invoiceId = payment.sales_invoice_id ?? payment.purchase_invoice_id;
  let invoice: {
    id: string;
    invoice_number: string;
    total: number;
    paid_amount: number;
    status: string;
  } | null = null;
  if (kind && invoiceId) {
    const { data, error: invErr } = await supabase
      .from(kind === "sales" ? "sales_invoices" : "purchase_invoices")
      .select("id, invoice_number, total, paid_amount, status")
      .eq("id", invoiceId)
      .eq("company_id", opts.companyId)
      .maybeSingle();
    if (invErr) return { ok: false, error: invErr.message, warnings: [] };
    if (!data)
      return {
        ok: false,
        error: "الفاتورة المرتبطة بالدفعة غير موجودة — لم يُعكس شيء",
        warnings: [],
      };
    invoice = data;
  }

  // 1) حجز العكس ذرّيًا: مكتملة → ملغاة (معكوسة) بملاحظة تدقيق
  const { data: claimed, error: claimErr } = await supabase
    .from("payments")
    .update({
      status: "cancelled",
      notes: reversedPaymentNotes(payment.notes, today(), opts.reason),
    })
    .eq("id", payment.id)
    .eq("company_id", opts.companyId)
    .eq("status", "completed")
    .select("id");
  if (claimErr) return { ok: false, error: claimErr.message, warnings: [] };
  if (!claimed?.length)
    return {
      ok: false,
      error: "هذه الدفعة عُكست من قبل — لا يمكن عكسها مرة ثانية",
      warnings: [],
    };

  const warnings: string[] = [];

  // 2) عكس قيد الدفعة بقيد عكسي (لا حذف)
  const label = invoice
    ? `فاتورة ${invoice.invoice_number}`
    : payment.direction === "receipt"
      ? "سند قبض"
      : "سند صرف";
  warnings.push(
    ...(await reverseJournalEntries({
      companyId: opts.companyId,
      referenceType: "payment",
      referenceId: payment.id,
      description: `عكس دفعة ${label}${opts.reason?.trim() ? `: ${opts.reason.trim()}` : ""}`,
      reversalReferenceType: "payment_reversal",
    })),
  );

  // 3) إنقاص مدفوع الفاتورة وتحديث حالتها (الملغاة تبقى ملغاة)
  if (kind && invoice) {
    const after = invoiceAfterPaymentReversal({
      kind,
      total: Number(invoice.total),
      paidAmount: Number(invoice.paid_amount),
      amount: Number(payment.amount),
    });
    if (after.clamped)
      warnings.push(
        `مدفوع فاتورة ${invoice.invoice_number} المسجَّل كان أقل من مبلغ الدفعة — صُفِّر المدفوع، راجع الفاتورة يدويًا`,
      );
    if (invoice.status === "cancelled")
      warnings.push(
        `فاتورة ${invoice.invoice_number} ملغاة أصلًا — خُفِّض مدفوعها دون تغيير حالتها، راجعها يدويًا`,
      );
    const { data: updated, error: updErr } = await supabase
      .from(kind === "sales" ? "sales_invoices" : "purchase_invoices")
      .update({
        paid_amount: after.newPaidAmount,
        status: invoice.status === "cancelled" ? "cancelled" : after.status,
      })
      .eq("id", invoice.id)
      .eq("company_id", opts.companyId)
      .select("id");
    if (updErr)
      warnings.push(
        `عُكست الدفعة وقيدها لكن تعذّر تحديث مدفوع فاتورة ${invoice.invoice_number}: ${updErr.message} — حدّثه يدويًا`,
      );
    else if (!updated?.length)
      warnings.push(
        `عُكست الدفعة وقيدها لكن تعذّر تحديث مدفوع فاتورة ${invoice.invoice_number} (ربما لا تملك الصلاحية) — حدّثه يدويًا`,
      );
  }

  return { ok: true, warnings };
}
