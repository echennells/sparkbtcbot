// Make a proxy set in the environment reach the two clients that ignore it.
// SDK-free.
//
// A sandbox, CI runner or corporate host that only reaches the internet
// through a proxy usually says so with uppercase HTTPS_PROXY. Two clients in
// this process don't read that (MEASURED 2026-12-15, @grpc/grpc-js 1.14.7,
// Node 24.22.1):
//   - gRPC, which carries every call to the Spark operators, reads only
//     lowercase grpc_proxy, https_proxy, http_proxy (and no_grpc_proxy /
//     no_proxy). With only HTTPS_PROXY set it connects directly, and setup
//     times out with a generic connection error.
//   - Node's fetch ignores proxy variables unless the process started with
//     NODE_USE_ENV_PROXY=1. http.setGlobalProxyFromEnv() turns the same thing
//     on at runtime where Node has it (24.22.1 does), reading both cases and
//     honouring NO_PROXY.
// curl honours HTTPS_PROXY, so the proxy "works" while the wallet doesn't.
//
// applyProxyEnv() fills those gaps, once per process, only when a proxy
// variable is already set: the environment asked for a proxy, and this makes
// gRPC and fetch follow it. It never invents one, never overrides a lowercase
// variable or grpc_proxy someone set, and SPARK_PROXY_ENV=off leaves
// everything alone. sparkWalletOptions() calls it, so every wallet this
// package opens is covered.

import http from "node:http";

let applied = null;

const set = (v) => typeof v === "string" && v.trim() !== "";

// Exported for tests: `env` and `httpModule` are injectable so a test never
// changes this process's proxy settings. Returns what it did:
//   grpc:  "set" (grpc_proxy copied from the uppercase variable) | "already"
//          (gRPC already reads a lowercase one) | "none"
//   fetch: "enabled" | "env" (NODE_USE_ENV_PROXY=1 already) | "unsupported"
//          (this Node can't switch at runtime) | "none"
//   note:  one line for stderr when something was changed or can't be, else null
export function proxyEnvPlan(env = process.env, httpModule = http) {
  if (String(env.SPARK_PROXY_ENV ?? "").toLowerCase() === "off") {
    return { grpc: "none", fetch: "none", note: null, off: true };
  }
  const upper = set(env.HTTPS_PROXY) ? "HTTPS_PROXY" : set(env.HTTP_PROXY) ? "HTTP_PROXY" : null;
  const lower = ["grpc_proxy", "https_proxy", "http_proxy"].find((k) => set(env[k])) ?? null;
  if (!upper && !lower) return { grpc: "none", fetch: "none", note: null };

  const grpc = lower ? "already" : "set";
  let fetchState;
  if (env.NODE_USE_ENV_PROXY === "1") fetchState = "env";
  else if (typeof httpModule?.setGlobalProxyFromEnv === "function") fetchState = "enabled";
  else fetchState = "unsupported";

  const parts = [];
  if (grpc === "set") parts.push(`${upper} is set, but gRPC reads only lowercase proxy variables, so grpc_proxy now carries it`);
  if (fetchState === "enabled") parts.push("fetch now goes through the proxy");
  if (fetchState === "unsupported") parts.push(`this Node can't send fetch through it from inside the process: start Node with NODE_USE_ENV_PROXY=1, on a version that supports it`);
  const note = parts.length ? `sparkbtcbot: proxy: ${parts.join("; ")}. SPARK_PROXY_ENV=off leaves proxy settings alone.` : null;
  return { grpc, fetch: fetchState, note, upper };
}

// Apply the plan to this process (once). `log` receives the note, if any.
export function applyProxyEnv({ env = process.env, httpModule = http, log = (line) => process.stderr.write(line + "\n") } = {}) {
  if (applied && env === process.env) return applied;
  const plan = proxyEnvPlan(env, httpModule);
  if (plan.grpc === "set") {
    env.grpc_proxy = env[plan.upper];
    // The proxy's exclusions have to follow it, or gRPC would send excluded
    // hosts through the proxy.
    if (set(env.NO_PROXY) && !set(env.no_grpc_proxy) && !set(env.no_proxy)) env.no_grpc_proxy = env.NO_PROXY;
  }
  if (plan.fetch === "enabled") httpModule.setGlobalProxyFromEnv();
  if (plan.note) log(plan.note);
  if (env === process.env) applied = plan;
  return plan;
}
