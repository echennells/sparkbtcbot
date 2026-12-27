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
    expect(env.no_grpc_proxy).toBe("localhost,.internal,127.0.0.1,::1");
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

// Review 2026-12-27: guards on the values and on what the note claims.
describe("applyProxyEnv guards", () => {
  const SECRET = "FAKE-S3cret";
  it("R1-1: a URL gRPC and Node can't use changes nothing, never throws, and never prints its value", () => {
    for (const bad of [`http://agent:${SECRET}@10.1.2.3:313128`, "proxy.corp:8080", "10.1.2.3:3128", `http://agent:${SECRET}@bad host:80`]) {
      const httpModule = httpWith();
      const { plan, lines, env } = run({ HTTPS_PROXY: bad }, httpModule);
      expect(plan.grpc, bad).toBe("invalid");
      expect(plan.fetch, bad).toBe("invalid");
      expect(env.grpc_proxy, bad).toBeUndefined();
      expect(httpModule.setGlobalProxyFromEnv, bad).not.toHaveBeenCalled();
      expect(lines.join("\n"), bad).toMatch(/HTTPS_PROXY isn't a proxy URL/);
      expect(lines.join("\n"), bad).not.toContain(SECRET);
      expect(lines.join("\n"), bad).not.toContain("10.1.2.3");
    }
  });
  it("R1-1: a setter that throws (its message is the URL) is caught, and the URL stays out of the note", () => {
    const httpModule = { setGlobalProxyFromEnv: vi.fn(() => { throw new Error(`http://agent:${SECRET}@proxy:3128`); }) };
    let out;
    expect(() => { out = run({ HTTPS_PROXY: `http://agent:${SECRET}@proxy:3128` }, httpModule); }).not.toThrow();
    expect(out.plan.fetch).toBe("refused");
    expect(out.lines.join("\n")).toMatch(/Node refused the proxy settings/);
    expect(out.lines.join("\n")).not.toContain(SECRET);
  });
  it("R1-3: HTTP always skips the proxy for localhost", () => {
    const { httpModule } = run({ HTTPS_PROXY: "http://proxy:3128", HTTP_PROXY: "http://proxy:3128" });
    const settings = httpModule.setGlobalProxyFromEnv.mock.calls[0][0];
    expect(settings.NO_PROXY.split(",")).toEqual(expect.arrayContaining(["localhost", "127.0.0.1", "::1"]));
    expect(settings).toMatchObject({ HTTPS_PROXY: "http://proxy:3128", HTTP_PROXY: "http://proxy:3128" });
  });
  it("R1-4: NO_PROXY reaches gRPC trimmed, with no empty entry; '*' leaves gRPC alone", () => {
    expect(run({ HTTPS_PROXY: "http://proxy:3128", NO_PROXY: " localhost, .internal,,a.example ," }).env.no_grpc_proxy)
      .toBe("localhost,.internal,a.example,127.0.0.1,::1");
    const star = run({ HTTPS_PROXY: "http://proxy:3128", NO_PROXY: "*" });
    expect(star.plan.grpc).toBe("excluded");
    expect(star.env.grpc_proxy).toBeUndefined();
  });
  it("R1-6: an https:// proxy isn't given to gRPC, and the note says so", () => {
    const { plan, env, lines } = run({ HTTPS_PROXY: "https://proxy:3128" });
    expect(plan.grpc).toBe("unsupported");
    expect(env.grpc_proxy).toBeUndefined();
    expect(plan.fetch).toBe("enabled");
    expect(lines[0]).toMatch(/gRPC can't use an https:\/\/ proxy/);
    expect(lines[0]).not.toMatch(/grpc_proxy now carries it/);
  });
  it("R1-6: grpc_proxy alone doesn't claim to change HTTP (Node's setter ignores it)", () => {
    const { plan, lines, httpModule } = run({ grpc_proxy: "http://proxy:3128" });
    expect(plan).toMatchObject({ grpc: "already", fetch: "none" });
    expect(httpModule.setGlobalProxyFromEnv).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });
  it("R1-7: SPARK_PROXY_ENV accepts the same opt-out words as SPARK_PRIVACY", () => {
    for (const v of ["off", "false", "0", "no", " Off ", "NO"]) {
      const { plan, httpModule } = run({ HTTPS_PROXY: "http://proxy:3128", SPARK_PROXY_ENV: v });
      expect(plan.off, v).toBe(true);
      expect(httpModule.setGlobalProxyFromEnv, v).not.toHaveBeenCalled();
    }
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
