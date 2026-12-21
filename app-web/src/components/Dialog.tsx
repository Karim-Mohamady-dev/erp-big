"use client";

/**
 * نوافذ حوار داخلية بالعربية بدل نوافذ المتصفح (prompt/confirm/alert)
 * التي لا تفتح بثبات في بعض المتصفحات وتجربتها سيئة على الهاتف.
 * نفس نمط مودال EntityCrud: خلفية، بطاقة، إلغاء بالضغط خارجها أو Escape.
 */

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";

export function ModalShell({
  title,
  onCancel,
  children,
}: {
  title: string;
  onCancel: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onCancel();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        className="card modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 style={{ marginTop: 0 }}>{title}</h3>
        {children}
      </div>
    </div>
  );
}

function DialogButtons({
  confirmLabel,
  danger,
  busy,
  onCancel,
}: {
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    confirmRef.current?.focus();
  }, []);
  return (
    <div style={{ display: "flex", gap: 10, marginTop: 16 }}>
      <button
        ref={confirmRef}
        type="submit"
        className={`btn${danger ? " danger" : ""}`}
        disabled={busy}
      >
        {busy ? "جارٍ التنفيذ…" : confirmLabel}
      </button>
      <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>
        إلغاء
      </button>
    </div>
  );
}

/** تأكيد إجراء (حذف/إلغاء/اعتماد/صرف) بنص عربي واضح وزرَّي تأكيد وإلغاء. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  danger,
  busy,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  function submit(e: FormEvent) {
    e.preventDefault();
    onConfirm();
  }
  return (
    <ModalShell title={title} onCancel={onCancel}>
      <form onSubmit={submit}>
        <p style={{ margin: "0 0 4px", lineHeight: 1.8 }}>{message}</p>
        <DialogButtons
          confirmLabel={confirmLabel}
          danger={danger}
          busy={busy}
          onCancel={onCancel}
        />
      </form>
    </ModalShell>
  );
}

/** تأكيد إجراء مع سبب اختياري (رفض اعتماد / عكس دفعة أو حركة). */
export function ReasonDialog({
  title,
  message,
  confirmLabel,
  reasonLabel,
  danger,
  busy,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  reasonLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState("");
  function submit(e: FormEvent) {
    e.preventDefault();
    onConfirm(reason.trim());
  }
  return (
    <ModalShell title={title} onCancel={onCancel}>
      <form onSubmit={submit}>
        <p style={{ margin: "0 0 14px", lineHeight: 1.8 }}>{message}</p>
        <label className="field">
          {reasonLabel}
          <textarea
            className="input"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="اكتب السبب هنا (يمكن تركه فارغًا)"
            autoFocus
          />
        </label>
        <DialogButtons
          confirmLabel={confirmLabel}
          danger={danger}
          busy={busy}
          onCancel={onCancel}
        />
      </form>
    </ModalShell>
  );
}
