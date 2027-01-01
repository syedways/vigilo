import { $ } from "bun";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { expect } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Guard } from "../web/guards";

export const binary = process.env.VIGILO_TEST_BINARY ?? join(import.meta.dir, "../target/.lisette/bin/vigilo");
export const temporaryDirectory = () => mkdtempDisposable(join(tmpdir(), "vigilo-integration-"));
const processTimeoutMs = 8_000;
export const testTimeoutMs = processTimeoutMs + 4_000;
const requestTimeoutMs = 2_000;
export const readinessLine = /^server: listening on (https?:\/\/127\.0\.0\.1:\d+)\r?\n/m;
const processOptions = { env: {}, stderr: "pipe", timeout: processTimeoutMs, killSignal: "SIGKILL" } as const;

// share one deadline across sequential processes without extending any individual timeout
export function timeBudget(ms = processTimeoutMs) {
  const deadline = performance.now() + ms;
  return (limit = processTimeoutMs) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error("process budget exhausted");
    return Math.min(limit, remaining);
  };
}

// The live server may still hold the write lock after it starts accepting requests.
export function openServerDatabase(path: string) {
  const db = new Database(path, { create: false });
  db.run("PRAGMA busy_timeout=2000");
  return db;
}

function cliOptions(input?: string) {
  return { ...processOptions, stdin: input === undefined ? "ignore" : Buffer.from(input) } as const;
}

function checkExit(child: Bun.SyncSubprocess | Bun.Subprocess, expectedCode: number, stderr: string) {
  const { exitCode, signalCode } = child;
  expect(exitCode, signalCode ? `vigilo received ${signalCode}: ${stderr}` : stderr).toBe(expectedCode);
}

export function runVigilo(args: string[], expectedCode = 0, input?: string) {
  const child = Bun.spawnSync([binary, ...args], cliOptions(input));
  const stderr = child.stderr.toString();
  checkExit(child, expectedCode, stderr);
  return { stdout: child.stdout.toString(), stderr };
}

// let the in-process HTTP receiver run while the command awaits its response
export async function runVigiloAsync(
  args: string[],
  expectedCode: number,
  { input, timeout = processOptions.timeout }: { input?: string; timeout?: number } = {},
) {
  const child = Bun.spawn([binary, ...args], { ...cliOptions(input), timeout });
  const { stdout, stderr } = await readProcess(child);
  checkExit(child, expectedCode, stderr);
  return { stdout, stderr };
}

// drain both pipes while the child can still be writing
export async function readProcess(child: Bun.ReadableSubprocess) {
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

interface ProcessControls {
  reload: () => void;
  stderr: () => string;
  runClient: (
    command: string[],
    deadline: AbortSignal,
    options?: { cwd?: string; env?: NodeJS.ProcessEnv },
  ) => ReturnType<typeof readProcess>;
}

type Check = (match: string, controls: ProcessControls) => Promise<void>;

function capture(stream: ReadableStream<Uint8Array<ArrayBuffer>>, onText?: (text: string) => void) {
  let text = "";
  const done = stream.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream<string>({
    write(chunk) {
      text += chunk;
      onText?.(text);
    },
  }));
  return { done, text: () => text };
}

interface ProcessOptions {
  signal?: "SIGTERM" | "SIGINT";
  shutdownError?: RegExp;
  timeout?: number;
  env?: Record<string, string>;
}

export function checkServer(configPath: string, check: Check, options?: ProcessOptions) {
  return checkProcess("server", configPath, readinessLine, check, options);
}

export async function checkProcess(
  role: "server" | "agent" | "demo",
  configPath: string,
  readyLine: RegExp,
  check: Check,
  { signal = "SIGTERM", shutdownError, ...options }: ProcessOptions = {},
) {
  const stopped = new AbortController();
  const child = Bun.spawn([binary, role, configPath], {
    ...processOptions, ...options, onExit: () => stopped.abort(),
  });
  const stderr = capture(child.stderr);
  const ready = Promise.withResolvers<string>();
  const stdout = capture(child.stdout, (output) => {
    const match = readyLine.exec(output)?.[1];
    if (match) ready.resolve(match);
  });
  try {
    const address = await Promise.race([ready.promise, stdout.done]);
    if (!address) {
      await stderr.done;
      throw new Error(`${role} did not announce readiness\n${stdout.text()}${stderr.text()}`);
    }

    await check(address, {
      reload: () => child.kill("SIGHUP"),
      stderr: stderr.text,
      runClient(command, deadline, options) {
        const signal = AbortSignal.any([deadline, stopped.signal]);
        signal.throwIfAborted();
        return readProcess(Bun.spawn(command, { env: {}, ...options, stderr: "pipe", signal, killSignal: "SIGKILL" }));
      },
    });
    child.kill(signal);
    const [exitCode] = await Promise.all([child.exited, stderr.done]);
    expect(exitCode, `${role} exited on ${signal}: ${stderr.text()}`).toBe(shutdownError ? 1 : 0);
    if (shutdownError) expect(stderr.text()).toMatch(shutdownError);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await Promise.all([child.exited, stdout.done, stderr.done]);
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

export async function request(address: string, path: string, options?: BunFetchRequestInit) {
  const timeout = AbortSignal.timeout(requestTimeoutMs);
  const response = await fetch(new URL(path, address), {
    ...options,
    proxy: false,
    signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

export async function getJson<T>(address: string, path: string, valid: Guard<T>, options?: BunFetchRequestInit) {
  const { status, body } = await request(address, path, options);
  expect(status, path + "\n" + body).toBe(200);
  const value: unknown = JSON.parse(body);
  if (!valid(value)) throw new Error("unexpected response from " + path);
  return value;
}

export async function tokenFile(dir: string, name: string, token: string) {
  const token_file = join(dir, name);
  await Bun.write(token_file, token);
  return { token_file };
}

export function postResults(address: string, token: string, payload: unknown) {
  return request(address, "/api/v1/report/results", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
}

type Read<T> = () => T | Promise<T>;

export async function waitFor<T>(read: Read<T | undefined>, label: string, timeout = 8_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error(`timed out waiting for ${label}`);
}

export async function waitUntil(test: Read<boolean>, label: string, timeout?: number) {
  await waitFor(async () => (await test()) || undefined, label, timeout);
}

// submit ordered evidence without waiting for probe ticks
export async function reporter(dir: string) {
  const token = randomBytes(32).toString("hex");
  const source = "runner";
  let at = Date.now() - 60_000;
  return {
    sources: { runner: await tokenFile(dir, "runner-token", token) },
    check: { kind: "reported", source, interval: "1h", report_within: "2h" },
    report: async (address: string, check: string, ...outcomes: ("failure" | "success")[]) => {
      const results = outcomes.map(outcome => ({
        source, check, outcome, observed_at_ms: ++at, run_id: String(at),
      }));
      const res = await postResults(address, token, results);
      expect(res.status, res.body).toBe(204);
    },
  };
}

export function localReceiver(fetch: (req: Request) => Response | Promise<Response>) {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
}

// respond if the client misses its deadline, finish early when it cancels
export async function delayResponse(request: Request, ms: number) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(ms)]);
  if (signal.aborted) return;
  await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}

export function tcpListener(hostname = "127.0.0.1") {
  return Bun.listen({ hostname, port: 0, socket: { data() {} } });
}

// keep the client port bound without listening so parallel workers cannot reuse it
export function tcpClient(port: number) {
  return Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
}

let cachedCertificate: Promise<{ cert: string; key: string }> | undefined;

async function generateCertificate() {
  await using dir = await temporaryDirectory();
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
