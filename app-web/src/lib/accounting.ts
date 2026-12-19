import { getSupabase } from "./supabase";
import { round2 } from "./format";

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
  const { data: entry, error: entryErr } = await supabase
    .from("journal_entries")
    .insert({
      company_id: opts.companyId,
      entry_number: entryNumber,
      entry_date: opts.entryDate ?? new Date().toISOString().slice(0, 10),
      description: opts.description,
      reference_type: opts.referenceType,
      reference_id: opts.referenceId,
      status: "posted",
      total_debit: totalDebit,
      total_credit: totalCredit,
      posted_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (entryErr) return { error: entryErr.message };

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
  if (linesErr) return { error: linesErr.message };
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
