export function nextLexicographicString(value: string): string {
  if (!value) return "\u0000";
  if (/^\d+$/.test(value)) {
    const chars = value.split("");
    let i = chars.length - 1;
    while (i >= 0 && chars[i] === "9") {
      chars[i] = "0";
      i -= 1;
    }
    if (i < 0) return `1${chars.join("")}`;
    chars[i] = String.fromCharCode(chars[i].codePointAt(0)! + 1);
    return chars.join("");
  }
  const chars = Array.from(value);
  const last = chars[chars.length - 1];
  const code = last.codePointAt(0);
  const canIncrementWithinClass =
    code !== undefined &&
    ((code >= 0x30 && code <= 0x38) ||
      (code >= 0x41 && code <= 0x59) ||
      (code >= 0x61 && code <= 0x79));
  if (canIncrementWithinClass) {
    chars[chars.length - 1] = String.fromCodePoint(code + 1);
    return chars.join("");
  }
  return `${value}\uffff`;
}

export function prefixRange(prefix: string) {
  return {
    start: prefix,
    end: nextLexicographicString(prefix),
  };
}
