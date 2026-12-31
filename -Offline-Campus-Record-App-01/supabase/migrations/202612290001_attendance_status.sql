-- Run in the Supabase SQL Editor for this project's attendance table.
-- The existing ID generator, rows, keys and policies are left in place.
begin;

alter table public.attendance
    drop constraint if exists attendance_status_check,
    add constraint attendance_status_check
        check (status in ('Present', 'Absent', 'Late'));

commit;
