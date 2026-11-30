/**
 * ICAO 9303 machine-readable zone helpers for the synthetic document-reader golden set (RT-1684). Only TD3 (passport,
 * two lines of 44 characters) is built here: the check digits must be valid so a reader that checks them is tested fairly.
 */
const WEIGHTS = [7, 3, 1] as const;

const charValue = (ch: string): number => {
  if (ch === '<') return 0;
  if (ch >= '0' && ch <= '9') return Number(ch);
  if (ch >= 'A' && ch <= 'Z') return ch.charCodeAt(0) - 55;
  throw new Error(`not an MRZ character: ${ch}`);
};

/** The ICAO 9303 check digit (weights 7-3-1, modulo 10) of an MRZ field. */
export function checkDigit(text: string): string {
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum += charValue(text[i]!) * WEIGHTS[i % 3]!;
  return String(sum % 10);
}

/** Text as the MRZ writes it: no diacritics, upper case, every other character a filler. */
const mrzText = (value: string): string =>
  value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/Đ/g, 'D').replace(/đ/g, 'd').toUpperCase().replace(/[^A-Z0-9]+/g, '<');
const pad = (value: string, length: number): string => value.padEnd(length, '<').slice(0, length);
const yymmdd = (iso: string): string => `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;

interface Td3Input {
  issuer: string; surname: string; given_names: string; document_number: string; nationality: string;
  date_of_birth: string; sex: string; date_of_expiry: string; personal_number?: string;
}

/** The two TD3 lines for a passport data page (dates as YYYY-MM-DD). */
export function td3(p: Td3Input): [string, string] {
  const line1 = pad(`P<${pad(p.issuer, 3)}${mrzText(p.surname)}<<${mrzText(p.given_names)}`, 44);
  const doc = pad(mrzText(p.document_number), 9);
  const dob = yymmdd(p.date_of_birth);
  const exp = yymmdd(p.date_of_expiry);
  const personal = pad(mrzText(p.personal_number ?? ''), 14);
  const personalCd = /^<+$/.test(personal) ? '<' : checkDigit(personal);
  const composite = checkDigit(`${doc}${checkDigit(doc)}${dob}${checkDigit(dob)}${exp}${checkDigit(exp)}${personal}${personalCd}`);
  const line2 = `${doc}${checkDigit(doc)}${pad(p.nationality, 3)}${dob}${checkDigit(dob)}${pad(p.sex, 1)}${exp}${checkDigit(exp)}${personal}${personalCd}${composite}`;
  return [line1, line2];
}

/** Whether a TD3 second line carries valid check digits (document number, birth, expiry, personal number, composite). */
export function validTd3(lines: readonly string[]): boolean {
  const [line1, line2] = lines;
  if (lines.length !== 2 || line1?.length !== 44 || line2?.length !== 44 || !/^[A-Z0-9<]+$/.test(line1 + line2)) return false;
  const at = (from: number, to: number): string => line2.slice(from, to);
  const personalOk = /^<+$/.test(at(28, 42)) ? ['<', '0'].includes(at(42, 43)) : checkDigit(at(28, 42)) === at(42, 43);
  return checkDigit(at(0, 9)) === at(9, 10) && checkDigit(at(13, 19)) === at(19, 20) && checkDigit(at(21, 27)) === at(27, 28)
    && personalOk && checkDigit(at(0, 10) + at(13, 20) + at(21, 43)) === at(43, 44);
}
