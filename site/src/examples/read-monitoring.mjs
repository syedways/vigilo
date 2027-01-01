// Run with Bun. Supply the server origin and a reader token file.
const [address, file] = Bun.argv.slice(2);
if (!address || !file) throw new Error("Usage: bun read-monitoring.mjs ORIGIN TOKEN_FILE");
const origin = new URL(address);
if (origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
  throw new Error("Supply a server origin without credentials, path, query or fragment");
}
const local = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
if (origin.protocol !== "https:" && !(local && origin.protocol === "http:")) {
  throw new Error("Use HTTPS outside loopback");
}
// Read one byte past a 64-byte token and optional CRLF to detect extra data.
const bytes = await Bun.file(file).slice(0, 67).bytes();
const token = String.fromCharCode(...bytes).replace(/\r?\n$/, "");
if (!/^[0-9a-f]{64}$/i.test(token)) throw new Error("Invalid reader token");

async function read(path) {
  const response = await fetch(new URL("/api/v1/" + path, origin), {
    headers: { Authorization: "Bearer " + token },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const code = body?.error?.code;
    const reason = typeof code === "string" && /^[a-z_]+$/.test(code) ? " (" + code + ")" : "";
    throw new Error("GET /api/v1/" + path.split("?")[0] + " returned HTTP " + response.status + reason);
  }
  return response.json();
}

console.log(JSON.stringify(await read("server")));
for (const { id } of (await read("checks")).checks) {
  const path = "checks/" + encodeURIComponent(id);
  console.log(JSON.stringify(await read(path)));
  let cursor = null;
  do {
    const query = new URLSearchParams({ limit: "50" });
    if (cursor !== null) query.set("cursor", cursor);
    const page = await read(path + "/history?" + query);
    console.log(JSON.stringify({ id, samples: page.samples, retained_since_ms: page.retained_since_ms }));
    cursor = page.next_cursor;
  } while (cursor !== null);
}
for (const { name } of (await read("agents")).agents) {
  console.log(JSON.stringify(await read("agents/" + encodeURIComponent(name))));
}
