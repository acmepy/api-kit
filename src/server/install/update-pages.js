import { readFileSync } from "node:fs";

const assets = new URL("./assets/", import.meta.url);
const uploadPage = readFileSync(new URL("updates-upload.html", assets), "utf8");
export const uploadScript = readFileSync(new URL("updates-upload.js", assets), "utf8");
const indexPage = readFileSync(new URL("updates-index.html", assets), "utf8");

const escape = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

export function renderUpdateUpload(base) {
  return uploadPage.replaceAll("{{base}}", () => escape(base));
}

export function renderUpdateIndex(files, uploadLink, base) {
  return indexPage.replaceAll("{{base}}", () => escape(base)).replace("{{uploadLink}}", () => uploadLink).replace("{{files}}", () => files);
}
