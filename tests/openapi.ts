import Ajv from "ajv/dist/2020";
import { expect } from "bun:test";
import spec from "../site/public/openapi.json";
import { request } from "./fixtures";

export { spec };
// Reuse validators for nested reports common to several monitoring responses.
const ajv = new Ajv({ validateFormats: false, inlineRefs: false }).addKeyword("components");
const validators = new Map<object, ReturnType<typeof ajv.compile>>();
const responses = new Map(
  Object.entries(spec.components.responses).map(([name, response]) => [`#/components/responses/${name}`, response]),
);
export const operations = Object.entries(spec.paths).map(([path, { get }]) => ({
  path,
  pattern: new RegExp("^" + path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)") + "$"),
  get,
}));

export function validate(schema: object, value: unknown, accepted = true) {
  let check = validators.get(schema);
  if (!check) {
    check = ajv.compile({ ...schema, components: spec.components });
    validators.set(schema, check);
  }
  expect(check(value), JSON.stringify(check.errors)).toBe(accepted);
}

export function reader(authorization: string) {
  const covered = new Set<string>();
  async function responseFor(address: string, route: string, status = 200, headers = { authorization }, method = "GET") {
    const path = "/api/v1" + route;
    const url = new URL(path, address);
    const operation = operations.find(({ pattern }) => pattern.test(url.pathname));
    if (!operation) throw new Error(`undocumented route: ${path}`);
    if (status === 200) {
      const params = operation.pattern.exec(url.pathname)?.groups;
      for (const field of operation.get.parameters) {
        const value = field.in === "path" ? params?.[field.name] : url.searchParams.get(field.name);
        if (value !== null) validate(field.schema, field.schema.type === "integer" ? Number(value) : value);
      }
    }
    const res = await request(address, path, { headers, method });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.status, route).toBe(status);
    const response = Object.entries(operation.get.responses).find(([code]) => Number(code) === status)?.[1];
    const resolved = response && "$ref" in response ? responses.get(response.$ref) : response;
    if (!resolved) throw new Error(`undocumented response: ${status} for ${path}`);
    const body = JSON.parse(res.body);
    validate(resolved.content["application/json"].schema, body);
    if (status === 200 && method === "GET") covered.add(operation.path);
    return { body, raw: res.body };
  }
  async function read(...args: Parameters<typeof responseFor>) {
    return (await responseFor(...args)).body;
  }
  return { covered, read, responseFor };
}

export function readFrom(address: string, authorization = "") {
  const { read } = reader(authorization);
  return (route: string) => read(address, route);
}
