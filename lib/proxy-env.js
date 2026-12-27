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
//     on at runtime where Node has it (24.22.1 does).
// curl honours HTTPS_PROXY, so the proxy "works" while the wallet doesn't.
//
// applyProxyEnv() fills those gaps, once per process, only when a proxy
// variable is already set: it never invents one, never overrides a lowercase
// variable or grpc_proxy someone set, and SPARK_PROXY_ENV=off (or false, 0,
// no, as for SPARK_PRIVACY) leaves everything alone. sparkWalletOptions()
// calls it, so every wallet this package opens is covered.
//
// What it changes is process-wide, by design: this package is a wallet runtime
// for agents, whose programs exist for the wallet. When a proxy is set, ALL of
// this program's HTTP (fetch, http, https) then goes through it, except
// localhost, and every gRPC client reads grpc_proxy (review 2026-12-27, R1-2).
//
// Guards (same review): a value Node or gRPC can't use changes nothing and is
// reported by its variable's NAME only, never its value, which can hold a
// password (R1-1); localhost always goes direct, so a local http L402 test
// never passes through the proxy (R1-3); NO_PROXY is cleaned before gRPC sees
// it, because grpc-js treats an empty entry as "every host" and doesn't trim
// (R1-4); the note reports only what really took effect (R1-6).

import http from "node:http";
import { OPT_OUT_VALUES } from "./wallet-privacy.js";

const LOOPBACK = ["localhost", "127.0.0.1", "::1"];

let applied = null;

const set = (v) => typeof v === "string" && v.trim() !== "";

// NO_PROXY as clean entries: trimmed, no empty ones, loopback always included.
function noProxyEntries(value) {
  const entries = String(value ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  for (const host of LOOPBACK) if (!entries.includes(host)) entries.push(host);
  return entries;
}

// A proxy URL Node and gRPC can parse: an http: or https: scheme and a host.
function proxyUrl(value) {
  try {
    const u = new URL(String(value).trim());
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname ? u : null;
  } catch {
    return null;
  }
}

// Exported for tests: `env` and `httpModule` are injectable so a test never
// changes this process's proxy settings. Changes nothing itself.
export function proxyEnvPlan(env = process.env, httpModule = http) {
  if (OPT_OUT_VALUES.includes(String(env.SPARK_PROXY_ENV ?? "").trim().toLowerCase())) {
    return { grpc: "none", fetch: "none", note: null, off: true };
  }
  const upper = set(env.HTTPS_PROXY) ? "HTTPS_PROXY" : set(env.HTTP_PROXY) ? "HTTP_PROXY" : null;
  const grpcReads = ["grpc_proxy", "https_proxy", "http_proxy"].find((k) => set(env[k])) ?? null;
  // Node's setter reads these; it ignores grpc_proxy.
  const fetchVar = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].find((k) => set(env[k])) ?? null;
  if (!upper && !grpcReads && !fetchVar) return { grpc: "none", fetch: "none", note: null };

  const parts = [];
  const noProxy = noProxyEntries(env.NO_PROXY ?? env.no_proxy);

  let grpc = "none";
  if (grpcReads) {
    grpc = "already";
  } else if (upper) {
    const u = proxyUrl(env[upper]);
    if (!u) {
      grpc = "invalid";
      parts.push(`${upper} isn't a proxy URL gRPC can use (it must look like http://host:port), so gRPC was left alone`);
    } else if (u.protocol !== "http:") {
      grpc = "unsupported";
      parts.push(`gRPC can't use an ${u.protocol}// proxy, so it was left alone (set grpc_proxy to an http:// proxy)`);
    } else if (noProxy.includes("*")) {
      grpc = "excluded"; // NO_PROXY=* means no proxy for any host
    } else {
      grpc = "set";
      parts.push(`${upper} is set, but gRPC reads only lowercase proxy variables, so grpc_proxy now carries it`);
    }
  }

  let fetchState = "none";
  if (fetchVar) {
    if (env.NODE_USE_ENV_PROXY === "1") fetchState = "env";
    else if (typeof httpModule?.setGlobalProxyFromEnv !== "function") {
      fetchState = "unsupported";
      parts.push("this Node can't send HTTP through it from inside the process: start Node with NODE_USE_ENV_PROXY=1, on a version that supports it");
    } else if (!proxyUrl(env[fetchVar])) {
      fetchState = "invalid";
      parts.push(`${fetchVar} isn't a proxy URL Node can use, so HTTP was left alone`);
    } else {
      fetchState = "enabled";
      parts.push("all of this program's HTTP (fetch, http, https) now goes through the proxy too, except localhost");
    }
  }

  const note = parts.length ? `sparkbtcbot: proxy: ${parts.join("; ")}. SPARK_PROXY_ENV=off leaves proxy settings alone.` : null;
  return { grpc, fetch: fetchState, note, upper, noProxy };
}

// Apply the plan to this process (once). `log` receives the note, if any.
// Never throws, and never puts a proxy value in a message.
export function applyProxyEnv({ env = process.env, httpModule = http, log = (line) => process.stderr.write(line + "\n") } = {}) {
  if (applied && env === process.env) return applied;
  const plan = proxyEnvPlan(env, httpModule);
  if (plan.grpc === "set") {
    env.grpc_proxy = env[plan.upper].trim();
    // gRPC reads no_grpc_proxy before no_proxy; leave a lowercase list alone.
    if (!set(env.no_grpc_proxy) && !set(env.no_proxy)) env.no_grpc_proxy = plan.noProxy.join(",");
  }
  if (plan.fetch === "enabled") {
    const settings = { NO_PROXY: plan.noProxy.join(",") };
    const httpsProxy = env.HTTPS_PROXY ?? env.https_proxy;
    const httpProxy = env.HTTP_PROXY ?? env.http_proxy;
    if (set(httpsProxy)) settings.HTTPS_PROXY = httpsProxy.trim();
    if (set(httpProxy)) settings.HTTP_PROXY = httpProxy.trim();
    try {
      httpModule.setGlobalProxyFromEnv(settings);
    } catch {
      // Node's message can be the whole proxy URL, password included: drop it.
      plan.fetch = "refused";
      plan.note = (plan.note ?? "sparkbtcbot: proxy: .")
        .replace("all of this program's HTTP (fetch, http, https) now goes through the proxy too, except localhost", "Node refused the proxy settings, so HTTP was left alone");
    }
  }
  if (plan.note) log(plan.note);
  const { upper, noProxy, ...result } = plan;
  if (env === process.env) applied = result;
  return result;
}
