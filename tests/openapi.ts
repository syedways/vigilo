import Ajv from "ajv/dist/2020";
import { expect } from "bun:test";
import spec from "../site/public/openapi.json";

export { spec };
const ajv = new Ajv({ validateFormats: false }).addKeyword("components");
const validators = new Map<object, ReturnType<typeof ajv.compile>>();
export const operations = Object.entries(spec.paths).map(([path, { get }]) => ({
  path,
  pattern: new RegExp("^" + path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)") + "$"),
  get,
}));

export function validate(schema: object, value: unknown) {
  let check = validators.get(schema);
  if (!check) {
    check = ajv.compile({ ...schema, components: spec.components });
    validators.set(schema, check);
  }
  expect(check(value), JSON.stringify(check.errors)).toBe(true);
}
