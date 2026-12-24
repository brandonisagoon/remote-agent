/** Strip credentials from command or adapter output before it is stored or posted. */
export function redactCredentials(value: string): string {
  return value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "[redacted authorization]")
    .replace(/\b([\w-]{0,64}(?:token|password|secret|authorization|(?:api|access|private|secret)[_-]?key))["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=[redacted]");
}
