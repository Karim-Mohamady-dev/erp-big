"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, monthStart } from "@/lib/format";
import type { Invoice, Product } from "@/lib/types";
import { STATUS_AR } from "@/lib/types";

interface Kpis {
  salesMonth: number;
  purchasesMonth: number;
  expensesMonth: number;
  receivables: number;
  payables: number;
  lowStock: Product[];
  recentSales: Invoice[];
  pendingApprovals: number;
}

export default function DashboardPage() {
  const { company } = useCompany();
  const [kpis, setKpis] = useState<Kpis | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!company) return;
    const supabase = getSupabase();
    const from = monthStart();
    void (async () => {
      const [sales, purchases, expenses, products, recent, approvals] =
        await Promise.all([
        supabase
          .from("sales_invoices")
          .select("total, remaining_amount, invoice_date, status")
          .eq("company_id", company.id)
          .neq("status", "cancelled"),
        supabase
          .from("purchase_invoices")
          .select("total, remaining_amount, invoice_date, status")
          .eq("company_id", company.id)
          .neq("status", "cancelled"),
        supabase
          .from("expenses")
          .select("amount, expense_date, status")
          .eq("company_id", company.id)
          .neq("status", "cancelled"),
        supabase
          .from("products")
          .select("*")
          .eq("company_id", company.id)
          .eq("is_active", true),
        supabase
          .from("sales_invoices")
          .select("*")
          .eq("company_id", company.id)
          .order("created_at", { ascending: false })
          .limit(5),
        supabase
          .from("approvals")
          .select("id", { count: "exact", head: true })
          .eq("company_id", company.id)
          .eq("status", "pending"),
        ]);
      const firstErr =
        sales.error || purchases.error || expenses.error || products.error;
      if (firstErr) {
        setError(firstErr.message);
        return;
      }
      const sum = (rows: { total?: number; amount?: number }[] | null, key: "total" | "amount") =>
        (rows ?? []).reduce((s, r) => s + Number(r[key] ?? 0), 0);
      setKpis({
        salesMonth: sum(
          (sales.data ?? []).filter((r) => r.invoice_date >= from),
          "total",
        ),
        purchasesMonth: sum(
          (purchases.data ?? []).filter((r) => r.invoice_date >= from),
          "total",
        ),
        expensesMonth: sum(
          (expenses.data ?? []).filter(
            (r) => r.expense_date >= from && r.status !== "pending_approval",
          ),
          "amount",
        ),
        receivables: (sales.data ?? []).reduce(
          (s, r) => s + Number(r.remaining_amount ?? 0),
          0,
        ),
        payables: (purchases.data ?? []).reduce(
          (s, r) => s + Number(r.remaining_amount ?? 0),
          0,
        ),
        lowStock: ((products.data as Product[]) ?? []).filter(
          (p) =>
            p.product_type !== "service" &&
            Number(p.quantity_on_hand) <= Number(p.reorder_level),
        ),
        recentSales: (recent.data as Invoice[]) ?? [],
        pendingApprovals: approvals.count ?? 0,
      });
    })();
  }, [company]);

  if (!company) return null;
  const cur = company.currency === "EGP" ? "ج.م" : company.currency;

  return (
    <div>
      <h1 className="page">لوحة التحكم</h1>
      <p className="sub">نظرة سريعة على أداء {company.name} هذا الشهر</p>
      {error && <div className="error-box">{error}</div>}
      {!kpis ? (
        <div className="empty">جارٍ تحميل الأرقام…</div>
      ) : (
        <>
          <div className="grid-kpi">
            <div className="card kpi">
              <div className="label">مبيعات الشهر</div>
              <div className="value">{money(kpis.salesMonth, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">مشتريات الشهر</div>
              <div className="value">{money(kpis.purchasesMonth, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">مصروفات الشهر</div>
              <div className="value">{money(kpis.expensesMonth, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">مستحقات عند العملاء</div>
              <div className="value">{money(kpis.receivables, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">مستحقات للموردين</div>
              <div className="value">{money(kpis.payables, cur)}</div>
            </div>
            <div className="card kpi">
              <div className="label">منتجات قربت تخلص</div>
              <div className="value">{kpis.lowStock.length}</div>
            </div>
            <Link href="/approvals" className="card kpi">
              <div className="label">اعتمادات بانتظار القرار</div>
              <div
                className="value"
                style={
                  kpis.pendingApprovals > 0
                    ? { color: "var(--danger)" }
                    : undefined
                }
              >
                {kpis.pendingApprovals}
              </div>
            </Link>
          </div>

          <div
            style={{
              display: "flex",
              gap: 10,
              flexWrap: "wrap",
              marginTop: 16,
            }}
          >
            <Link href="/sales/new" className="btn small">+ فاتورة مبيعات</Link>
            <Link href="/employees" className="btn ghost small">الموظفون</Link>
            <Link href="/payroll" className="btn ghost small">الرواتب</Link>
            <Link href="/treasury" className="btn ghost small">الخزينة</Link>
            <Link href="/agents" className="btn ghost small">اسأل النظام والوكلاء</Link>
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
              <h3 style={{ marginTop: 0 }}>أحدث فواتير المبيعات</h3>
              {kpis.recentSales.length === 0 ? (
                <div className="empty">
                  لا توجد فواتير بعد.{" "}
                  <Link href="/sales/new">أنشئ أول فاتورة مبيعات</Link>
                </div>
              ) : (
                <div className="table-scroll">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>الرقم</th>
                        <th>التاريخ</th>
                        <th>الإجمالي</th>
                        <th>الحالة</th>
                      </tr>
                    </thead>
                    <tbody>
                      {kpis.recentSales.map((inv) => (
                        <tr key={inv.id}>
                          <td>{inv.invoice_number}</td>
                          <td>{inv.invoice_date}</td>
                          <td>{money(inv.total, cur)}</td>
                          <td>
                            <span className="badge">
                              {STATUS_AR[inv.status] ?? inv.status}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="card">
              <h3 style={{ marginTop: 0 }}>تنبيهات المخزون</h3>
              {kpis.lowStock.length === 0 ? (
                <div className="empty">المخزون في وضع جيد، لا تنبيهات.</div>
              ) : (
                <div className="table-scroll">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>المنتج</th>
                        <th>المتوفر</th>
                        <th>حد الطلب</th>
                      </tr>
                    </thead>
                    <tbody>
                      {kpis.lowStock.slice(0, 8).map((p) => (
                        <tr key={p.id}>
                          <td>{p.name}</td>
                          <td>{p.quantity_on_hand}</td>
                          <td>{p.reorder_level}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
