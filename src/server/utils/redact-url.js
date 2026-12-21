export function redactUrlTokens(value) {
  return value.replace(/([?&])([^=&#\s]+)=([^&#\s"']*)/g, (match, separator, key) => {
    try {
      return /^(?:token|access_token)(?:\[.*\])?$/i.test(decodeURIComponent(key.replace(/\+/g, " ")))
        ? `${separator}${key}=[REDACTED]` : match;
    } catch { return match; }
  });
}
