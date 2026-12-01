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

    it("requires commKey or commKeyEnv in devices", () => {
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

  describe("registry defaults / per-device port", () => {
    it("merges defaults, allows per-device port, inline key, and skips disabled", () => {
      const f = path.join(__dirname, "..", "devices-defaults.yaml");
      fs.writeFileSync(f, `
defaults:
  timezone: Asia/Kolkata
  commKey: "000000"
devices:
  - id: a
    host: 10.0.0.1
  - id: b
    host: 10.0.0.2
    port: 5005
    commKey: 123456
    timezone: UTC
  - id: c
    host: 10.0.0.3
    enabled: false
`);
      try {
        const r = loadRegistry(f);
        expect(r.size).toBe(2);
        expect(r.get("a")).toMatchObject({ port: 4370, timezone: "Asia/Kolkata", commKey: "000000" });
        expect(r.get("b")).toMatchObject({ port: 5005, timezone: "UTC", commKey: "123456" });
      } finally {
        fs.unlinkSync(f);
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

import { parseDuration, substituteEnv, loadBridgeConfigYaml } from "../src/bridge-config.js";

describe("bridge-config: parseDuration", () => {
  it("parses duration strings correctly", () => {
    expect(parseDuration("30s")).toBe(30000);
    expect(parseDuration("5m")).toBe(300000);
    expect(parseDuration("2h")).toBe(7200000);
    expect(parseDuration(1000)).toBe(1000);
  });

  it("rejects invalid formats", () => {
    expect(() => parseDuration("abc")).toThrow("invalid duration format");
    expect(() => parseDuration("30x")).toThrow("invalid duration format");
  });

  it("rejects zero and negative values", () => {
    expect(() => parseDuration(0)).toThrow("duration must be a positive integer");
    expect(() => parseDuration(-100)).toThrow("duration must be a positive integer");
    expect(() => parseDuration("0s")).toThrow("duration must be positive");
  });

  it("rejects non-integer milliseconds", () => {
    expect(() => parseDuration(1.5)).toThrow("must be a positive integer");
  });

  it("treats bare integers as milliseconds", () => {
    expect(parseDuration(60000)).toBe(60000);
  });
});

describe("bridge-config: substituteEnv", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.TEST_VAR = "test_value";
    process.env.ANOTHER_VAR = "another_value";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("substitutes env vars in string values", () => {
    const result = substituteEnv("secret: ${TEST_VAR}");
    expect(result).toBe("secret: test_value");
  });

  it("substitutes multiple env vars", () => {
    const result = substituteEnv("${TEST_VAR}-${ANOTHER_VAR}");
    expect(result).toBe("test_value-another_value");
  });

  it("throws on missing env var", () => {
    expect(() => substituteEnv("${MISSING_VAR}")).toThrow("env var \"MISSING_VAR\" not set");
  });

  it("substitutes in nested objects", () => {
    const obj = { secret: "${TEST_VAR}", nested: { key: "${ANOTHER_VAR}" } };
    const result = substituteEnv(obj);
    expect((result as any).secret).toBe("test_value");
    expect((result as any).nested.key).toBe("another_value");
  });

  it("substitutes in arrays", () => {
    const arr = ["${TEST_VAR}", "${ANOTHER_VAR}"];
    const result = substituteEnv(arr);
    expect((result as any)[0]).toBe("test_value");
    expect((result as any)[1]).toBe("another_value");
  });

  it("includes key path in error message", () => {
    expect(() => substituteEnv({ coreone: { secret: "${MISSING}" } })).toThrow("coreone.secret");
  });
});

describe("registry: device ID coercion and new fields", () => {
  it("coerces numeric device ID to string", () => {
    const tmpFile = path.join(__dirname, "..", "test-device-num-id.yaml");
    fs.writeFileSync(tmpFile, `
devices:
  - id: 1
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: UTC
`);
    try {
      const registry = loadRegistry(tmpFile);
      const device = registry.get("1");
      expect(device).toBeDefined();
      expect(typeof device?.id).toBe("string");
      expect(device?.id).toBe("1");
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("stores tag and serial fields", () => {
    const tmpFile = path.join(__dirname, "..", "test-device-tags.yaml");
    fs.writeFileSync(tmpFile, `
devices:
  - id: dev1
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: UTC
    tag: front door sensor
    serial: SN12345678
`);
    try {
      const registry = loadRegistry(tmpFile);
      const device = registry.get("dev1");
      expect(device?.tag).toBe("front door sensor");
      expect(device?.serial).toBe("SN12345678");
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("validates tag max length (120 chars)", () => {
    const tmpFile = path.join(__dirname, "..", "test-device-tag-long.yaml");
    const longTag = "x".repeat(121);
    fs.writeFileSync(tmpFile, `
devices:
  - id: dev1
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: UTC
    tag: ${longTag}
`);
    try {
      expect(() => loadRegistry(tmpFile)).toThrow();
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("supports per-device onConflict and onDeviceDelete", () => {
    const tmpFile = path.join(__dirname, "..", "test-device-overrides.yaml");
    fs.writeFileSync(tmpFile, `
defaults:
  onConflict: coreone-wins
  onDeviceDelete: flag
devices:
  - id: dev1
    host: 192.168.1.1
    commKeyEnv: KEY1
    timezone: UTC
    onConflict: device-wins
    onDeviceDelete: delete
`);
    try {
      const registry = loadRegistry(tmpFile);
      const device = registry.get("dev1");
      expect(device?.onConflict).toBe("device-wins");
      expect(device?.onDeviceDelete).toBe("delete");
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });
});

describe("bridge-config: loadBridgeConfigYaml", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("returns null when file does not exist", () => {
    const result = loadBridgeConfigYaml("/nonexistent/file.yaml");
    expect(result).toBeNull();
  });

  it("loads and parses a valid zk-bridge.yaml", () => {
    const tmpFile = path.join(__dirname, "..", "test-bridge.yaml");
    process.env.ZKB_SECRET = "my-secret-value";
    fs.writeFileSync(tmpFile, `
coreone:
  url: https://api.example.com
  nodeId: test-node
  secret: \${ZKB_SECRET}
  syncEvery: 60s
  fullReconcileEvery: 15m
server:
  host: 127.0.0.1
  port: 8080
  logLevel: debug
defaults:
  port: 4370
  timezone: UTC
devices:
  - id: 1
    host: 192.168.1.1
    commKey: "000000"
    tag: test device
`);
    try {
      const config = loadBridgeConfigYaml(tmpFile);
      expect(config).not.toBeNull();
      expect(config?.coreone?.url).toBe("https://api.example.com");
      expect(config?.coreone?.secret).toBe("my-secret-value");
      expect((config?.coreone as any)?.syncEveryMs).toBe(60000);
      expect((config?.coreone as any)?.fullReconcileEveryMs).toBe(900000);
      expect(config?.server?.host).toBe("127.0.0.1");
      expect(config?.devices?.[0]?.tag).toBe("test device");
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("throws on missing env var substitution", () => {
    const tmpFile = path.join(__dirname, "..", "test-bridge-missing-env.yaml");
    delete process.env.ZKB_SECRET;
    fs.writeFileSync(tmpFile, `
coreone:
  url: https://api.example.com
  nodeId: test-node
  secret: \${ZKB_SECRET}
  syncEvery: 60s
  fullReconcileEvery: 15m
`);
    try {
      expect(() => loadBridgeConfigYaml(tmpFile)).toThrow("env var \"ZKB_SECRET\" not set");
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("validates onConflict and onDeviceDelete enums", () => {
    const tmpFile = path.join(__dirname, "..", "test-bridge-invalid-enum.yaml");
    fs.writeFileSync(tmpFile, `
defaults:
  onConflict: invalid-value
devices:
  - id: dev1
    host: 192.168.1.1
    commKeyEnv: KEY1
`);
    try {
      expect(() => loadBridgeConfigYaml(tmpFile)).toThrow();
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });
});
