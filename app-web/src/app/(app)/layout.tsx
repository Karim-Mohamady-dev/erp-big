"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { getSupabase, isConfigured } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import SetupNotice from "@/components/SetupNotice";

const NAV = [
  { href: "/dashboard", label: "لوحة التحكم" },
  { href: "/customers", label: "العملاء" },
  { href: "/suppliers", label: "الموردون" },
  { href: "/products", label: "المنتجات والمخزون" },
  { href: "/sales", label: "فواتير المبيعات" },
  { href: "/purchases", label: "فواتير المشتريات" },
  { href: "/expenses", label: "المصروفات" },
  { href: "/approvals", label: "الاعتمادات" },
  { href: "/employees", label: "الموظفون" },
  { href: "/payroll", label: "الرواتب" },
  { href: "/treasury", label: "الخزينة والمدفوعات" },
  { href: "/agents", label: "الوكلاء الأذكياء" },
  { href: "/reports", label: "التقارير" },
  { href: "/settings", label: "الإعدادات" },
];

export default function AppLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { loading, user, companies, company, setCompanyId, signOut } =
    useCompany();
  const [pendingApprovals, setPendingApprovals] = useState(0);

  // عدّاد الاعتمادات المعلّقة بجانب رابطها — يتجدد مع تبديل الشركة أو
  // التنقل، وفورًا عند اعتماد/رفض طلب أو إنشاء طلب جديد (حدث
  // approvals-changed من صفحتي الاعتمادات والمصروفات) دون انتظار تنقّل
  useEffect(() => {
    if (!isConfigured || !company) return;
    const companyId = company.id;
    let cancelled = false;
    function refreshCount() {
      void getSupabase()
        .from("approvals")
        .select("id", { count: "exact", head: true })
        .eq("company_id", companyId)
        .eq("status", "pending")
        .then(({ count }) => {
          if (!cancelled) setPendingApprovals(count ?? 0);
        });
    }
    refreshCount();
    window.addEventListener("approvals-changed", refreshCount);
    return () => {
      cancelled = true;
      window.removeEventListener("approvals-changed", refreshCount);
    };
  }, [company, pathname]);

  useEffect(() => {
    if (!isConfigured || loading) return;
    if (!user) router.replace("/login");
    else if (!company) router.replace("/onboarding");
  }, [loading, user, company, router]);

  if (!isConfigured) return <SetupNotice />;
  // صفحات الطباعة نظيفة على الشاشة أيضًا: بلا قائمة جانبية ولا هيكل تطبيق
  if (pathname.endsWith("/print")) {
    if (loading || !user || !company)
      return <div className="empty" style={{ paddingTop: 120 }}>جارٍ التحميل…</div>;
    return <main className="main print-main">{children}</main>;
  }
  if (loading || !user || !company) {
    return <div className="empty" style={{ paddingTop: 120 }}>جارٍ التحميل…</div>;
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="logo">
          نظام <span>ERP</span>
        </div>
        <div style={{ fontSize: 13, color: "#94a3b8" }}>{company.name}</div>
        {companies.length > 1 && (
          <select
            value={company.id}
            onChange={(e) => setCompanyId(e.target.value)}
            aria-label="تبديل الشركة"
          >
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        )}
        <nav>
          {NAV.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={pathname.startsWith(item.href) ? "active" : ""}
            >
              {item.label}
              {item.href === "/approvals" && pendingApprovals > 0 && (
                <span
                  style={{
                    background: "var(--accent)",
                    color: "#1c1005",
                    borderRadius: 999,
                    padding: "0 8px",
                    marginInlineStart: 8,
                    fontSize: 12,
                    fontWeight: 800,
                  }}
                >
                  {pendingApprovals}
                </span>
              )}
            </Link>
          ))}
        </nav>
        <div style={{ marginTop: "auto", paddingTop: 20 }}>
          <div style={{ fontSize: 12, color: "#94a3b8", marginBottom: 8 }} dir="ltr">
            {user.email}
          </div>
          <button className="btn ghost small" onClick={() => void signOut()}>
            تسجيل الخروج
          </button>
        </div>
      </aside>
      <main className="main">{children}</main>
    </div>
  );
}
