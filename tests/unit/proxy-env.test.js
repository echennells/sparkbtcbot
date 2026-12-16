import { describe, it, expect, vi } from "vitest";
import { proxyEnvPlan, applyProxyEnv } from "../../lib/proxy-env.js";

// Field report 2026-12-15: in a sandbox that set only uppercase HTTPS_PROXY,
// setup timed out. gRPC reads only lowercase proxy variables, and fetch none
// at all unless Node started with NODE_USE_ENV_PROXY=1. Every test here passes
// its own env object and a stand-in http module, so the test process's own
// proxy settings never change.
const httpWith = () => ({ setGlobalProxyFromEnv: vi.fn() });
const run = (env, httpModule = httpWith()) => {
  const lines = [];
  const plan = applyProxyEnv({ env, httpModule, log: (l) => lines.push(l) });
  return { plan, lines, httpModule, env };
};

describe("applyProxyEnv", () => {
  it("copies uppercase HTTPS_PROXY into grpc_proxy and turns on fetch's proxy", () => {
    const { plan, lines, httpModule, env } = run({ HTTPS_PROXY: "http://proxy:3128" });
    expect(env.grpc_proxy).toBe("http://proxy:3128");
    expect(httpModule.setGlobalProxyFromEnv).toHaveBeenCalledTimes(1);
    expect(plan).toMatchObject({ grpc: "set", fetch: "enabled" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/HTTPS_PROXY is set, but gRPC reads only lowercase/);
    expect(lines[0]).toMatch(/SPARK_PROXY_ENV=off/);
  });

  it("falls back to HTTP_PROXY, and carries NO_PROXY with it", () => {
    const { env } = run({ HTTP_PROXY: "http://proxy:3128", NO_PROXY: "localhost,.internal" });
    expect(env.grpc_proxy).toBe("http://proxy:3128");
    expect(env.no_grpc_proxy).toBe("localhost,.internal");
  });

  it("leaves a lowercase exclusion list alone", () => {
    const { env } = run({ HTTPS_PROXY: "http://proxy:3128", NO_PROXY: "a", no_proxy: "b" });
    expect(env.no_grpc_proxy).toBeUndefined();
  });

  it("never overrides a lowercase variable gRPC already reads", () => {
    for (const k of ["grpc_proxy", "https_proxy", "http_proxy"]) {
      const { plan, env } = run({ HTTPS_PROXY: "http://upper:1", [k]: "http://lower:2" });
      expect(plan.grpc).toBe("already");
      expect(env[k]).toBe("http://lower:2");
      if (k !== "grpc_proxy") expect(env.grpc_proxy).toBeUndefined();
    }
  });

  it("does nothing when no proxy is set", () => {
    const { plan, lines, httpModule, env } = run({});
    expect(plan).toMatchObject({ grpc: "none", fetch: "none", note: null });
    expect(httpModule.setGlobalProxyFromEnv).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    expect(env.grpc_proxy).toBeUndefined();
  });

  it("does nothing with SPARK_PROXY_ENV=off", () => {
    const { plan, httpModule, env } = run({ HTTPS_PROXY: "http://proxy:3128", SPARK_PROXY_ENV: "OFF" });
    expect(plan.grpc).toBe("none");
    expect(env.grpc_proxy).toBeUndefined();
    expect(httpModule.setGlobalProxyFromEnv).not.toHaveBeenCalled();
  });

  it("leaves fetch to Node when NODE_USE_ENV_PROXY=1", () => {
    const { plan, httpModule } = run({ HTTPS_PROXY: "http://proxy:3128", NODE_USE_ENV_PROXY: "1" });
    expect(plan.fetch).toBe("env");
    expect(httpModule.setGlobalProxyFromEnv).not.toHaveBeenCalled();
  });

  it("on a Node without setGlobalProxyFromEnv, says how to start it instead", () => {
    const { plan, lines } = run({ HTTPS_PROXY: "http://proxy:3128" }, {});
    expect(plan.fetch).toBe("unsupported");
    expect(lines[0]).toMatch(/NODE_USE_ENV_PROXY=1/);
  });

  it("is quiet when gRPC is already covered and Node handles fetch", () => {
    const { lines } = run({ https_proxy: "http://proxy:3128", NODE_USE_ENV_PROXY: "1" });
    expect(lines).toEqual([]);
  });
});

describe("proxyEnvPlan", () => {
  it("changes nothing itself", () => {
    const env = { HTTPS_PROXY: "http://proxy:3128" };
    const httpModule = httpWith();
    expect(proxyEnvPlan(env, httpModule).grpc).toBe("set");
    expect(env.grpc_proxy).toBeUndefined();
    expect(httpModule.setGlobalProxyFromEnv).not.toHaveBeenCalled();
  });
});
