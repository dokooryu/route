import { spawn } from "node:child_process";
import { join } from "node:path";

const rawPort = process.env.PORT ?? "3000";
const port = Number(rawPort);
if (!/^\d+$/.test(rawPort) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

// Container builds do not embed Supabase values. Require them at runtime so a
// missing deployment setting cannot silently publish an unauthenticated app.
for (const name of ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"]) {
  const value = process.env[name]?.trim();
  if (!value || /YOUR_PROJECT|YOUR_KEY/.test(value)) {
    throw new Error(`${name} must be configured in the deployment environment.`);
  }
  process.env[name] = value;
}
try {
  if (new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).protocol !== "https:") throw new Error();
} catch {
  throw new Error("NEXT_PUBLIC_SUPABASE_URL must be a valid HTTPS URL.");
}

// Use Node directly so production does not need npm, a shell, or local-only flags.
const server = spawn(process.execPath, [
  join(process.cwd(), "..", "..", "node_modules", "next", "dist", "bin", "next"), "start", "--hostname", "0.0.0.0", "--port", String(port),
], {
  stdio: "inherit",
  env: { ...process.env, NODE_ENV: "production" },
});

const handlers = new Map();
for (const signal of ["SIGINT", "SIGTERM"]) {
  const handler = () => {
    if (server.exitCode === null && server.signalCode === null) server.kill(signal);
  };
  handlers.set(signal, handler);
  process.on(signal, handler);
}

server.once("error", (error) => {
  console.error("ROUTE server failed to start:", error.message);
  process.exitCode = 1;
});
server.once("close", (code, signal) => {
  for (const [name, handler] of handlers) process.off(name, handler);
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
});
