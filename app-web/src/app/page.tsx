"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { isConfigured } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import SetupNotice from "@/components/SetupNotice";

export default function Home() {
  const router = useRouter();
  const { loading, user, company } = useCompany();

  useEffect(() => {
    if (!isConfigured || loading) return;
    if (!user) router.replace("/login");
    else if (!company) router.replace("/onboarding");
    else router.replace("/dashboard");
  }, [loading, user, company, router]);

  if (!isConfigured) return <SetupNotice />;
  return <div className="empty" style={{ paddingTop: 120 }}>جارٍ التحميل…</div>;
}
