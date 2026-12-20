"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { dateAr, money, num, round2 } from "@/lib/format";
import { STATUS_AR, type Invoice, type Party } from "@/lib/types";

interface PrintItem {
  id: string;
  description: string;
  quantity: number;
  /** سعر الوحدة: unit_price للمبيعات وunit_cost للمشتريات في المخطط */
  unit_amount: number;
  discount_amount: number;
  tax_rate: number;
  tax_amount: number;
  line_total: number;
}

/**
 * صفحة طباعة فاتورة (مبيعات/مشتريات) بتنسيق A4 عربي نظيف.
 * الطباعة وحفظ PDF من نافذة المتصفح (window.print) مع CSS @media print
 * في globals.css يخفي القائمة الجانبية والأزرار.
 */
export default function InvoicePrint({
  kind,
  invoiceId,
}: {
  kind: "sales" | "purchases";
  invoiceId: string;
}) {
  const { company } = useCompany();
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [party, setParty] = useState<Party | null>(null);
  const [items, setItems] = useState<PrintItem[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const table = kind === "sales" ? "sales_invoices" : "purchase_invoices";
  const itemsTable =
    kind === "sales" ? "sales_invoice_items" : "purchase_invoice_items";
  const partyTable = kind === "sales" ? "customers" : "suppliers";
  const partyKey = kind === "sales" ? "customer_id" : "supplier_id";

  useEffect(() => {
    if (!company) return;
    let cancelled = false;
    void (async () => {
      setLoading(true);
      const supabase = getSupabase();
      const { data: inv, error: invErr } = await supabase
        .from(table)
        .select("*")
        .eq("id", invoiceId)
        .eq("company_id", company.id)
        .maybeSingle();
      if (cancelled) return;
      if (invErr) {
        setError(invErr.message);
        setLoading(false);
        return;
      }
      if (!inv) {
        setError("الفاتورة غير موجودة أو لا تخص الشركة الحالية");
        setLoading(false);
        return;
      }
      const invoiceRow = inv as Invoice;
      const partyId = String(invoiceRow[partyKey as keyof Invoice] ?? "");
      const [{ data: partyRow }, { data: itemRows, error: itemsErr }] =
        await Promise.all([
          supabase
            .from(partyTable)
            .select("*")
            .eq("id", partyId)
            .eq("company_id", company.id)
            .maybeSingle(),
          supabase
            .from(itemsTable)
            .select("*")
            .eq("invoice_id", invoiceId)
            .eq("company_id", company.id)
            .order("created_at", { ascending: true }),
        ]);
      if (cancelled) return;
      if (itemsErr) setError(`تعذّرت قراءة بنود الفاتورة: ${itemsErr.message}`);
      setInvoice(invoiceRow);
      setParty((partyRow as Party) ?? null);
      setItems(
        ((itemRows as Record<string, unknown>[]) ?? []).map((r) => ({
          id: String(r.id),
          description: String(r.description ?? "—"),
          quantity: Number(r.quantity ?? 0),
          unit_amount: Number(r.unit_price ?? r.unit_cost ?? 0),
          discount_amount: Number(r.discount_amount ?? 0),
          tax_rate: Number(r.tax_rate ?? 0),
          tax_amount: Number(r.tax_amount ?? 0),
          line_total: Number(r.line_total ?? 0),
        })),
      );
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [company, invoiceId, table, itemsTable, partyTable, partyKey]);

  // اسم ملف PDF المقترح من عنوان الصفحة
  useEffect(() => {
    if (!invoice) return;
    const prev = document.title;
    document.title = `${kind === "sales" ? "فاتورة مبيعات" : "فاتورة مشتريات"} ${invoice.invoice_number}`;
    return () => {
      document.title = prev;
    };
  }, [invoice, kind]);

  if (loading) return <div className="empty">جارٍ تحميل الفاتورة…</div>;
  if (!invoice || !company) {
    return (
      <div>
        <div className="error-box">{error || "تعذّر تحميل الفاتورة"}</div>
        <Link className="btn ghost" href={`/${kind}`}>
          العودة للقائمة
        </Link>
      </div>
    );
  }

  const cur = company.currency === "EGP" ? "ج.م" : company.currency;
  const netBeforeTax = round2(
    Number(invoice.subtotal) - Number(invoice.discount_amount),
  );
  const remaining = round2(
    invoice.remaining_amount != null
      ? Number(invoice.remaining_amount)
      : Number(invoice.total) - Number(invoice.paid_amount),
  );
  const partyLabel = kind === "sales" ? "العميل" : "المورد";
  const title = kind === "sales" ? "فاتورة مبيعات" : "فاتورة مشتريات";

  const companyLines = [
    company.address,
    company.city,
    company.phone ? `هاتف: ${company.phone}` : null,
    company.email,
    company.tax_number ? `الرقم الضريبي: ${company.tax_number}` : null,
    company.commercial_register
      ? `السجل التجاري: ${company.commercial_register}`
      : null,
  ].filter(Boolean) as string[];

  const partyLines = party
    ? ([
        party.address,
        party.city,
        party.phone ? `هاتف: ${party.phone}` : null,
        party.email,
        party.tax_number ? `الرقم الضريبي: ${party.tax_number}` : null,
      ].filter(Boolean) as string[])
    : [];

  return (
    <div>
      <div className="toolbar no-print">
        <Link className="btn ghost" href={`/${kind}`}>
          ← العودة للقائمة
        </Link>
        <button className="btn" onClick={() => window.print()}>
          طباعة / حفظ PDF
        </button>
      </div>
      {error && <div className="error-box no-print">{error}</div>}

      <div className="invoice-sheet">
        {invoice.status === "cancelled" && (
          <div className="invoice-cancelled">فاتورة ملغاة</div>
        )}

        <header className="invoice-head">
          <div>
            <div className="invoice-company">
              {company.legal_name || company.name}
            </div>
            {company.legal_name && company.name !== company.legal_name && (
              <div className="invoice-muted">{company.name}</div>
            )}
            {companyLines.map((l) => (
              <div key={l} className="invoice-muted">
                {l}
              </div>
            ))}
          </div>
          <div className="invoice-title-box">
            <div className="invoice-title">{title}</div>
            <div>
              رقم الفاتورة: <b dir="ltr">{invoice.invoice_number}</b>
            </div>
            <div>التاريخ: {dateAr(invoice.invoice_date)}</div>
            {invoice.due_date && (
              <div>تاريخ الاستحقاق: {dateAr(invoice.due_date)}</div>
            )}
            <div>
              الحالة:{" "}
              <b>{STATUS_AR[invoice.status] ?? invoice.status}</b>
            </div>
          </div>
        </header>

        <section className="invoice-party">
          <div className="invoice-party-label">{partyLabel}</div>
          <div className="invoice-party-name">{party?.name ?? "—"}</div>
          {partyLines.map((l) => (
            <div key={l} className="invoice-muted">
              {l}
            </div>
          ))}
        </section>

        <table className="invoice-table">
          <thead>
            <tr>
              <th style={{ width: 36 }}>#</th>
              <th>البند</th>
              <th style={{ width: 90 }}>الكمية</th>
              <th style={{ width: 130 }}>سعر الوحدة</th>
              <th style={{ width: 90 }}>ضريبة %</th>
              <th style={{ width: 150 }}>الإجمالي قبل الضريبة</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={6} style={{ textAlign: "center" }}>
                  لا توجد بنود مسجلة لهذه الفاتورة
                </td>
              </tr>
            ) : (
              items.map((item, idx) => (
                <tr key={item.id}>
                  <td>{idx + 1}</td>
                  <td>{item.description}</td>
                  <td>{num(item.quantity)}</td>
                  <td>{money(item.unit_amount, cur)}</td>
                  <td>{num(item.tax_rate)}%</td>
                  <td>
                    {money(
                      round2(
                        item.quantity * item.unit_amount -
                          item.discount_amount,
                      ),
                      cur,
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>

        <div className="invoice-totals">
          <div>
            <span>المجموع الفرعي</span>
            <b>{money(invoice.subtotal, cur)}</b>
          </div>
          <div>
            <span>الخصم</span>
            <b>{money(invoice.discount_amount, cur)}</b>
          </div>
          <div>
            <span>الصافي قبل الضريبة</span>
            <b>{money(netBeforeTax, cur)}</b>
          </div>
          <div>
            <span>ضريبة القيمة المضافة</span>
            <b>{money(invoice.tax_amount, cur)}</b>
          </div>
          <div className="invoice-grand">
            <span>الإجمالي المستحق</span>
            <b>{money(invoice.total, cur)}</b>
          </div>
          <div>
            <span>المدفوع</span>
            <b>{money(invoice.paid_amount, cur)}</b>
          </div>
          <div>
            <span>المتبقي</span>
            <b>{money(remaining, cur)}</b>
          </div>
        </div>

        {invoice.notes && (
          <div className="invoice-notes">
            <b>ملاحظات:</b> {invoice.notes}
          </div>
        )}

        <footer className="invoice-foot">
          <span>توقيع / ختم الشركة</span>
          <span>
            {partyLabel}: ____________________
          </span>
        </footer>
      </div>
    </div>
  );
}
