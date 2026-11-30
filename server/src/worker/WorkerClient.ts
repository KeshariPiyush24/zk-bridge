import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { RequestTimeoutError } from "../errors.js";

interface WorkerRequest {
  id: string;
  op: "call" | "ping" | "shutdown";
  method?: string;
  args?: WorkerArg[];
}

interface WorkerArg {
  in?: string | number | boolean;
  out?: "bstr" | "i32" | "bool" | "f64";
}

interface WorkerResponse {
  id: string;
  ok: boolean;
  ret?: unknown;
  out?: (unknown | null)[];
  error?: { code: string; message: string; hresult?: string };
}

export interface WorkerCallResult {
  ret: unknown;
  out: (unknown | null)[];
}

export class WorkerClient extends EventEmitter {
  private process: ChildProcess | null = null;
  private pendingRequests = new Map<
    string,
    {
      resolve: (result: WorkerCallResult) => void;
      reject: (error: Error) => void;
      timeout: NodeJS.Timeout;
    }
  >();
  private nextId = 0;
  private ready = false;

  constructor(
    private cmd: string,
    private args: string[],
    private env: Record<string, string>,
    private timeoutMs: number
  ) {
    super();
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.process = spawn(this.cmd, this.args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...this.env },
        });

        if (!this.process.stdout || !this.process.stderr) {
          reject(new Error("Failed to open worker streams"));
          return;
        }

        let buffer = "";

        this.process.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf-8");
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (!line) continue;

            try {
              const response = JSON.parse(line) as unknown;

              if (
                typeof response === "object" &&
                response !== null &&
                "event" in response &&
                (response as any).event === "ready"
              ) {
                this.ready = true;
                this.emit("ready");
                resolve();
                continue;
              }

              this.handleResponse(response as WorkerResponse);
            } catch (err) {
              reject(new Error(`Failed to parse worker response: ${line}`));
            }
          }
        });

        this.process.stderr.on("data", (chunk: Buffer) => {
          // Worker logs to stderr; we just log them
          process.stderr.write(chunk);
        });

        this.process.on("exit", (code, signal) => {
          this.ready = false;
          const reason = signal ? `signal ${signal}` : `code ${code}`;
          const err = new Error(`Worker process exited: ${reason}`);

          // Reject all pending requests
          for (const { reject, timeout } of this.pendingRequests.values()) {
            clearTimeout(timeout);
            reject(err);
          }
          this.pendingRequests.clear();

          this.emit("exit", code, signal);
        });

        this.process.on("error", (err) => {
          reject(err);
        });

        // Timeout for the initial ready
        const readyTimeout = setTimeout(() => {
          reject(new Error("Worker ready timeout"));
        }, this.timeoutMs);

        this.once("ready", () => {
          clearTimeout(readyTimeout);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  async call(method: string, args: WorkerArg[]): Promise<WorkerCallResult> {
    if (!this.ready || !this.process || !this.process.stdin) {
      throw new Error("Worker not ready");
    }

    const id = String(++this.nextId);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new RequestTimeoutError(`Worker call timeout: ${method}`));
      }, this.timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timeout });

      const request: WorkerRequest = {
        id,
        op: "call",
        method,
        args,
      };

      try {
        this.process!.stdin!.write(JSON.stringify(request) + "\n");
      } catch (err) {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  async ping(): Promise<void> {
    if (!this.ready || !this.process || !this.process.stdin) {
      throw new Error("Worker not ready");
    }

    const id = String(++this.nextId);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new RequestTimeoutError("Worker ping timeout"));
      }, this.timeoutMs);

      this.pendingRequests.set(id, {
        resolve: () => resolve(),
        reject,
        timeout,
      });

      const request: WorkerRequest = { id, op: "ping" };

      try {
        this.process!.stdin!.write(JSON.stringify(request) + "\n");
      } catch (err) {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  async shutdown(): Promise<void> {
    if (!this.process || !this.process.stdin) {
      return;
    }

    const id = String(++this.nextId);

    const request: WorkerRequest = { id, op: "shutdown" };
    this.process.stdin.write(JSON.stringify(request) + "\n");

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.kill();
        resolve();
      }, 5000);

      this.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  kill(): void {
    if (this.process) {
      this.process.kill("SIGTERM");
    }
  }

  private handleResponse(response: WorkerResponse): void {
    const pending = this.pendingRequests.get(response.id);
    if (!pending) {
      return; // Unexpected response
    }

    clearTimeout(pending.timeout);
    this.pendingRequests.delete(response.id);

    if (response.ok) {
      pending.resolve({
        ret: response.ret,
        out: response.out || [],
      });
    } else {
      const error = new Error(
        `Worker error: ${response.error?.code}: ${response.error?.message}`
      );
      pending.reject(error);
    }
  }
}
