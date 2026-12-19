"use client";

import EntityCrud from "@/components/EntityCrud";

export default function SuppliersPage() {
  return (
    <EntityCrud
      table="suppliers"
      title="الموردون"
      subtitle="كل موردي شركتك والمستحق لهم"
      searchKeys={["name", "phone", "code", "email"]}
      columns={[
        { key: "name", label: "الاسم" },
        { key: "contact_person", label: "مسؤول التواصل" },
        { key: "phone", label: "الهاتف" },
        { key: "city", label: "المدينة" },
        { key: "current_balance", label: "المستحق له", format: "money" },
      ]}
      fields={[
        { key: "name", label: "اسم المورد", required: true },
        { key: "code", label: "كود المورد" },
        { key: "contact_person", label: "مسؤول التواصل" },
        { key: "phone", label: "الهاتف", type: "tel", dir: "ltr" },
        { key: "whatsapp", label: "واتساب", type: "tel", dir: "ltr" },
        { key: "email", label: "البريد الإلكتروني", type: "email", dir: "ltr" },
        { key: "tax_number", label: "الرقم الضريبي", dir: "ltr" },
        { key: "city", label: "المدينة" },
        { key: "address", label: "العنوان" },
        { key: "opening_balance", label: "رصيد افتتاحي", type: "number" },
      ]}
    />
  );
}
