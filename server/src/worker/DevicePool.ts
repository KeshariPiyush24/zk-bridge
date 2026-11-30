import { WorkerClient } from "./WorkerClient.js";
import { DeviceUnreachableError, QueueFullError, RequestTimeoutError } from "../errors.js";

type Arg = { in: string | number | boolean } | { out: "bstr" | "i32" | "bool" | "f64" };

export interface WorkerCallResult {
  ret: unknown;
  out: (unknown | null)[];
}

interface QueuedCall {
  method: string;
  args: any[];
  resolve: (result: WorkerCallResult) => void;
  reject: (error: Error) => void;
}

/**
 * One worker process per device. Calls to a device run strictly one at a time through a bounded FIFO.
 * A timed-out call kills the worker (a hung SDK call would otherwise block every later call); the next call respawns it.
 */
export class DevicePool {
  private workers = new Map<string, WorkerClient>();
  private queues = new Map<string, QueuedCall[]>();
  private running = new Set<string>();
  private idleTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private workerCmd: string,
    private workerArgs: string[],
    private getWorkerEnv: (deviceId: string) => Record<string, string>,
    private queueMax: number,
    private workerIdleMs: number,
    private requestTimeoutMs: number,
    /** Args for the first `Connect_Net` after a worker spawns (null = device unknown / skip). */
    private connectArgs?: (deviceId: string) => Arg[] | null
  ) {}

  call(deviceId: string, method: string, args: any[]): Promise<WorkerCallResult> {
    const queue = this.queues.get(deviceId) ?? [];
    this.queues.set(deviceId, queue);
    if (queue.length >= this.queueMax) {
      return Promise.reject(new QueueFullError(`Device ${deviceId} queue full (max ${this.queueMax})`));
    }
    return new Promise((resolve, reject) => {
      queue.push({ method, args, resolve, reject });
      void this.drain(deviceId);
    });
  }

  private async spawn(deviceId: string): Promise<WorkerClient> {
    const worker = new WorkerClient(this.workerCmd, this.workerArgs, this.getWorkerEnv(deviceId), this.requestTimeoutMs);
    try {
      await worker.start();
    } catch (err) {
      worker.kill();
      throw new DeviceUnreachableError(`Failed to start worker: ${err instanceof Error ? err.message : String(err)}`, deviceId);
    }
    worker.once("exit", () => {
      if (this.workers.get(deviceId) === worker) this.workers.delete(deviceId);
    });
    const args = this.connectArgs?.(deviceId);
    if (args) {
      try {
        const r = await worker.call("Connect_Net", args);
        if (r.ret === false) throw new Error("Connect_Net returned false");
      } catch (err) {
        worker.kill();
        if (err instanceof RequestTimeoutError) throw err;
        throw new DeviceUnreachableError(`Cannot connect to device: ${err instanceof Error ? err.message : String(err)}`, deviceId);
      }
    }
    this.workers.set(deviceId, worker);
    return worker;
  }

  private async drain(deviceId: string): Promise<void> {
    if (this.running.has(deviceId)) return;
    this.running.add(deviceId);
    const queue = this.queues.get(deviceId)!;
    try {
      while (queue.length > 0) {
        this.clearIdle(deviceId);
        const item = queue.shift()!;
        let worker = this.workers.get(deviceId);
        try {
          worker ??= await this.spawn(deviceId);
        } catch (err) {
          // cannot reach the device: fail this call and everything queued behind it
          const e = err instanceof Error ? err : new Error(String(err));
          item.reject(e);
          for (const q of queue.splice(0)) q.reject(e);
          break;
        }
        try {
          item.resolve(await worker.call(item.method, item.args));
        } catch (err) {
          if (err instanceof RequestTimeoutError) {
            worker.kill();
            this.workers.delete(deviceId);
          }
          item.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      this.running.delete(deviceId);
      if (this.workers.has(deviceId)) this.armIdle(deviceId);
    }
  }

  private clearIdle(deviceId: string) {
    const t = this.idleTimers.get(deviceId);
    if (t) clearTimeout(t);
    this.idleTimers.delete(deviceId);
  }

  private armIdle(deviceId: string) {
    this.clearIdle(deviceId);
    this.idleTimers.set(
      deviceId,
      setTimeout(() => {
        this.idleTimers.delete(deviceId);
        const w = this.workers.get(deviceId);
        if (!w || this.running.has(deviceId)) return;
        this.workers.delete(deviceId);
        void this.stop(w);
      }, this.workerIdleMs)
    );
  }

  /** Politely close the device session, then end the worker. */
  private async stop(w: WorkerClient): Promise<void> {
    try {
      await w.call("Disconnect", []);
    } catch {
      /* best effort */
    }
    await w.shutdown().catch(() => w.kill());
  }

  async shutdown(): Promise<void> {
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
    const all = [...this.workers.values()];
    this.workers.clear();
    await Promise.all(all.map((w) => this.stop(w)));
  }
}
