"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type { User } from "@supabase/supabase-js";
import { getSupabase, isConfigured } from "./supabase";
import type { Company } from "./types";

interface CompanyState {
  loading: boolean;
  user: User | null;
  companies: Company[];
  company: Company | null;
  setCompanyId: (id: string) => void;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<CompanyState>({
  loading: true,
  user: null,
  companies: [],
  company: null,
  setCompanyId: () => {},
  refresh: async () => {},
  signOut: async () => {},
});

export const useCompany = () => useContext(Ctx);

const LS_KEY = "erp_current_company_id";

export function CompanyProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [companyId, setCompanyIdState] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!isConfigured) {
      setLoading(false);
      return;
    }
    const supabase = getSupabase();
    const {
      data: { user: u },
    } = await supabase.auth.getUser();
    setUser(u);
    if (!u) {
      setCompanies([]);
      setLoading(false);
      return;
    }
    // الشركات التي المستخدم عضو فيها (RLS يعزل تلقائيًا)
    const { data: members } = await supabase
      .from("company_members")
      .select("company_id")
      .eq("user_id", u.id)
      .eq("status", "active");
    const ids = (members ?? []).map((m: { company_id: string }) => m.company_id);
    let list: Company[] = [];
    if (ids.length) {
      const { data } = await supabase
        .from("companies")
        .select("*")
        .in("id", ids)
        .order("created_at");
      list = (data as Company[]) ?? [];
    }
    setCompanies(list);
    const saved = localStorage.getItem(LS_KEY);
    const chosen =
      list.find((c) => c.id === saved)?.id ?? list[0]?.id ?? null;
    setCompanyIdState(chosen);
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
    if (!isConfigured) return;
    const supabase = getSupabase();
    const { data: sub } = supabase.auth.onAuthStateChange(() => {
      void refresh();
    });
    return () => sub.subscription.unsubscribe();
  }, [refresh]);

  const setCompanyId = useCallback((id: string) => {
    localStorage.setItem(LS_KEY, id);
    setCompanyIdState(id);
  }, []);

  const signOut = useCallback(async () => {
    await getSupabase().auth.signOut();
    localStorage.removeItem(LS_KEY);
    window.location.href = "/login";
  }, []);

  const company = companies.find((c) => c.id === companyId) ?? null;

  return (
    <Ctx.Provider
      value={{ loading, user, companies, company, setCompanyId, refresh, signOut }}
    >
      {children}
    </Ctx.Provider>
  );
}
