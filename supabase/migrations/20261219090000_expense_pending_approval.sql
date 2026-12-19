-- المصروف فوق حد الاعتماد يبقى pending_approval: لا دفع ولا قيد
-- محاسبي قبل موافقة المدير. عند الاعتماد يصبح paid ويُرحَّل قيده،
-- وعند الرفض يصبح cancelled دون أي قيد.
alter table public.expenses
    drop constraint if exists expenses_status_check;
alter table public.expenses
    add constraint expenses_status_check
    check (status in ('pending_approval', 'unpaid', 'partially_paid',
                      'paid', 'cancelled'));
