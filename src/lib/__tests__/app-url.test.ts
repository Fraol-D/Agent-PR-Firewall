/**
 * Unit tests for centralized public app URL resolution (`getAppUrl`).
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/__tests__/app-url.test.ts
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { getAppUrl } from "@/lib/app-url";

const MANAGED_ENV_KEYS = [
  "NEXT_PUBLIC_APP_URL",
  "VERCEL_ENV",
  "VERCEL_URL",
  "NODE_ENV",
] as const;

type ManagedEnvKey = (typeof MANAGED_ENV_KEYS)[number];

describe("getAppUrl", () => {
  const env = process.env as Record<string, string | undefined>;
  const savedEnv = {} as Record<ManagedEnvKey, string | undefined>;

  beforeEach(() => {
    for (const key of MANAGED_ENV_KEYS) {
      savedEnv[key] = env[key];
      delete env[key];
    }
  });

  afterEach(() => {
    for (const key of MANAGED_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete env[key];
      } else {
        env[key] = savedEnv[key];
      }
    }
  });

  test("returns trimmed NEXT_PUBLIC_APP_URL without trailing slash and prioritizes it over other env vars", () => {
    env.NEXT_PUBLIC_APP_URL = "  https://veris.example.com/  ";
    env.VERCEL_ENV = "preview";
    env.VERCEL_URL = "preview.vercel.app";
    env.NODE_ENV = "production";

    assert.equal(
      getAppUrl("https://request-origin.example.com"),
      "https://veris.example.com",
    );
  });

  test("returns https://VERCEL_URL in Vercel preview when NEXT_PUBLIC_APP_URL is unset or blank", () => {
    env.NEXT_PUBLIC_APP_URL = "   ";
    env.VERCEL_ENV = "preview";
    env.VERCEL_URL = "veris-git-feature.vercel.app";
    env.NODE_ENV = "production";

    assert.equal(getAppUrl(), "https://veris-git-feature.vercel.app");
  });

  test("in production without NEXT_PUBLIC_APP_URL, logs console.error once and returns requestOrigin when given", () => {
    env.NODE_ENV = "production";

    const originalConsoleError = console.error;
    const errorCalls: string[] = [];
    console.error = (...args: unknown[]) => {
      errorCalls.push(args.map((a) => String(a)).join(" "));
    };

    try {
      assert.equal(
        getAppUrl("https://app.veris.dev/"),
        "https://app.veris.dev",
      );
      assert.equal(
        getAppUrl("https://other.veris.dev"),
        "https://other.veris.dev",
      );
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(errorCalls.length, 1);
    assert.equal(errorCalls[0], "NEXT_PUBLIC_APP_URL is not set");
  });

  test("in production (VERCEL_ENV or NODE_ENV) without NEXT_PUBLIC_APP_URL or requestOrigin, throws", () => {
    const originalConsoleError = console.error;
    console.error = () => {};

    try {
      env.VERCEL_ENV = "production";
      env.NODE_ENV = "development";
      assert.throws(
        () => getAppUrl(),
        {
          name: "Error",
          message: "NEXT_PUBLIC_APP_URL is required in production",
        },
      );

      delete env.VERCEL_ENV;
      env.NODE_ENV = "production";
      assert.throws(
        () => getAppUrl("   "),
        {
          name: "Error",
          message: "NEXT_PUBLIC_APP_URL is required in production",
        },
      );
    } finally {
      console.error = originalConsoleError;
    }
  });

  test("falls back to http://localhost:3000 in non-production environments", () => {
    env.NODE_ENV = "development";
    env.VERCEL_ENV = "development";
    env.VERCEL_URL = "ignored-in-dev.vercel.app";

    assert.equal(getAppUrl(), "http://localhost:3000");

    delete env.NODE_ENV;
    delete env.VERCEL_ENV;
    delete env.VERCEL_URL;
    assert.equal(
      getAppUrl("https://ignored-in-dev.example.com"),
      "http://localhost:3000",
    );
  });
});
