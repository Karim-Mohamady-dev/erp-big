"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, round2, today } from "@/lib/format";
import { postJournalEntry } from "@/lib/accounting";
import { STATUS_AR, type Invoice } from "@/lib/types";

export default function InvoiceList({ kind }: { kind: "sales" | "purchases" }) {
  const { company } = useCompany();
  const [rows, setRows] = useState<(Invoice & { party_name: string })[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const table = kind === "sales" ? "sales_invoices" : "purchase_invoices";
  const partyTable = kind === "sales" ? "customers" : "suppliers";
  const partyKey = kind === "sales" ? "customer_id" : "supplier_id";

  const load = useCallback(async () => {
    if (!company) return;
    setLoading(true);
    const supabase = getSupabase();
    const [{ data: invoices, error: err }, { data: parties }] =
      await Promise.all([
        supabase
          .from(table)
          .select("*")
          .eq("company_id", company.id)
          .order("created_at", { ascending: false }),
        supabase.from(partyTable).select("id, name").eq("company_id", company.id),
      ]);
    if (err) setError(err.message);
    const names = new Map(
      (parties ?? []).map((p: { id: string; name: string }) => [p.id, p.name]),
    );
    setRows(
      ((invoices as Invoice[]) ?? []).map((inv) => ({
        ...inv,
        party_name:
          names.get(String(inv[partyKey as keyof Invoice] ?? "")) ?? "—",
      })),
    );
    setLoading(false);
  }, [company, table, partyTable, partyKey]);

  useEffect(() => {
    void load();
  }, [load]);

  async function recordPayment(inv: Invoice) {
    if (!company) return;
    const remaining = round2(Number(inv.total) - Number(inv.paid_amount));
    const raw = prompt(
      `المتبقي ${money(remaining)} — اكتب مبلغ الدفعة:`,
      String(remaining),
    );
    if (raw === null) return;
    const amount = round2(Number(raw));
    if (!amount || amount <= 0 || amount > remaining + 0.005) {
      setError("مبلغ غير صحيح أو أكبر من المتبقي");
      return;
    }
    const method = confirm("الدفع نقدًا؟ (إلغاء = تحويل بنكي)") ? "cash" : "bank";
    const supabase = getSupabase();
    const partyId = String(inv[partyKey as keyof Invoice]);
    const { data: payment, error: payErr } = await supabase
      .from("payments")
      .insert({
        company_id: company.id,
        direction: kind === "sales" ? "receipt" : "payment",
        [partyKey]: partyId,
        [kind === "sales" ? "sales_invoice_id" : "purchase_invoice_id"]: inv.id,
        amount,
        payment_date: today(),
        method,
        status: "completed",
      })
      .select("id")
      .single();
    if (payErr) {
      setError(payErr.message);
      return;
    }
    const newPaid = round2(Number(inv.paid_amount) + amount);
    const status =
      newPaid >= Number(inv.total) - 0.005 ? "paid" : "partially_paid";
    await supabase
      .from(table)
      .update({ paid_amount: newPaid, status })
      .eq("id", inv.id);

    const cashCode = method === "cash" ? "1010" : "1020";
    const { error: jeErr } = await postJournalEntry({
      companyId: company.id,
      description: `${kind === "sales" ? "تحصيل" : "سداد"} فاتورة ${inv.invoice_number}`,
      referenceType: "payment",
      referenceId: payment.id,
      lines:
        kind === "sales"
          ? [
              { code: cashCode, debit: amount, credit: 0 },
              { code: "1030", debit: 0, credit: amount, customer_id: partyId },
            ]
          : [
              { code: "2010", debit: amount, credit: 0, supplier_id: partyId },
              { code: cashCode, debit: 0, credit: amount },
            ],
    });
    if (jeErr) setError(`سُجلت الدفعة لكن فشل القيد: ${jeErr}`);
    await load();
  }

  const title = kind === "sales" ? "فواتير المبيعات" : "فواتير المشتريات";
  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");

  return (
    <div>
      <h1 className="page">{title}</h1>
      <p className="sub">
        {kind === "sales"
          ? "فواتيرك لعملائك وحالة تحصيلها"
          : "فواتير مورديك وحالة سدادها"}
      </p>
      {error && <div className="error-box">{error}</div>}
      <div className="toolbar">
        <span />
        <Link className="btn" href={`/${kind}/new`}>
          + فاتورة جديدة
        </Link>
      </div>
      <div className="card">
        {loading ? (
          <div className="empty">جارٍ التحميل…</div>
        ) : rows.length === 0 ? (
          <div className="empty">لا توجد فواتير بعد — أنشئ أول فاتورة</div>
        ) : (
          <div className="table-scroll">
            <table className="data">
              <thead>
                <tr>
                  <th>الرقم</th>
                  <th>{kind === "sales" ? "العميل" : "المورد"}</th>
                  <th>التاريخ</th>
                  <th>الإجمالي</th>
                  <th>المدفوع</th>
                  <th>المتبقي</th>
                  <th>الحالة</th>
                  <th>إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((inv) => (
                  <tr key={inv.id}>
                    <td>{inv.invoice_number}</td>
                    <td>{inv.party_name}</td>
                    <td>{inv.invoice_date}</td>
                    <td>{money(inv.total, cur)}</td>
                    <td>{money(inv.paid_amount, cur)}</td>
                    <td>{money(inv.remaining_amount, cur)}</td>
                    <td>
                      <span
                        className={`badge ${inv.status === "paid" ? "" : inv.status === "cancelled" ? "bad" : "warn"}`}
                      >
                        {STATUS_AR[inv.status] ?? inv.status}
                      </span>
                    </td>
                    <td>
                      {Number(inv.remaining_amount) > 0 &&
                        inv.status !== "cancelled" && (
                          <button
                            className="btn ghost small"
                            onClick={() => void recordPayment(inv)}
                          >
                            تسجيل دفعة
                          </button>
                        )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
