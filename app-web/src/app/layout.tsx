import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { CompanyProvider } from "@/lib/company-context";

export const metadata: Metadata = {
  title: "نظام ERP | إدارة شركتك بالكامل",
  description: "نظام ERP عربي متعدد الشركات: مبيعات، مشتريات، مخزون، محاسبة وتقارير",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ar" dir="rtl">
      <body>
        <CompanyProvider>{children}</CompanyProvider>
      </body>
    </html>
  );
}
