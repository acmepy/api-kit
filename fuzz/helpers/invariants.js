import assert from "node:assert/strict";

export function assertEnvelope(response, { context = "" } = {}) {
  const label = context ? `${context} ` : "";
  assert.equal(typeof response.status, "number", `${label}status no numérico`);
  assert.notEqual(response.status, 500, `${label}respondió 500: ${response.raw}`);
  assert.ok(response.body && typeof response.body === "object", `${label}cuerpo no JSON: ${response.raw}`);
  assert.match(response.headers["content-type"] || "", /application\/json/, `${label}Content-Type no JSON`);

  if (response.body.ok === true) {
    assert.ok(Object.hasOwn(response.body, "data"), `${label}falta data`);
    assert.ok([200, 201].includes(response.status), `${label}ok=true con status ${response.status}`);
  } else {
    assert.equal(response.body.ok, false, `${label}ok no booleano`);
    assert.equal(typeof response.body.code, "string", `${label}falta code`);
    assert.equal(typeof response.body.message, "string", `${label}falta message`);
    assert.ok(response.body.errors && typeof response.body.errors === "object" && !Array.isArray(response.body.errors), `${label}errors no objeto`);
    assert.ok([400, 401, 403, 404, 409].includes(response.status), `${label}status de error inesperado ${response.status}: ${response.raw}`);
  }
  return response.body;
}

// IAM responses are owned by the `iam` dependency (AGENTS.md): its 401/403 bodies
// do not necessarily include `code`, `errors` or `txId`. Assert only its real contract.
export function assertAuthError(response, status, context = "") {
  assert.equal(typeof response.status, "number", `${context} status no numérico`);
  assert.notEqual(response.status, 500, `${context} respondió 500: ${response.raw}`);
  assert.match(response.headers["content-type"] || "", /application\/json/, `${context} Content-Type no JSON`);
  assert.ok(response.body && typeof response.body === "object", `${context} cuerpo no JSON: ${response.raw}`);
  assert.equal(response.body.ok, false, `${context} ok no false`);
  assert.equal(response.status, status, `${context}: ${response.raw}`);
}

export function assertListEnvelope(response, total, limit, { context = "" } = {}) {
  const body = assertEnvelope(response, { context });
  const pagination = body.pagination;
  assert.ok(pagination, `${context} falta pagination`);
  assert.ok(pagination.page >= 1, `${context} page < 1`);
  assert.ok(pagination.limit >= 1 && pagination.limit <= limit, `${context} limit fuera de rango`);
  assert.equal(pagination.offset, (pagination.page - 1) * pagination.limit, `${context} offset incorrecto`);
  assert.equal(pagination.total, total, `${context} total no coincide con la BD`);
  assert.equal(pagination.pages, Math.ceil(total / pagination.limit), `${context} pages incorrecto`);
  assert.ok(Array.isArray(body.data), `${context} data no array`);
  assert.ok(body.data.length <= pagination.limit, `${context} data excede limit`);
  return body;
}

export function assertNoUndeclaredFields(data, declared, context = "") {
  if (!data || typeof data !== "object") return;
  const fields = Array.isArray(data) ? data : [data];
  for (const row of fields) {
    for (const key of Object.keys(row)) {
      assert.ok(declared.includes(key), `${context} campo no declarado persistido: ${key}`);
    }
  }
}

export async function assertCount(model, expected, context = "") {
  assert.equal(await model.count(), expected, `${context} count inesperado`);
}
