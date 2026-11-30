import path from "node:path";
import { mkdir, mkdtemp, writeFile, rename, unlink, rmdir } from "node:fs/promises";

export async function uploadUpdate(req, res, mount) {
  const fail = (status, message) => res.status(status).json({ ok: false, message });
  if (!/^multipart\/form-data\s*;/i.test(req.headers["content-type"] || "")) return fail(415, "Se requiere multipart/form-data");
  const limit = 100 * 1024 * 1024;
  if (Number(req.headers["content-length"]) > limit) return fail(413, "La subida supera 100 MiB");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return fail(413, "La subida supera 100 MiB");
    chunks.push(chunk);
  }
  let form;
  try {
    form = await new Request("http://localhost/upload", { method: "POST", headers: { "Content-Type": req.headers["content-type"] }, body: Buffer.concat(chunks) }).formData();
  } catch { return fail(400, "Formulario multipart inválido"); }
  const apk = form.get("apk");
  const json = form.get("json");
  if ([...form.keys()].length !== 2 || !apk || !json || typeof apk === "string" || typeof json === "string") return fail(400, "Se requiere un APK y un JSON, en los campos apk y json");
  if (mount.android && (apk.name !== mount.android.apk || json.name !== mount.android.metadata)) return fail(400, `Se requieren los archivos ${mount.android.apk} y ${mount.android.metadata}`);
  for (const [file, extension] of [[apk, ".apk"], [json, ".json"]]) {
    if (!file.size || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(file.name) || path.extname(file.name).toLowerCase() !== extension) return fail(400, "Nombre o extensión de archivo inválido");
  }
  try {
    const metadata = JSON.parse(await json.text());
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return fail(400, "La metadata debe ser un objeto JSON");
  } catch { return fail(400, "Metadata JSON inválida"); }
  await mkdir(mount.root, { recursive: true });
  const staging = await mkdtemp(path.join(mount.root, ".upload-"));
  try {
    for (const file of [apk, json]) await writeFile(path.join(staging, file.name), Buffer.from(await file.arrayBuffer()));
    // Publicar la metadata al final, después de completar la escritura del APK.
    for (const file of [apk, json]) await rename(path.join(staging, file.name), path.join(mount.root, file.name));
  } finally {
    for (const file of [apk, json]) await unlink(path.join(staging, file.name)).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(staging);
  }
  return res.json({ ok: true, data: { apk: apk.name, json: json.name } });
}
