import type { CliName, Config } from "@nexus/protocol";

interface Ticket { cli: CliName; admit: () => void }

/** Reserve both capacities as one operation. A queued CLI must never hold a global slot. */
export class WorkerSlots {
  private queue: Ticket[] = [];
  private used = new Map<CliName, number>();
  private active = 0;
  private limits: Pick<Config, "maxWorkers" | "cliLimits">;

  constructor(limits: Pick<Config, "maxWorkers" | "cliLimits">) { this.limits = limits; }

  private drain() {
    while (this.active < this.limits.maxWorkers) {
      const i = this.queue.findIndex(({ cli }) => (this.used.get(cli) ?? 0) < (this.limits.cliLimits[cli] ?? 2));
      if (i < 0) return;
      const [ticket] = this.queue.splice(i, 1);
      this.used.set(ticket.cli, (this.used.get(ticket.cli) ?? 0) + 1);
      this.active++;
      ticket.admit();
    }
  }

  acquire(cli: CliName, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const ticket: Ticket = { cli, admit: () => {
        signal.removeEventListener("abort", abort);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.used.set(cli, this.used.get(cli)! - 1);
          this.active--;
          this.drain();
        });
      } };
      const abort = () => {
        this.queue.splice(this.queue.indexOf(ticket), 1);
        reject(signal.reason);
      };
      this.queue.push(ticket);
      signal.addEventListener("abort", abort, { once: true });
      this.drain();
    });
  }
}

export function serialize() {
  let tail = Promise.resolve();
  return <T>(work: () => Promise<T>) => {
    const current = tail.then(work);
    tail = current.then(() => {}, () => {});
    return current;
  };
}
