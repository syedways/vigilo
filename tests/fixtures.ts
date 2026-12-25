import { $ } from "bun";
import { randomBytes } from "node:crypto";
import { expect } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const binary = process.env.VIGILO_TEST_BINARY ?? join(import.meta.dir, "../target/.lisette/bin/vigilo");
export const fixturePrefix = join(tmpdir(), "vigilo-integration-");
export const testTimeoutMs = 12_000;
const requestTimeoutMs = 2_000;
export const readinessLine = /^server: listening on (https?:\/\/127\.0\.0\.1:\d+)\r?\n/m;
const processOptions = { env: {}, stderr: "pipe", timeout: 8_000, killSignal: "SIGKILL" } as const;

export function runVigilo(args: string[], expectedCode = 0, input?: string) {
  const { exitCode, signalCode, stdout, stderr } = Bun.spawnSync([binary, ...args], {
    ...processOptions,
    stdin: input === undefined ? "ignore" : Buffer.from(input),
  });
  const error = stderr.toString();
  expect(exitCode, signalCode ? `vigilo received ${signalCode}: ${error}` : error).toBe(expectedCode);
  return { stdout: stdout.toString(), stderr: error };
}

export function checkServer(
  configPath: string,
  signal: "SIGTERM" | "SIGINT",
  check?: (address: string, reload: () => void) => Promise<void>,
  timeout: number = processOptions.timeout,
  env?: Record<string, string>,
) {
  return checkProcess("server", configPath, readinessLine, signal, check, timeout, env);
}

export async function checkProcess(
  role: "server" | "agent" | "demo",
  configPath: string,
  readyLine: RegExp,
  signal: "SIGTERM" | "SIGINT",
  check?: (match: string, reload: () => void) => Promise<void>,
  timeout: number = processOptions.timeout,
  env?: Record<string, string>,
) {
  const child = Bun.spawn([binary, role, configPath], {
    ...processOptions,
    env: env ? { ...processOptions.env, ...env } : processOptions.env,
    timeout,
  });
  const stderr = child.stderr.text();
  const ready = Promise.withResolvers<string>();
  let output = "";
  const stdout = child.stdout.pipeThrough(new TextDecoderStream()).pipeTo(
    new WritableStream<string>({
      write(chunk) {
        output += chunk;
        const address = readyLine.exec(output)?.[1];
        if (address) ready.resolve(address);
      },
    }),
  );
  try {
    const address = await Promise.race([ready.promise, stdout.then(() => undefined)]);
    if (!address) {
      throw new Error(`${role} did not announce readiness\n${output}${await stderr}`);
    }

    await check?.(address, () => child.kill("SIGHUP"));
    child.kill(signal);
    const exitCode = await child.exited;
    expect(exitCode, `${role} exited on ${signal}: ${await stderr}`).toBe(0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await Promise.all([child.exited, stdout, stderr]);
  }
}

export async function writeConfig(dir: string, settings: Record<string, unknown>, port = 0) {
  return writeToml(dir, "vigilo.toml", { server: { listen: `127.0.0.1:${port}`, ...settings } });
}

export async function writeToml(dir: string, filename: string, config: Record<string, unknown>) {
  const path = join(dir, filename);
  await Bun.write(path, Bun.TOML.stringify(config));
  return path;
}

export async function request(address: string, path: string, options?: RequestInit) {
  const response = await fetch(new URL(path, address), {
    ...options,
    proxy: false,
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

export async function waitFor<T>(read: () => Promise<T | undefined>, label: string, timeout = 8_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error(`timed out waiting for ${label}`);
}

// submit ordered evidence without waiting for probe ticks
export async function reporter(dir: string) {
  const token = randomBytes(32).toString("hex");
  const token_file = join(dir, "runner-token");
  await Bun.write(token_file, token);
  const source = "runner";
  let at = Date.now() - 60_000;
  return {
    sources: { runner: { token_file } },
    check: { kind: "reported", source, interval: "1h", report_within: "2h" },
    async report(address: string, check: string, ...outcomes: ("failure" | "success")[]) {
      const results = outcomes.map(outcome => ({
        source, check, outcome, observed_at_ms: ++at, run_id: String(at),
      }));
      const res = await request(address, "/api/v1/report/results", {
        method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(results),
      });
      expect(res.status, res.body).toBe(204);
    },
  };
}

// keep the client port bound without listening so parallel workers cannot reuse it
export function tcpClient(port: number) {
  return Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
}

let cachedCertificate: Promise<{ cert: string; key: string }> | undefined;

async function generateCertificate() {
  await using dir = await mkdtempDisposable(fixturePrefix);
  const certPath = join(dir.path, "cert.pem");
  const keyPath = join(dir.path, "key.pem");
  await $`openssl req -x509 -newkey ed25519 -nodes -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 -keyout ${keyPath} -out ${certPath}`.quiet();
  return { cert: await Bun.file(certPath).text(), key: await Bun.file(keyPath).text() };
}

export async function certificate(dir: string) {
  cachedCertificate ??= generateCertificate().catch((err) => {
    cachedCertificate = undefined;
    throw err;
  });
  const { cert, key } = await cachedCertificate;
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  await Promise.all([Bun.write(certPath, cert), Bun.write(keyPath, key)]);
  return { certPath, keyPath };
}
