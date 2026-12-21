-- تعبئة حركات خزينة للمصروفات المدفوعة التي سُجّلت قبل ربط المصروف
-- بحركة خزينة (payments.expense_id): الخزينة تقرأ جدول payments فقط،
-- فالمصروف المدفوع بلا حركة لم يكن يظهر في الحركات ولا الرصيد.
-- يشمل مصروفات الرواتب (هي مصروفات مدفوعة). لا تكرار: فقط من لا
-- حركة مكتملة له، وشرط status='paid' يستبعد المعلّقة والملغاة.
insert into public.payments (
    company_id, direction, expense_id, amount, currency,
    payment_date, method, status, notes, created_by
)
select
    e.company_id,
    'payment',
    e.id,
    e.paid_amount,
    coalesce(c.currency, 'EGP'),
    e.expense_date,
    coalesce(e.payment_method, 'cash'),
    'completed',
    'مصروف: ' || e.description,
    e.created_by
from public.expenses e
join public.companies c on c.id = e.company_id
where e.status = 'paid'
  and e.paid_amount > 0
  and not exists (
      select 1
      from public.payments p
      where p.company_id = e.company_id
        and p.expense_id = e.id
        and p.status = 'completed'
  );
