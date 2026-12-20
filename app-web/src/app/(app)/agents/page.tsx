"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useCompany } from "@/lib/company-context";
import {
  AGENTS,
  answerQuestion,
  computeMetrics,
  loadCompanyData,
  type AgentResult,
  type CompanyData,
} from "@/lib/agents";

interface ChatMsg {
  from: "user" | "system";
  text: string;
}

const QUICK = [
  "كام مبيعات الشهر؟",
  "كام الربح؟",
  "إيه الفواتير المتأخرة؟",
  "مين أفضل عميل؟",
  "المخزون اللي قرب يخلص؟",
  "كام رصيد الخزينة؟",
  "الرواتب المستحقة؟",
];

export default function AgentsPage() {
  const { company } = useCompany();
  const [data, setData] = useState<CompanyData | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState<string>("");
  const [stepText, setStepText] = useState("");
  const [results, setResults] = useState<Record<string, AgentResult>>({});
  const [chat, setChat] = useState<ChatMsg[]>([
    {
      from: "system",
      text: "أهلًا! اسألني عن أرقام شركتك الحقيقية: المبيعات، الربح، المستحقات، المخزون، الرواتب…",
    },
  ]);
  const [question, setQuestion] = useState("");
  const [copied, setCopied] = useState("");

  const load = useCallback(async () => {
    if (!company) return;
    setLoading(true);
    const { data: d, error: err } = await loadCompanyData(company.id);
    if (err) setError(err);
    else setData(d);
    setLoading(false);
  }, [company]);

  useEffect(() => {
    void load();
  }, [load]);

  const metrics = useMemo(() => (data ? computeMetrics(data) : null), [data]);
  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");

  async function runAgent(id: string) {
    if (!data || !metrics || running) return;
    const agent = AGENTS.find((a) => a.id === id);
    if (!agent) return;
    setRunning(id);
    for (const step of agent.steps) {
      setStepText(step);
      await new Promise((r) => setTimeout(r, 450));
    }
    setResults((prev) => ({ ...prev, [id]: agent.run(data, metrics, cur) }));
    setStepText("");
    setRunning("");
  }

  function ask(q: string) {
    const text = q.trim();
    if (!text || !data || !metrics) return;
    setChat((prev) => [
      ...prev,
      { from: "user", text },
      { from: "system", text: answerQuestion(text, data, metrics, cur) },
    ]);
    setQuestion("");
  }

  function submitChat(e: FormEvent) {
    e.preventDefault();
    ask(question);
  }

  async function copyText(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(""), 2000);
    } catch {
      setError("تعذّر النسخ التلقائي — انسخ النص يدويًا");
    }
  }

  return (
    <div>
      <h1 className="page">الوكلاء الأذكياء</h1>
      <p className="sub">
        وكلاء يحلّلون بيانات شركتك الحقيقية ويقترحون — لا تنفيذ إلا بموافقتك
        من شاشات النظام
      </p>
      {error && <div className="error-box">{error}</div>}

      <div className="card" style={{ marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>اسأل النظام</h3>
        <div style={{ display: "grid", gap: 10, marginBottom: 14 }}>
          {chat.map((msg, idx) => (
            <div
              key={idx}
              style={{
                justifySelf: msg.from === "user" ? "start" : "end",
                maxWidth: "85%",
                background: msg.from === "user" ? "var(--brand)" : "#eef2f7",
                color: msg.from === "user" ? "#fff" : "var(--ink)",
                borderRadius: 14,
                padding: "10px 14px",
                fontSize: 15,
                lineHeight: 1.7,
              }}
            >
              {msg.text}
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
          {QUICK.map((q) => (
            <button
              key={q}
              className="btn ghost small"
              disabled={!data}
              onClick={() => ask(q)}
            >
              {q}
            </button>
          ))}
        </div>
        <form onSubmit={submitChat} style={{ display: "flex", gap: 10 }}>
          <input
            className="input"
            placeholder="اسأل عن أرقام شركتك…"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={!data}
          />
          <button className="btn" disabled={!data}>
            اسأل
          </button>
        </form>
      </div>

      <div className="toolbar">
        <span style={{ color: "var(--muted)", fontSize: 14 }}>
          {loading
            ? "جارٍ قراءة بيانات الشركة…"
            : "البيانات مقروءة من جداول شركتك — حدّثها بعد أي إدخال جديد"}
        </span>
        <button className="btn ghost" disabled={loading} onClick={() => void load()}>
          تحديث البيانات
        </button>
      </div>

      <div
        style={{
          display: "grid",
          gap: 16,
          gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
        }}
      >
        {AGENTS.map((agent) => {
          const result = results[agent.id];
          return (
            <div className="card" key={agent.id}>
              <h3 style={{ marginTop: 0 }}>{agent.name}</h3>
              <p style={{ color: "var(--muted)", fontSize: 14 }}>{agent.desc}</p>
              <button
                className="btn small"
                disabled={!data || running !== ""}
                onClick={() => void runAgent(agent.id)}
              >
                {running === agent.id ? stepText || "جارٍ التشغيل…" : "تشغيل الوكيل"}
              </button>
              {result && (
                <div
                  style={{
                    marginTop: 14,
                    background: "#f8fafc",
                    border: "1px solid var(--line)",
                    borderRadius: 12,
                    padding: 14,
                    fontSize: 14,
                    lineHeight: 1.9,
                  }}
                >
                  {result.lines.map((line, idx) => (
                    <div key={idx}>{line}</div>
                  ))}
                  {result.copyables?.map((c) => (
                    <div key={c.label} style={{ marginTop: 10 }}>
                      <button
                        className="btn ghost small"
                        onClick={() => void copyText(c.label, c.text)}
                      >
                        {copied === c.label ? "تم النسخ ✓" : `نسخ: ${c.label}`}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
