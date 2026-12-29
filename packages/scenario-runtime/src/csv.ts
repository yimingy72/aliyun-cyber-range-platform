export type CsvCellValue = string | number | { toFixed(): string } | null | undefined;

export type EscapeCsvCellOptions = {
  alwaysQuote?: boolean;
  prefixLeadingControl?: boolean;
};

export type ToCsvOptions = EscapeCsvCellOptions & {
  lineEnding?: '\n' | '\r\n';
  trailingNewline?: boolean;
};

const FORMULA_INJECTION_PATTERN = /^[\s\u0000-\u001f]*[=+\-@]/u;
const LEADING_CONTROL_PATTERN = /^[\t\r\n]/u;

export function escapeCsvCell(value: CsvCellValue, options: EscapeCsvCellOptions = {}): string {
  const text =
    value == null
      ? ''
      : typeof value === 'object' && typeof value.toFixed === 'function'
        ? value.toFixed()
        : String(value);
  const shouldPrefix =
    typeof value === 'string' &&
    (FORMULA_INJECTION_PATTERN.test(text) ||
      (Boolean(options.prefixLeadingControl) && LEADING_CONTROL_PATTERN.test(text)));
  const safeText = shouldPrefix ? `'${text}` : text;
  const escaped = safeText.replaceAll('"', '""');
  return options.alwaysQuote || /[",\r\n]/.test(escaped) ? `"${escaped}"` : escaped;
}

export function quoteCsvCell(value: string): string {
  return escapeCsvCell(value, { alwaysQuote: true, prefixLeadingControl: true });
}

export function toCsv(rows: ReadonlyArray<ReadonlyArray<CsvCellValue>>, options: ToCsvOptions = {}): string {
  const lineEnding = options.lineEnding ?? '\n';
  const body = rows.map((row) => row.map((cell) => escapeCsvCell(cell, options)).join(',')).join(lineEnding);
  return options.trailingNewline === false ? body : `${body}${lineEnding}`;
}
