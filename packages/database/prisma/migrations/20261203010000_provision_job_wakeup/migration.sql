CREATE FUNCTION notify_pending_provision_job() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('provision_jobs_pending', '');
  RETURN NULL;
END;
$$;

-- PostgreSQL delivers one identical notification per transaction, after commit.
CREATE TRIGGER provision_job_wakeup
AFTER INSERT OR UPDATE OF status, "availableAt" ON "ProvisionJob"
FOR EACH ROW WHEN (NEW.status = 'pending')
EXECUTE FUNCTION notify_pending_provision_job();
