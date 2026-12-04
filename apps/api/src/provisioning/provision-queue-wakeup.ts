import postgres from 'postgres';

export class ProvisionQueueWakeup {
  private pending = false;
  private resume?: () => void;
  private connection?: ReturnType<typeof postgres>;

  // A commit during a scan must also wake the *next* wait.
  readonly signal = () => {
    this.pending = true;
    this.resume?.();
  };

  listen(databaseUrl: string | undefined, onError: () => void) {
    if (!databaseUrl) return;
    try {
      const url = new URL(databaseUrl);
      if (url.searchParams.get('pgbouncer') === 'true') return;
      // Prisma client settings are not PostgreSQL server startup parameters.
      for (const key of ['schema', 'pgbouncer', 'connection_limit', 'pool_timeout', 'socket_timeout', 'statement_cache_size']) {
        url.searchParams.delete(key);
      }
      this.connection = postgres(url.toString(), { max: 1, connection: { application_name: 'provision-queue-listener' } });
      // The listener calls onlisten on each reconnect. A scan covers missed commits.
      void this.connection.listen('provision_jobs_pending', this.signal, this.signal).catch(onError);
    } catch {
      onError();
    }
  }

  async wait(timeout: number) {
    if (!this.pending) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, timeout);
        this.resume = () => { clearTimeout(timer); resolve(); };
      });
      this.resume = undefined;
    }
    this.pending = false;
  }

  async close() {
    this.signal();
    await this.connection?.end({ timeout: 1 });
  }
}
