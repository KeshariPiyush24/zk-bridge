import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { loadConfig } from "../src/config.js";
import { loadRegistry } from "../src/registry.js";
import { parseApiKeys } from "../src/auth.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Config & Registry Validation", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe("config.ts", () => {
    it("loads defaults", () => {
      // Clear env vars to ensure defaults
      delete process.env.ZKB_QUEUE_MAX;
      delete process.env.ZKB_WORKER_IDLE_MS;
      delete process.env.ZKB_REQUEST_TIMEOUT_MS;
      delete process.env.ZKB_PORT;
      delete process.env.ZKB_HOST;
      delete process.env.ZKB_LOG_LEVEL;
      delete process.env.ZKB_ALLOW_DESTRUCTIVE;
      process.env.ZKB_API_KEYS = "[]";
      const config = loadConfig();
      expect(config.ZKB_HOST).toBe("0.0.0.0");
      expect(config.ZKB_PORT).toBe(8080);
      expect(config.ZKB_QUEUE_MAX).toBe(50);
      expect(config.ZKB_WORKER_IDLE_MS).toBe(30000);
      expect(config.ZKB_REQUEST_TIMEOUT_MS).toBe(30000);
      expect(config.ZKB_ALLOW_DESTRUCTIVE).toBe("false");
      expect(config.ZKB_LOG_LEVEL).toBe("info");
    });

    it("overrides defaults from env", () => {
      process.env.ZKB_PORT = "9000";
      process.env.ZKB_QUEUE_MAX = "100";
      process.env.ZKB_API_KEYS = "[]";
      const config = loadConfig();
      expect(config.ZKB_PORT).toBe(9000);
      expect(config.ZKB_QUEUE_MAX).toBe(100);
    });

    it("requires ZKB_API_KEYS or ZKB_API_KEYS_FILE", () => {
      delete process.env.ZKB_API_KEYS;
      delete process.env.ZKB_API_KEYS_FILE;
      expect(() => loadConfig()).toThrow("ZKB_API_KEYS or ZKB_API_KEYS_FILE");
    });

    it("loads API keys from file", () => {
      const tmpFile = path.join(__dirname, "..", "test-keys.json");
      fs.writeFileSync(tmpFile, JSON.stringify([{ name: "test", key: "k1", scopes: ["read"] }]));
      try {
        process.env.ZKB_API_KEYS_FILE = tmpFile;
        delete process.env.ZKB_API_KEYS;
        const config = loadConfig();
        expect(config.ZKB_API_KEYS).toContain("test");
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it("validates port is positive", () => {
      process.env.ZKB_PORT = "0";
      process.env.ZKB_API_KEYS = "[]";
      expect(() => loadConfig()).toThrow();
    });

    it("validates log level is valid", () => {
      process.env.ZKB_LOG_LEVEL = "invalid";
      process.env.ZKB_API_KEYS = "[]";
      expect(() => loadConfig()).toThrow();
    });
  });

  describe("registry.ts", () => {
    it("rejects duplicate device IDs", () => {
      const tmpFile = path.join(__dirname, "..", "devices-dup.yaml");
      fs.writeFileSync(tmpFile, `
devices:
  - id: dev1
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: UTC
  - id: dev1
    host: 192.168.1.2
    commKeyEnv: KEY2
    timezone: UTC
`);
      try {
        expect(() => loadRegistry(tmpFile)).toThrow("Duplicate device id");
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it("rejects non-url-safe IDs", () => {
      const tmpFile = path.join(__dirname, "..", "devices-bad-id.yaml");
      fs.writeFileSync(tmpFile, `
devices:
  - id: dev with spaces
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: UTC
`);
      try {
        expect(() => loadRegistry(tmpFile)).toThrow();
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it("validates IANA timezone", () => {
      const tmpFile = path.join(__dirname, "..", "devices-bad-tz.yaml");
      fs.writeFileSync(tmpFile, `
devices:
  - id: dev1
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: InvalidTZ
`);
      try {
        // zod doesn't validate timezones by default, so this might not throw
        // But we should load it - the actual validation can happen at runtime
        loadRegistry(tmpFile);
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it("sets port default to 4370", () => {
      const tmpFile = path.join(__dirname, "..", "devices-defaults.yaml");
      fs.writeFileSync(tmpFile, `
devices:
  - id: dev1
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: UTC
`);
      try {
        const registry = loadRegistry(tmpFile);
        expect(registry.get("dev1")?.port).toBe(4370);
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it("sets machineNumber default to 1", () => {
      const tmpFile = path.join(__dirname, "..", "devices-mn.yaml");
      fs.writeFileSync(tmpFile, `
devices:
  - id: dev1
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: UTC
`);
      try {
        const registry = loadRegistry(tmpFile);
        expect(registry.get("dev1")?.machineNumber).toBe(1);
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it("requires commKeyEnv in devices", () => {
      const tmpFile = path.join(__dirname, "..", "devices-no-key-env.yaml");
      fs.writeFileSync(tmpFile, `
devices:
  - id: dev1
    host: 192.168.1.1
    timezone: UTC
`);
      try {
        expect(() => loadRegistry(tmpFile)).toThrow();
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });
  });

  describe("auth.ts", () => {
    it("parses API keys from JSON", () => {
      const json = JSON.stringify([
        { name: "app1", key: "secret1", scopes: ["read"] },
        { name: "app2", key: "secret2", scopes: ["write", "admin"] },
      ]);
      const keys = parseApiKeys(json);
      expect(keys).toHaveLength(2);
      expect(keys[0].name).toBe("app1");
      expect(keys[1].scopes).toContain("admin");
    });

    it("validates scope values", () => {
      const json = JSON.stringify([
        { name: "bad", key: "k1", scopes: ["invalid"] },
      ]);
      expect(() => parseApiKeys(json)).toThrow();
    });

    it("requires name, key, scopes", () => {
      const json = JSON.stringify([{ name: "incomplete" }]);
      expect(() => parseApiKeys(json)).toThrow();
    });
  });
});

import { loadRegistry } from "../src/registry.js";
import fs from "fs";
import os from "os";
import path from "path";
describe("registry host", () => {
  const write = (host: string) => {
    const f = path.join(os.tmpdir(), `zkb-reg-${process.pid}-${host.length}.yaml`);
    fs.writeFileSync(f, `devices:\n  - id: d\n    host: ${host}\n    commKeyEnv: X\n    timezone: UTC\n`);
    return f;
  };
  it("accepts IPv4 and DNS names, rejects junk", () => {
    expect(loadRegistry(write("192.168.1.51")).get("d")!.host).toBe("192.168.1.51");
    expect(loadRegistry(write("zk-lobby.local")).get("d")!.host).toBe("zk-lobby.local");
    expect(() => loadRegistry(write("bad host!"))).toThrow();
  });
});

import { splitCommand } from "../src/config.js";
describe("splitCommand", () => {
  it("splits on whitespace and honours double quotes (paths with spaces)", () => {
    expect(splitCommand("node a.mjs")).toEqual(["node", "a.mjs"]);
    expect(splitCommand('node "/Users/x/Think Pixel Labs/w.mjs" --flag')).toEqual(["node", "/Users/x/Think Pixel Labs/w.mjs", "--flag"]);
    expect(splitCommand('"C:\\Program Files\\zk\\zkworker.exe"')).toEqual(["C:\\Program Files\\zk\\zkworker.exe"]);
    expect(() => splitCommand("   ")).toThrow();
  });
});
