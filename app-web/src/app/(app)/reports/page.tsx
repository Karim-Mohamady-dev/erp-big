"use client";

import { useEffect, useMemo, useState } from "react";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, monthStart, today } from "@/lib/format";
import {
  balanceSheet,
  incomeStatement,
  trialBalance,
  type StatementAccount,
  type StatementLine,
} from "@/lib/financial-statements";
import type { Product } from "@/lib/types";

interface Report {
  topCustomers: { name: string; total: number }[];
  lowStock: Product[];
  receivables: number;
  payables: number;
  taxCollected: number;
  taxPaid: number;
}

interface JournalData {
  accounts: StatementAccount[];
  lines: StatementLine[];
  /** عدد القيود المحتسبة (مرحَّلة أو معكوسة بقيد عكسي) */
  countedEntries: number;
}

/** جلب كل الصفوف على دفعات — حد Supabase الافتراضي 1000 صف للطلب. */
async function fetchAll<T>(
  page: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<{ rows: T[]; error: string | null }> {
  const rows: T[] = [];
  const PAGE = 1000;
  for (let start = 0; ; start += PAGE) {
    const { data, error } = await page(start, start + PAGE - 1);
    if (error) return { rows, error: error.message };
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) return { rows, error: null };
  }
}

export default function ReportsPage() {
  const { company } = useCompany();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [report, setReport] = useState<Report | null>(null);
  const [journal, setJournal] = useState<JournalData | null>(null);
  const [error, setError] = useState("");

  // مؤشرات تشغيلية (مستحقات، ضريبة، أفضل عملاء، مخزون)
  useEffect(() => {
    if (!company) return;
    const supabase = getSupabase();
    void (async () => {
      const [sales, purchases, customers, products] = await Promise.all([
        supabase
          .from("sales_invoices")
          .select("id, customer_id, tax_amount, total, remaining_amount, invoice_date, status")
          .eq("company_id", company.id)
          .neq("status", "cancelled"),
        supabase
          .from("purchase_invoices")
          .select("tax_amount, remaining_amount, invoice_date, status")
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
      ]);
      const firstErr = sales.error || purchases.error;
      if (firstErr) {
        setError(firstErr.message);
        return;
      }
      const inRange = (d: string) => d >= from && d <= to;
      const salesRows = (sales.data ?? []).filter((r) => inRange(r.invoice_date));
      const taxCollected = salesRows.reduce((s, r) => s + Number(r.tax_amount), 0);
      const taxPaid = (purchases.data ?? [])
        .filter((r) => inRange(r.invoice_date))
        .reduce((s, r) => s + Number(r.tax_amount), 0);

      const productList = (products.data as Product[]) ?? [];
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

  // دليل الحسابات + القيود وسطورها (كل الفترات؛ القوائم تُصفّي بالفترة)
  useEffect(() => {
    if (!company) return;
    const supabase = getSupabase();
    void (async () => {
      const [accountsRes, entriesRes, linesRes] = await Promise.all([
        supabase
          .from("chart_of_accounts")
          .select("id, code, name_ar, account_type, normal_balance")
          .eq("company_id", company.id)
          .order("code"),
        fetchAll<{ id: string; entry_date: string; status: string }>(
          (a, b) =>
            supabase
              .from("journal_entries")
              .select("id, entry_date, status")
              .eq("company_id", company.id)
              .order("entry_date")
              .order("id")
              .range(a, b),
        ),
        fetchAll<{
          entry_id: string;
          account_id: string;
          debit: number;
          credit: number;
        }>((a, b) =>
          supabase
            .from("journal_lines")
            .select("entry_id, account_id, debit, credit")
            .eq("company_id", company.id)
            .order("id")
            .range(a, b),
        ),
      ]);
      const firstErr =
        accountsRes.error?.message || entriesRes.error || linesRes.error;
      if (firstErr) {
        setError(firstErr);
        return;
      }
      const entryById = new Map(entriesRes.rows.map((e) => [e.id, e]));
      const lines: StatementLine[] = [];
      for (const l of linesRes.rows) {
        const entry = entryById.get(l.entry_id);
        if (!entry) continue;
        lines.push({
          account_id: l.account_id,
          debit: Number(l.debit),
          credit: Number(l.credit),
          entry_date: entry.entry_date,
          status: entry.status,
        });
      }
      setJournal({
        accounts: (accountsRes.data as StatementAccount[]) ?? [],
        lines,
        countedEntries: entriesRes.rows.filter(
          (e) => e.status === "posted" || e.status === "reversed",
        ).length,
      });
    })();
  }, [company]);

  const statements = useMemo(() => {
    if (!journal) return null;
    const period = { from, to };
    return {
      income: incomeStatement(journal.accounts, journal.lines, period),
      balance: balanceSheet(journal.accounts, journal.lines, to),
      trial: trialBalance(journal.accounts, journal.lines, period),
    };
  }, [journal, from, to]);

  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");
  const income = statements?.income;
  const balance = statements?.balance;
  const trial = statements?.trial;

  const balanceBadge = (balanced: boolean, diff?: number) =>
    balanced ? (
      <span style={{ color: "#065f46", fontSize: 13 }}>متوازن ✓</span>
    ) : (
      <span style={{ color: "#991b1b", fontSize: 13 }}>
        غير متوازن — فرق {money(Math.abs(diff ?? 0), cur)}
      </span>
    );

  return (
    <div>
      <h1 className="page">التقارير</h1>
      <p className="sub">
        قوائم مالية من القيود المحاسبية المرحَّلة ومؤشرات أساسية من بياناتك
        الحقيقية
      </p>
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

      {!statements || !income || !balance || !trial ? (
        <div className="empty">جارٍ إعداد القوائم المالية…</div>
      ) : (
        <>
          <div
            style={{
              display: "grid",
              gap: 16,
              gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))",
              alignItems: "start",
            }}
          >
            <div className="card">
              <h3 style={{ marginTop: 0 }}>قائمة الدخل (الفترة المختارة)</h3>
              <table className="data">
                <tbody>
                  {income.revenueRows.length === 0 ? (
                    <tr>
                      <td>الإيرادات</td>
                      <td>{money(0, cur)}</td>
                    </tr>
                  ) : (
                    income.revenueRows.map((r) => (
                      <tr key={r.account.id}>
                        <td>
                          {r.account.name_ar} ({r.account.code})
                        </td>
                        <td>{money(r.amount, cur)}</td>
                      </tr>
                    ))
                  )}
                  <tr>
                    <td>
                      <b>إجمالي الإيرادات</b>
                    </td>
                    <td>
                      <b>{money(income.totalRevenue, cur)}</b>
                    </td>
                  </tr>
                  <tr>
                    <td>تكلفة البضاعة المباعة (5010)</td>
                    <td>({money(income.cogs, cur)})</td>
                  </tr>
                  <tr>
                    <td>
                      <b>مجمل الربح</b>
                    </td>
                    <td>
                      <b>{money(income.grossProfit, cur)}</b>
                    </td>
                  </tr>
                  {income.operatingExpenseRows.map((r) => (
                    <tr key={r.account.id}>
                      <td>
                        {r.account.name_ar} ({r.account.code})
                      </td>
                      <td>({money(r.amount, cur)})</td>
                    </tr>
                  ))}
                  <tr>
                    <td>إجمالي المصروفات التشغيلية</td>
                    <td>({money(income.totalOperatingExpenses, cur)})</td>
                  </tr>
                  <tr>
                    <td>
                      <b>صافي الربح / (الخسارة)</b>
                    </td>
                    <td>
                      <b
                        style={{
                          color: income.netProfit >= 0 ? "#065f46" : "#991b1b",
                        }}
                      >
                        {money(income.netProfit, cur)}
                      </b>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="card">
              <h3 style={{ marginTop: 0 }}>
                الميزانية العمومية (كما في {to}) {balanceBadge(balance.balanced, balance.difference)}
              </h3>
              <table className="data">
                <tbody>
                  <tr>
                    <td>
                      <b>الأصول</b>
                    </td>
                    <td />
                  </tr>
                  {balance.assetRows.length === 0 ? (
                    <tr>
                      <td>لا أرصدة أصول</td>
                      <td>{money(0, cur)}</td>
                    </tr>
                  ) : (
                    balance.assetRows.map((r) => (
                      <tr key={r.account.id}>
                        <td>
                          {r.account.name_ar} ({r.account.code})
                        </td>
                        <td>{money(r.amount, cur)}</td>
                      </tr>
                    ))
                  )}
                  <tr>
                    <td>
                      <b>إجمالي الأصول</b>
                    </td>
                    <td>
                      <b>{money(balance.totalAssets, cur)}</b>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>الخصوم</b>
                    </td>
                    <td />
                  </tr>
                  {balance.liabilityRows.map((r) => (
                    <tr key={r.account.id}>
                      <td>
                        {r.account.name_ar} ({r.account.code})
                      </td>
                      <td>{money(r.amount, cur)}</td>
                    </tr>
                  ))}
                  <tr>
                    <td>إجمالي الخصوم</td>
                    <td>{money(balance.totalLiabilities, cur)}</td>
                  </tr>
                  <tr>
                    <td>
                      <b>حقوق الملكية</b>
                    </td>
                    <td />
                  </tr>
                  {balance.equityRows.map((r) => (
                    <tr key={r.account.id}>
                      <td>
                        {r.account.name_ar} ({r.account.code})
                      </td>
                      <td>{money(r.amount, cur)}</td>
                    </tr>
                  ))}
                  <tr>
                    <td>أرباح مرحلة (صافي ربح تراكمي)</td>
                    <td>{money(balance.retainedEarnings, cur)}</td>
                  </tr>
                  <tr>
                    <td>
                      <b>إجمالي الخصوم وحقوق الملكية</b>
                    </td>
                    <td>
                      <b>{money(balance.totalLiabilitiesAndEquity, cur)}</b>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div className="card" style={{ marginTop: 16 }}>
            <h3 style={{ marginTop: 0 }}>
              ميزان المراجعة (الفترة المختارة){" "}
              {balanceBadge(
                trial.balanced,
                trial.totalDebit - trial.totalCredit,
              )}
            </h3>
            {trial.rows.length === 0 ? (
              <div className="empty">لا قيود مرحَّلة في هذه الفترة</div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>الكود</th>
                      <th>الحساب</th>
                      <th>مدين (حركة)</th>
                      <th>دائن (حركة)</th>
                      <th>رصيد مدين</th>
                      <th>رصيد دائن</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trial.rows.map((r) => (
                      <tr key={r.account.id}>
                        <td>{r.account.code}</td>
                        <td>{r.account.name_ar}</td>
                        <td>{money(r.debitTotal, cur)}</td>
                        <td>{money(r.creditTotal, cur)}</td>
                        <td>
                          {r.balanceDebit ? money(r.balanceDebit, cur) : "—"}
                        </td>
                        <td>
                          {r.balanceCredit ? money(r.balanceCredit, cur) : "—"}
                        </td>
                      </tr>
                    ))}
                    <tr>
                      <td colSpan={2}>
                        <b>الإجمالي</b>
                      </td>
                      <td>
                        <b>{money(trial.totalDebit, cur)}</b>
                      </td>
                      <td>
                        <b>{money(trial.totalCredit, cur)}</b>
                      </td>
                      <td>
                        <b>{money(trial.totalBalanceDebit, cur)}</b>
                      </td>
                      <td>
                        <b>{money(trial.totalBalanceCredit, cur)}</b>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
            <p style={{ color: "var(--muted)", fontSize: 13 }}>
              القوائم محسوبة من القيود المرحَّلة فقط
              {journal
                ? ` (${journal.countedEntries} قيدًا محتسبًا في كل الفترات)`
                : ""}
              : فواتير البيع والشراء بتكلفة بضاعتها، الدفعات والتحصيل،
              المصروفات المدفوعة أو المعتمدة، صرف الرواتب، وسندات الخزينة
              اليدوية. المصروف غير المدفوع أو بانتظار الاعتماد لا قيد له
              فلا يظهر حتى يُدفع أو يُعتمد، والأرصدة الافتتاحية غير
              المرحَّلة بقيد (عملاء/موردون/مخزون) لا تظهر في الميزانية.
            </p>
          </div>
        </>
      )}

      {!report ? (
        <div className="empty" style={{ marginTop: 16 }}>
          جارٍ إعداد المؤشرات…
        </div>
      ) : (
        <>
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
