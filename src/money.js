// USDG has 6 decimals; all money maths is integer micro-units (BigInt).
const DEC = 6;
export function toMicro(s) {
  const str = String(s).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error(`not an amount: ${s}`);
  const [i, f = ""] = str.split(".");
  if (f.length > DEC) throw new Error(`more than ${DEC} decimals: ${s}`);
  return BigInt(i) * 10n ** BigInt(DEC) + BigInt(f.padEnd(DEC, "0"));
}
export function fromMicro(m, places = 6) {
  m = BigInt(m); const neg = m < 0n; if (neg) m = -m;
  const s = (m / 10n ** BigInt(DEC)).toString() + "." + (m % 10n ** BigInt(DEC)).toString().padStart(DEC, "0");
  return (neg ? "-" : "") + s.slice(0, s.indexOf(".") + 1 + places);
}
