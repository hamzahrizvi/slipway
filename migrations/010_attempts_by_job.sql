-- Deleting a job clears job_id on its calls. Without this each deleted job reads the whole list of calls.
create index attempts_by_job on attempts (job_id);
