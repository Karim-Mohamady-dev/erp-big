"use client";

import { useEffect, useState } from "react";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, monthStart, today } from "@/lib/format";
import type { Product } from "@/lib/types";

interface Report {
  revenue: number;
  cogs: number;
  expenses: number;
  topCustomers: { name: string; total: number }[];
  lowStock: Product[];
  receivables: number;
  payables: number;
  taxCollected: number;
  taxPaid: number;
}

export default function ReportsPage() {
  const { company } = useCompany();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!company) return;
    const supabase = getSupabase();
    void (async () => {
      const [sales, purchases, expenses, customers, products, saleItems] =
        await Promise.all([
          supabase
            .from("sales_invoices")
            .select("id, customer_id, subtotal, discount_amount, tax_amount, total, remaining_amount, invoice_date, status")
            .eq("company_id", company.id)
            .neq("status", "cancelled"),
          supabase
            .from("purchase_invoices")
            .select("tax_amount, remaining_amount, invoice_date, status")
            .eq("company_id", company.id)
            .neq("status", "cancelled"),
          supabase
            .from("expenses")
            .select("amount, expense_date, status")
            .eq("company_id", company.id)
            .neq("status", "cancelled"),
          supabase
            .from("customers")
            .select("id, name")
            .eq("company_id", company.id),
          supabase
            .from("products")
            .select("*")
            .eq("company_id", company.id)
            .eq("is_active", true),
          supabase
            .from("sales_invoice_items")
            .select("product_id, quantity, invoice_id")
            .eq("company_id", company.id),
        ]);
      const firstErr = sales.error || purchases.error || expenses.error;
      if (firstErr) {
        setError(firstErr.message);
        return;
      }
      const inRange = (d: string) => d >= from && d <= to;
      const salesRows = (sales.data ?? []).filter((r) => inRange(r.invoice_date));
      const revenue = salesRows.reduce(
        (s, r) => s + Number(r.subtotal) - Number(r.discount_amount),
        0,
      );
      const taxCollected = salesRows.reduce((s, r) => s + Number(r.tax_amount), 0);
      const taxPaid = (purchases.data ?? [])
        .filter((r) => inRange(r.invoice_date))
        .reduce((s, r) => s + Number(r.tax_amount), 0);
      const expensesTotal = (expenses.data ?? [])
        .filter((r) => inRange(r.expense_date) && r.status !== "pending_approval")
        .reduce((s, r) => s + Number(r.amount), 0);

      const productList = (products.data as Product[]) ?? [];
      const costById = new Map(productList.map((p) => [p.id, Number(p.cost_price)]));
      const salesIdsInRange = new Set(
        (sales.data ?? [])
          .filter((r) => inRange(r.invoice_date))
          .map((r) => r.id),
      );
      const cogs = (saleItems.data ?? [])
        .filter((item) => salesIdsInRange.has(item.invoice_id))
        .reduce(
        (s, item) =>
          s +
          (item.product_id
            ? Number(item.quantity) * (costById.get(item.product_id) ?? 0)
            : 0),
        0,
      );

      const names = new Map(
        (customers.data ?? []).map((c: { id: string; name: string }) => [
          c.id,
          c.name,
        ]),
      );
      const byCustomer = new Map<string, number>();
      for (const r of salesRows) {
        byCustomer.set(
          r.customer_id,
          (byCustomer.get(r.customer_id) ?? 0) + Number(r.total),
        );
      }
      setReport({
        revenue,
        cogs,
        expenses: expensesTotal,
        taxCollected,
        taxPaid,
        receivables: (sales.data ?? []).reduce(
          (s, r) => s + Number(r.remaining_amount ?? 0),
          0,
        ),
        payables: (purchases.data ?? []).reduce(
          (s, r) => s + Number(r.remaining_amount ?? 0),
          0,
        ),
        topCustomers: [...byCustomer.entries()]
          .map(([id, total]) => ({ name: names.get(id) ?? "—", total }))
          .sort((a, b) => b.total - a.total)
          .slice(0, 5),
        lowStock: productList.filter(
          (p) =>
            p.product_type !== "service" &&
            Number(p.quantity_on_hand) <= Number(p.reorder_level),
        ),
      });
    })();
  }, [company, from, to]);

  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");
  const gross = report ? report.revenue - report.cogs : 0;
  const net = report ? gross - report.expenses : 0;

  return (
    <div>
      <h1 className="page">التقارير</h1>
      <p className="sub">قائمة دخل مبسطة ومؤشرات أساسية من بياناتك الحقيقية</p>
      {error && <div className="error-box">{error}</div>}
      <div className="toolbar">
        <div style={{ display: "flex", gap: 10, alignItems: "end" }}>
          <label className="field" style={{ margin: 0 }}>
            من
            <input
              className="input"
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label className="field" style={{ margin: 0 }}>
            إلى
            <input
              className="input"
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
        </div>
      </div>

      {!report ? (
        <div className="empty">جارٍ إعداد التقرير…</div>
      ) : (
        <>
          <div className="card" style={{ maxWidth: 640 }}>
            <h3 style={{ marginTop: 0 }}>قائمة الدخل (الفترة المختارة)</h3>
            <table className="data">
              <tbody>
                <tr>
                  <td>إيرادات المبيعات (بدون ضريبة)</td>
                  <td>{money(report.revenue, cur)}</td>
                </tr>
                <tr>
                  <td>تكلفة البضاعة المباعة</td>
                  <td>({money(report.cogs, cur)})</td>
                </tr>
                <tr>
                  <td>
                    <b>مجمل الربح</b>
                  </td>
                  <td>
                    <b>{money(gross, cur)}</b>
                  </td>
                </tr>
                <tr>
                  <td>المصروفات التشغيلية</td>
                  <td>({money(report.expenses, cur)})</td>
                </tr>
                <tr>
                  <td>
                    <b>صافي الربح / (الخسارة)</b>
                  </td>
                  <td>
                    <b style={{ color: net >= 0 ? "#065f46" : "#991b1b" }}>
                      {money(net, cur)}
                    </b>
                  </td>
                </tr>
              </tbody>
            </table>
            <p style={{ color: "var(--muted)", fontSize: 13 }}>
              ملحوظة: تكلفة البضاعة محسوبة من تكلفة المنتجات الحالية لكل بنود
              المبيعات، وتُدقَّق لاحقًا من القيود المحاسبية مباشرة.
            </p>
          </div>

          <div className="grid-kpi" style={{ marginTop: 16 }}>
            <div className="card kpi">
              <div className="label">مستحقات عند العملاء (كل الفترات)</div>
              <div className="value">{money(report.receivables, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">مستحقات للموردين (كل الفترات)</div>
              <div className="value">{money(report.payables, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">ضريبة محصلة من العملاء</div>
              <div className="value">{money(report.taxCollected, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">ضريبة مدفوعة للموردين</div>
              <div className="value">{money(report.taxPaid, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">صافي الضريبة المستحقة</div>
              <div className="value">
                {money(report.taxCollected - report.taxPaid, cur)}
              </div>
            </div>
          </div>

          <div
            style={{
              display: "grid",
              gap: 16,
              marginTop: 16,
              gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
            }}
          >
            <div className="card">
              <h3 style={{ marginTop: 0 }}>أفضل العملاء (الفترة)</h3>
              {report.topCustomers.length === 0 ? (
                <div className="empty">لا مبيعات في هذه الفترة</div>
              ) : (
                <table className="data">
                  <tbody>
                    {report.topCustomers.map((c) => (
                      <tr key={c.name}>
                        <td>{c.name}</td>
                        <td>{money(c.total, cur)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="card">
              <h3 style={{ marginTop: 0 }}>منتجات تحت حد الطلب</h3>
              {report.lowStock.length === 0 ? (
                <div className="empty">لا منتجات تحت حد الطلب</div>
              ) : (
                <table className="data">
                  <tbody>
                    {report.lowStock.slice(0, 8).map((p) => (
                      <tr key={p.id}>
                        <td>{p.name}</td>
                        <td>
                          متوفر {p.quantity_on_hand} / حد {p.reorder_level}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
