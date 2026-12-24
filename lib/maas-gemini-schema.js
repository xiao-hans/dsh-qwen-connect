/**
 * JSON Schema -> Gemini OpenAPI Schema 子集转换器。
 *
 * @module dsh-qwen-connect/maas-gemini-schema
 */

const TYPE_MAP = Object.freeze({
  string: 'STRING',
  number: 'NUMBER',
  integer: 'INTEGER',
  boolean: 'BOOLEAN',
  array: 'ARRAY',
  object: 'OBJECT',
  STRING: 'STRING',
  NUMBER: 'NUMBER',
  INTEGER: 'INTEGER',
  BOOLEAN: 'BOOLEAN',
  ARRAY: 'ARRAY',
  OBJECT: 'OBJECT',
});

function isNullSchemaBranch(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const rawType = typeof schema.type === 'string' ? schema.type.toLowerCase() : '';
  if (rawType === 'null') return true;
  if (schema.const === null && Object.keys(schema).length === 1) return true;
  if (schema.nullable === true && !schema.type && !schema.properties && !schema.items) return true;
  return false;
}

function convertBranchList(list) {
  let hasNull = false;
  const nonNull = [];
  for (const item of list) {
    if (isNullSchemaBranch(item)) {
      hasNull = true;
      continue;
    }
    const converted = convertJsonSchemaToGeminiOpenApiSchema(item, false);
    if (converted !== undefined) nonNull.push(converted);
  }
  return { hasNull, nonNull };
}

function copyScalarFields(schema, out) {
  if (typeof schema.description === 'string') out.description = schema.description;
  if (typeof schema.format === 'string') out.format = schema.format;
  if (schema.nullable === true) out.nullable = true;

  if (schema.const !== undefined) {
    if (schema.const === null) {
      out.nullable = true;
    } else {
      out.enum = [schema.const];
    }
  } else if (Array.isArray(schema.enum)) {
    out.enum = [...schema.enum];
  }

  for (const key of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) {
    if (typeof schema[key] === 'number' && Number.isFinite(schema[key])) {
      out[key] = schema[key];
    }
  }
}

export function convertJsonSchemaToGeminiOpenApiSchema(schema, isRoot = true) {
  if (schema === undefined || schema === null) return undefined;

  if (typeof schema === 'boolean') {
    if (!schema) return undefined;
    return isRoot ? undefined : {};
  }

  if (typeof schema !== 'object' || Array.isArray(schema)) return undefined;

  const keys = Object.keys(schema);
  if (keys.length === 0) return isRoot ? undefined : {};

  const out = {};
  copyScalarFields(schema, out);

  if (Array.isArray(schema.type)) {
    const rawTypes = schema.type.filter((t) => typeof t === 'string');
    const hasNull = rawTypes.some((t) => t.toLowerCase() === 'null');
    const mapped = [...new Set(rawTypes.filter((t) => t.toLowerCase() !== 'null').map((t) => TYPE_MAP[t]).filter(Boolean))];
    if (hasNull) out.nullable = true;
    if (mapped.length === 1) {
      out.type = mapped[0];
    } else if (mapped.length > 1) {
      out.anyOf = mapped.map((t) => ({ type: t }));
    }
  } else if (typeof schema.type === 'string') {
    if (schema.type.toLowerCase() === 'null') {
      out.nullable = true;
    } else if (TYPE_MAP[schema.type]) {
      out.type = TYPE_MAP[schema.type];
    }
  }

  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    const props = {};
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      const converted = convertJsonSchemaToGeminiOpenApiSchema(propSchema, false);
      if (converted !== undefined) props[propName] = converted;
    }
    if (Object.keys(props).length > 0) {
      out.properties = props;
      if (!out.type && !out.anyOf && !out.oneOf && !out.allOf) out.type = 'OBJECT';
    } else if (out.type === 'OBJECT' || Object.keys(schema.properties).length === 0) {
      out.properties = {};
    }
  }

  if (Array.isArray(schema.required)) {
    const req = schema.required.filter((item) => typeof item === 'string' && item !== '');
    const filtered = out.properties ? req.filter((item) => item in out.properties) : req;
    if (filtered.length > 0) out.required = filtered;
  }

  if (schema.items !== undefined) {
    const itemSchema = Array.isArray(schema.items) ? schema.items[0] : schema.items;
    const convertedItems = convertJsonSchemaToGeminiOpenApiSchema(itemSchema, false);
    if (convertedItems !== undefined) {
      out.items = convertedItems;
      if (!out.type && !out.anyOf && !out.oneOf && !out.allOf) out.type = 'ARRAY';
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const { hasNull, nonNull } = convertBranchList(schema.anyOf);
    if (hasNull && nonNull.length === 1) {
      const folded = { ...nonNull[0], nullable: true };
      if (out.description !== undefined && folded.description === undefined) {
        folded.description = out.description;
      }
      return folded;
    }
    if (hasNull) out.nullable = true;
    if (nonNull.length > 0) out.anyOf = nonNull;
  }

  if (Array.isArray(schema.oneOf)) {
    const { hasNull, nonNull } = convertBranchList(schema.oneOf);
    if (hasNull && nonNull.length === 1) {
      const folded = { ...nonNull[0], nullable: true };
      if (out.description !== undefined && folded.description === undefined) {
        folded.description = out.description;
      }
      return folded;
    }
    if (hasNull) out.nullable = true;
    if (nonNull.length > 0) out.oneOf = nonNull;
  }

  if (Array.isArray(schema.allOf)) {
    const converted = schema.allOf
      .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
      .filter((item) => item !== undefined);
    if (converted.length > 0) out.allOf = converted;
  }

  if (isRoot && Object.keys(out).length === 0) return undefined;
  return out;
}
