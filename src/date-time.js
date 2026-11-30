import dayjs from "dayjs";

export function formatUrlDateTime(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}_\d{2}\.\d{2}\.\d{2}\.\d{3}[+-]\d{4}$/.test(value)) return value;
  const date = dayjs(value);
  return date.isValid() ? date.format("YYYY-MM-DD_HH.mm.ss.SSSZZ") : value;
}

export function parseUrlDateTime(value) {
  return typeof value === "string" ? value.replace(/^(\d{4}-\d{2}-\d{2})_(\d{2})\.(\d{2})\.(\d{2})\.(\d{3})([+-]\d{2})(\d{2})$/, "$1T$2:$3:$4.$5$6:$7") : value;
}
