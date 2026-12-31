BEGIN;

CREATE TABLE IF NOT EXISTS public.attendance (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    student text NOT NULL,
    date date NOT NULL,
    status text NOT NULL,
    group_name text,
    subject text,
    notes text,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.attendance
    ADD COLUMN IF NOT EXISTS group_name text,
    ADD COLUMN IF NOT EXISTS subject text,
    ADD COLUMN IF NOT EXISTS notes text,
    ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.attendance
    DROP CONSTRAINT IF EXISTS attendance_status_check,
    ADD CONSTRAINT attendance_status_check
        CHECK (status IN ('Present', 'Absent', 'Late'));

ALTER TABLE public.attendance ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE
    ON TABLE public.attendance TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

SELECT pg_get_constraintdef(oid) AS allowed_statuses
FROM pg_constraint
WHERE conrelid = 'public.attendance'::regclass
  AND conname = 'attendance_status_check';
