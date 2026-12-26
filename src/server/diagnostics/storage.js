import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readdir, unlink } from "node:fs/promises";
import path from "node:path";

const segmentName = /^diagnostics-\d{16}-[\da-f-]{36}\.jsonl$/;
const prefix = "diagnostics-";

export function createDiagnosticJournal({ directory, maxBytes, maxFiles, maxPending }) {
  let tail = Promise.resolve();
  let queued = 0;
  let active;

  async function segments() {
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && segmentName.test(entry.name))
        .map(entry => entry.name).sort().reverse();
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  async function write(line) {
    try {
      if (active && active.size + line.length <= maxBytes) {
        await appendFile(path.join(directory, active.name), line, { flag: "a", mode: 0o600 });
        active.size += line.length;
        return;
      }
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const existing = await segments();
      const previous = Number(existing[0]?.slice(prefix.length, prefix.length + 16)) || 0;
      const sequence = String(Math.max(Date.now(), previous + 1)).padStart(16, "0");
      const name = `${prefix}${sequence}-${randomUUID()}.jsonl`;
      await appendFile(path.join(directory, name), line, { flag: "ax", mode: 0o600 });
      active = { name, size: line.length };
      for (const expired of existing.slice(maxFiles - 1)) {
        try { await unlink(path.join(directory, expired)); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    } catch (error) {
      // A failed append may have written part of a line. Start a new segment next time.
      active = undefined;
      throw error;
    }
  }

  async function append(record) {
    const line = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    if (line.length > maxBytes) throw Object.assign(new Error("El diagnóstico supera el tamaño del archivo"), { code: "DIAGNOSTIC_TOO_LARGE" });
    if (queued >= maxPending) throw Object.assign(new Error("La cola de diagnósticos está llena"), { code: "DIAGNOSTIC_QUEUE_FULL" });
    queued++;
    const job = tail.then(() => write(line)).finally(() => { queued--; });
    tail = job.catch(() => {});
    return job;
  }

  async function readLines(name) {
    let handle;
    try {
      handle = await open(path.join(directory, name), "r");
      const { size } = await handle.stat();
      const bytes = Math.min(size, maxBytes);
      const start = size - bytes;
      const buffer = Buffer.allocUnsafe(bytes);
      let read = 0;
      while (read < bytes) {
        const result = await handle.read(buffer, read, bytes - read, start + read);
        if (!result.bytesRead) break;
        read += result.bytesRead;
      }
      const lines = buffer.toString("utf8", 0, read).split("\n");
      lines.pop(); // Only newline-terminated records are complete.
      if (start) lines.shift();
      return lines;
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async function* records() {
    for (const name of (await segments()).slice(0, maxFiles)) {
      const lines = await readLines(name);
      for (let i = lines.length - 1; i >= 0; i--) {
        let record;
        try { record = JSON.parse(lines[i]); }
        catch { continue; }
        if (typeof record?.data?.txId === "string" && typeof record.userId === "string") yield record;
      }
    }
  }

  return { append, records, flush: () => tail };
}
