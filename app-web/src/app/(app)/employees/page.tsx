"use client";

import EntityCrud from "@/components/EntityCrud";
import { EMPLOYEE_STATUS_AR } from "@/lib/types";

export default function EmployeesPage() {
  return (
    <EntityCrud
      table="employees"
      title="الموظفون"
      subtitle="ملفات موظفي شركتك ورواتبهم الأساسية — الرواتب لا تظهر إلا لمن له صلاحية"
      searchKeys={["full_name", "phone", "code", "job_title", "department"]}
      columns={[
        { key: "full_name", label: "الاسم" },
        { key: "job_title", label: "المسمى الوظيفي" },
        { key: "department", label: "القسم" },
        { key: "phone", label: "الهاتف" },
        { key: "hire_date", label: "تاريخ التعيين" },
        { key: "base_salary", label: "الراتب الأساسي", format: "money" },
        { key: "status", label: "الحالة", labels: EMPLOYEE_STATUS_AR },
      ]}
      fields={[
        { key: "full_name", label: "اسم الموظف", required: true },
        { key: "code", label: "الكود الوظيفي" },
        { key: "job_title", label: "المسمى الوظيفي" },
        { key: "department", label: "القسم" },
        { key: "phone", label: "الهاتف", type: "tel", dir: "ltr" },
        { key: "email", label: "البريد الإلكتروني", type: "email", dir: "ltr" },
        { key: "national_id", label: "الرقم القومي", dir: "ltr" },
        { key: "hire_date", label: "تاريخ التعيين", type: "date" },
        { key: "base_salary", label: "الراتب الأساسي", type: "number" },
        {
          key: "status",
          label: "الحالة",
          type: "select",
          options: [
            { value: "active", label: "على رأس العمل" },
            { value: "on_leave", label: "في إجازة" },
            { value: "suspended", label: "موقوف" },
            { value: "terminated", label: "منتهية خدمته" },
          ],
        },
        { key: "notes", label: "ملاحظات" },
      ]}
    />
  );
}
