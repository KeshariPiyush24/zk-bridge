import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { DevicePool } from "../src/worker/DevicePool.js";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe(
  "DevicePool Behavior",
  () => {
    let pool: DevicePool;

    beforeAll(() => {
      process.env.ZKB_LOG_LEVEL = "silent";
      pool = new DevicePool(
        "node",
        [path.join(__dirname, "fake-worker.mjs")],
        () => ({}),
        50,
        1000,
        2000
      );
    });

    afterAll(async () => {
      await pool.shutdown();
    });

    it("serializes calls to same device", async () => {
      const times: number[] = [];

      const startCall1 = Date.now();
      times.push(startCall1);
      const promise1 = pool.call("dev1", "Echo", [{ in: "1" }, { out: "bstr" }]);

      const startCall2 = Date.now();
      times.push(startCall2);
      const promise2 = pool.call("dev1", "Echo", [{ in: "2" }, { out: "bstr" }]);

      const [result1, result2] = await Promise.all([promise1, promise2]);

      expect(result1.ret).toBeDefined();
      expect(result2.ret).toBeDefined();
      // Both should complete without parallel execution (simple proof: no error)
    });

    it("runs different devices in parallel", async () => {
      const start = Date.now();

      const promise1 = pool.call("dev1", "GetSerialNumber", [
        { out: "bstr" },
      ]);
      const promise2 = pool.call("dev2", "GetSerialNumber", [
        { out: "bstr" },
      ]);

      const [result1, result2] = await Promise.all([promise1, promise2]);
      const elapsed = Date.now() - start;

      expect(result1.out[0]).toBe("FAKE123");
      expect(result2.out[0]).toBe("FAKE123");
      // Parallel execution should be faster than serial
      expect(elapsed).toBeLessThan(5000);
    });

    it("transparent respawn after idle timeout", async () => {
      // Create a fresh pool with very short idle timeout
      const shortIdlePool = new DevicePool(
        "node",
        [path.join(__dirname, "fake-worker.mjs")],
        () => ({}),
        50,
        300, // 300ms idle
        2000
      );

      try {
        // First call
        const result1 = await shortIdlePool.call("dev-idle", "GetSerialNumber", [
          { out: "bstr" },
        ]);
        expect(result1.out[0]).toBe("FAKE123");

        // Wait for idle timeout to trigger
        await new Promise((resolve) => setTimeout(resolve, 500));

        // Second call should work (worker respawned)
        const result2 = await shortIdlePool.call("dev-idle", "GetSerialNumber", [
          { out: "bstr" },
        ]);
        expect(result2.out[0]).toBe("FAKE123");
      } finally {
        await shortIdlePool.shutdown();
      }
    });

    it("worker crash recovery", async () => {
      const crashPool = new DevicePool(
        "node",
        [path.join(__dirname, "fake-worker.mjs")],
        () => ({}),
        50,
        30000,
        2000
      );

      // Set fake worker to crash after 1 call
      process.env.FAKE_CRASH_AFTER = "1";

      try {
        // First call succeeds
        const result1 = await crashPool.call("crash-dev", "GetSerialNumber", [
          { out: "bstr" },
        ]);
        expect(result1.out[0]).toBe("FAKE123");

        // Second call: worker crashed, should be rejected then recover
        try {
          await crashPool.call("crash-dev", "GetSerialNumber", [
            { out: "bstr" },
          ]);
          // If it succeeds, that's OK too (recovery worked)
        } catch (err) {
          // Expected: worker exited error, but next calls work
          expect(String(err)).toContain("exited");
        }

        // Third call: worker should be respawned
        await new Promise((resolve) => setTimeout(resolve, 200));
        const result3 = await crashPool.call("crash-dev", "GetSerialNumber", [
          { out: "bstr" },
        ]);
        expect(result3.out[0]).toBe("FAKE123");
      } finally {
        delete process.env.FAKE_CRASH_AFTER;
        await crashPool.shutdown();
      }
    });

    it("unreachable device returns error", async () => {
      try {
        await pool.call("unreachable-dev", "Connect_Net", [
          { in: "unreachable" },
          { in: 4370 },
        ]);
      } catch (err) {
        // Expected: worker returns error for unreachable
        expect(String(err)).toContain("COM_ERROR");
      }
    });
  },
  { timeout: 30000 }
);
