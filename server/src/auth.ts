import { FastifyInstance } from "fastify";
import { z } from "zod";
import { UnauthorizedError, ForbiddenError } from "./errors.js";

export type Scope = "read" | "write" | "admin";

export interface ApiKey {
  name: string;
  key: string;
  scopes: Scope[];
}

function constantTimeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

export function parseApiKeys(keysJson: string): ApiKey[] {
  const keysSchema = z.array(
    z.object({
      name: z.string(),
      key: z.string(),
      scopes: z.array(z.enum(["read", "write", "admin"])),
    })
  );

  return keysSchema.parse(JSON.parse(keysJson));
}

export function setupAuthPlugin(fastify: FastifyInstance, keys: ApiKey[]) {
  const keyMap = new Map(keys.map((k) => [k.key, k]));

  fastify.decorate("apiKeys", keyMap);
  fastify.decorate("currentScope", null as Scope | null);

  fastify.addHook("onRequest", async (request: any, _reply) => {
    // Skip auth for health checks
    if (
      request.url === "/healthz" ||
      request.url === "/readyz" ||
      request.url === "/openapi.json"
    ) {
      return;
    }

    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedError();
    }

    const token = authHeader.slice(7);
    let found: ApiKey | undefined;

    for (const key of keys) {
      if (constantTimeCompare(token, key.key)) {
        found = key;
        break;
      }
    }

    if (!found) {
      throw new UnauthorizedError();
    }

    request.scope = found.scopes;
  });
}

export function requireScope(requiredScope: Scope) {
  return async (request: any) => {
    const scopes: Scope[] = request.scope || [];

    const scopeHierarchy: Record<Scope, number> = {
      read: 0,
      write: 1,
      admin: 2,
    };

    const hasScope = scopes.some(
      (s) => scopeHierarchy[s] >= scopeHierarchy[requiredScope]
    );

    if (!hasScope) {
      throw new ForbiddenError(`Requires scope: ${requiredScope}`);
    }
  };
}
