-- Give patients short spoken IDs and keep the patient list limited to non-identifying fields.
begin;

update public.patients
set patient_code = 'legacy-' || id::text;

with numbered as (
  select id, row_number() over (order by created_at, id) as patient_number
  from public.patients
)
update public.patients p
set patient_code = 'SH' || case
  when n.patient_number <= 9999 then lpad(n.patient_number::text, 4, '0')
  else (n.patient_number + 1)::text
end
from numbered n
where n.id = p.id;

select setval(
  'public.patient_code_seq',
  greatest((select count(*) from public.patients), 1),
  (select count(*) > 0 from public.patients)
);

create or replace function public.normalize_patient_code()
returns trigger
language plpgsql
as $$
declare
  v_patient_number bigint;
begin
  -- Existing installations still have the original upsert_patient function,
  -- which passes PT- plus the sequence value. Convert that value to the new ID.
  if new.patient_code ~ '^PT-[0-9]+$' then
    v_patient_number := substring(new.patient_code from 4)::bigint;
    new.patient_code := 'SH' || case
      when v_patient_number <= 9999 then lpad(v_patient_number::text, 4, '0')
      else (v_patient_number + 1)::text
    end;
  end if;
  return new;
end;
$$;

create trigger patients_normalize_patient_code
before insert on public.patients
for each row execute function public.normalize_patient_code();

commit;
