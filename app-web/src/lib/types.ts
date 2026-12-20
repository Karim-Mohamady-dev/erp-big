export interface Company {
  id: string;
  name: string;
  legal_name: string | null;
  owner_id: string | null;
  tax_number: string | null;
  commercial_register: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  currency: string;
  fiscal_year_start_month: number;
  is_active: boolean;
}

export interface Party {
  id: string;
  company_id: string;
  code: string | null;
  name: string;
  contact_person?: string | null;
  phone: string | null;
  whatsapp: string | null;
  email: string | null;
  tax_number: string | null;
  address: string | null;
  city: string | null;
  credit_limit?: number;
  opening_balance: number;
  current_balance: number;
  is_active: boolean;
  notes: string | null;
}

export interface Product {
  id: string;
  company_id: string;
  sku: string | null;
  barcode: string | null;
  name: string;
  category: string | null;
  product_type: "product" | "service" | "raw_material";
  unit: string;
  cost_price: number;
  sale_price: number;
  tax_rate: number;
  quantity_on_hand: number;
  reorder_level: number;
  is_active: boolean;
}

export interface Invoice {
  id: string;
  company_id: string;
  customer_id?: string;
  supplier_id?: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string | null;
  status: string;
  subtotal: number;
  discount_amount: number;
  tax_amount: number;
  total: number;
  paid_amount: number;
  remaining_amount: number;
  notes: string | null;
}

export interface Expense {
  id: string;
  company_id: string;
  category: string | null;
  description: string;
  amount: number;
  tax_amount: number;
  expense_date: string;
  payment_method: string | null;
  status: string;
  paid_amount: number;
}

export interface Approval {
  id: string;
  company_id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  amount: number | null;
  status: string; // pending / approved / rejected / cancelled
  requested_by: string | null;
  approver_id: string | null;
  request_notes: string | null;
  decision_notes: string | null;
  decided_at: string | null;
  created_at: string;
}

export interface Employee {
  id: string;
  company_id: string;
  code: string | null;
  full_name: string;
  national_id: string | null;
  phone: string | null;
  email: string | null;
  job_title: string | null;
  department: string | null;
  hire_date: string | null;
  termination_date: string | null;
  base_salary: number;
  status: string; // active / on_leave / suspended / terminated
  notes: string | null;
}

export interface PayrollRun {
  id: string;
  company_id: string;
  period_start: string;
  period_end: string;
  status: string; // draft / approved / paid / cancelled
  total_gross: number;
  total_deductions: number;
  total_net: number;
  paid_at: string | null;
  created_at: string;
}

export interface PayrollItem {
  id: string;
  company_id: string;
  payroll_run_id: string;
  employee_id: string;
  base_salary: number;
  allowances: number;
  overtime: number;
  bonuses: number;
  deductions: number;
  tax_amount: number;
  insurance_amount: number;
  net_salary: number;
  status: string; // pending / paid / cancelled
  paid_at: string | null;
}

export interface Payment {
  id: string;
  company_id: string;
  direction: "receipt" | "payment";
  customer_id: string | null;
  supplier_id: string | null;
  sales_invoice_id: string | null;
  purchase_invoice_id: string | null;
  expense_id: string | null;
  amount: number;
  currency: string;
  payment_date: string;
  method: string;
  reference: string | null;
  status: string; // pending / completed / cancelled (= معكوسة بقيد عكسي) / bounced
  notes: string | null;
  created_at: string;
}

export const EMPLOYEE_STATUS_AR: Record<string, string> = {
  active: "على رأس العمل",
  on_leave: "في إجازة",
  suspended: "موقوف",
  terminated: "منتهية خدمته",
};

export const PAYMENT_METHOD_AR: Record<string, string> = {
  cash: "نقدي",
  bank: "بنك",
  transfer: "تحويل",
  card: "بطاقة",
  cheque: "شيك",
  wallet: "محفظة إلكترونية",
  other: "أخرى",
};

export const STATUS_AR: Record<string, string> = {
  pending: "بانتظار الاعتماد",
  pending_approval: "بانتظار الاعتماد",
  approved: "معتمد",
  rejected: "مرفوض",
  draft: "مسودة",
  issued: "صادرة",
  received: "مستلمة",
  partially_paid: "مدفوعة جزئيًا",
  paid: "مدفوعة",
  unpaid: "غير مدفوعة",
  overdue: "متأخرة",
  cancelled: "ملغاة",
  returned: "مرتجعة",
  completed: "مكتملة",
  bounced: "مرتدة",
  active: "على رأس العمل",
  on_leave: "في إجازة",
  suspended: "موقوف",
  terminated: "منتهية خدمته",
};
