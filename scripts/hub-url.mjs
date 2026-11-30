#!/usr/bin/env node
// Prints the hub origin for shell scripts (RT-1541): node scripts/hub-url.mjs [VARIABLE]   (default RT_URL).
// See scripts/hubUrl.mjs for the order; exit 1 with one line on stderr when no origin is known.
import { hubUrl } from './hubUrl.mjs';

try {
  console.info(hubUrl(process.argv[2] || 'RT_URL'));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
