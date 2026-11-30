// Public export (RT-1541): the pure part. A clean, history-free copy of the tracked files with every private name
// rewritten by a private map, and a scan that refuses the copy while any forbidden name is left.
import { parseJsonc } from './wranglerConfigCore.mjs';

/** "docs/**" / "*.png" style globs: ** crosses directories, * stays inside one path segment. */
export function globToRegex(glob) {
  const source = glob.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
  return new RegExp('^' + source + '$');
}

export const excluder = (globs) => {
  const tests = globs.map(globToRegex);
  return (path) => tests.some((re) => re.test(path));
};

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Rules of the private map, applied in order:
 *   { "stem": "acme", "to": "sample" }   lower, Capitalised and UPPER forms of the word, wherever it appears
 *   ["regex", "flags", "replacement"]     anything else (mixed case names, e-mail addresses, paths)
 */
export function compileRules(replace = []) {
  const rules = [];
  for (const entry of replace) {
    if (Array.isArray(entry)) {
      const [pattern, flags, to] = entry;
      rules.push([new RegExp(pattern, flags.includes('g') ? flags : flags + 'g'), to]);
    } else if (entry && typeof entry.stem === 'string' && typeof entry.to === 'string') {
      const stem = entry.stem.toLowerCase();
      const to = entry.to.toLowerCase();
      rules.push([new RegExp(literal(stem), 'g'), to]);
      rules.push([new RegExp(literal(capital(stem)), 'g'), capital(to)]);
      rules.push([new RegExp(literal(stem.toUpperCase()), 'g'), to.toUpperCase()]);
    } else {
      throw new Error('A replace rule must be {stem, to} or [regex, flags, replacement]: ' + JSON.stringify(entry));
    }
  }
  return rules;
}

export const rewrite = (text, rules) => rules.reduce((out, [re, to]) => out.replace(re, to), text);

/** Forbidden names still present in text: [{ pattern, count, sample }]. */
export function scan(text, forbidden) {
  const hits = [];
  for (const re of forbidden) {
    const found = text.match(re);
    if (found) hits.push({ pattern: re.source, count: found.length, sample: found[0].slice(0, 60) });
  }
  return hits;
}

export const compileForbidden = (patterns = []) => patterns.map((p) => new RegExp(p, 'gi'));

export function readMap(text) {
  const map = parseJsonc(text);
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('The export map must be a JSON object.');
  return {
    licenseHolder: typeof map.license_holder === 'string' ? map.license_holder : '',
    rules: compileRules(map.replace ?? []),
    forbidden: compileForbidden(map.forbidden ?? []),
    exclude: Array.isArray(map.exclude) ? map.exclude : [],
  };
}

export const isBinary = (buffer) => buffer.subarray(0, 8000).includes(0);

/**
 * One tracked file -> what the export holds for it: null when excluded, else the rewritten path and bytes and the
 * forbidden names left in either. Binary files are copied as they are; only their path is rewritten and scanned.
 */
export function exportFile(path, buffer, { rules, forbidden, excluded }) {
  if (excluded(path)) return null;
  const outPath = rewrite(path, rules);
  if (excluded(outPath)) return null;
  const pathHits = scan(outPath, forbidden);
  if (isBinary(buffer)) return { path: outPath, data: buffer, binary: true, hits: pathHits };
  const text = rewrite(buffer.toString('utf8'), rules);
  return { path: outPath, data: Buffer.from(text, 'utf8'), binary: false, hits: [...pathHits, ...scan(text, forbidden)] };
}

export const mitLicense = (holder, year) => [
  'MIT License', '', 'Copyright (c) ' + year + ' ' + holder, '',
  'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:', '',
  'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.', '',
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.', '',
].join('\n');
