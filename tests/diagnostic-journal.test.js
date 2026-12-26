import assert from "node:assert/strict";
import { appendFile, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { createDiagnosticJournal } from "../src/server/diagnostics/storage.js";

it("rotates diagnostic files, preserves write order, and skips incomplete lines after reopening", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "api-journal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { directory, maxBytes: 100, maxFiles: 2, maxPending: 10 };
  const record = txId => ({ userId: "user", data: { txId }, detail: "text" });
  const journal = createDiagnosticJournal(options);
  await Promise.all(["one", "two", "three"].map(id => journal.append(record(id))));
  const files = (await readdir(directory)).sort();
  assert.equal(files.length, 2);
  for (const name of files) assert.ok((await stat(path.join(directory, name))).size <= options.maxBytes);
  await appendFile(path.join(directory, files.at(-1)), '{"incomplete"');
  const reopened = createDiagnosticJournal(options);
  const read = async () => {
    const ids = [];
    for await (const item of reopened.records()) ids.push(item.data.txId);
    return ids;
  };
  assert.deepEqual(await read(), ["three", "two"]);
  await reopened.append(record("four"));
  assert.deepEqual(await read(), ["four", "three"]);
});
