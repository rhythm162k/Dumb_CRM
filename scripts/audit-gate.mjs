#!/usr/bin/env node
// Fail CI on high or critical production advisories.
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: audit-gate.mjs <npm-audit.json>');
  process.exit(2);
}
const report = JSON.parse(readFileSync(file, 'utf8'));
if (!report.vulnerabilities || report.error) {
  console.error(
    'npm audit did not produce a report:',
    JSON.stringify(report.error ?? report).slice(0, 500),
  );
  process.exit(2);
}

const blocking = new Map();
for (const [pkg, vulnerability] of Object.entries(report.vulnerabilities)) {
  for (const advisory of vulnerability.via) {
    if (typeof advisory === 'string' || !advisory.url) continue;
    if (!['high', 'critical'].includes(advisory.severity)) continue;
    const id = advisory.url.split('/').pop();
    blocking.set(id, `${pkg} [${advisory.severity}]: ${advisory.title} ${advisory.url}`);
  }
}

if (blocking.size > 0) {
  for (const [id, text] of blocking) console.error(`BLOCKED ${id}  ${text}`);
  console.error(`\n${blocking.size} high/critical advisory(ies) found.`);
  process.exit(1);
}
console.log('audit gate passed');
