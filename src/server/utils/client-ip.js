import { isIP } from "node:net";

export function normalizeIp(ip = "") {
  const mapped = /^::ffff:(.+)$/i.exec(ip);
  return mapped && isIP(mapped[1]) === 4 ? mapped[1] : ip;
}

export function clientIp(req) {
  return normalizeIp(req.ip || req.socket?.remoteAddress || "");
}
