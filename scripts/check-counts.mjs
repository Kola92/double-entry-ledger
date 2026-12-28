// Fails unless the no-database suite passed the same number of tests on Linux and Windows, and no
// suite skipped anything. A test that runs only on one system, or a quiet skip, would otherwise make
// "all green" mean less on one machine than the other.
//
// Usage: node scripts/check-counts.mjs <unit-linux.json> <unit-windows.json> <db-linux.json>
import { readFileSync } from 'node:fs';

const [linuxFile, windowsFile, dbFile] = process.argv.slice(2);
if (!linuxFile || !windowsFile || !dbFile) {
  console.error('Usage: check-counts.mjs <unit-linux.json> <unit-windows.json> <db-linux.json>');
  process.exit(2);
}

const problems = [];

function summarise(label, file) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const statuses = report.testResults.flatMap((suite) => suite.assertionResults.map((test) => test.status));
  const passed = statuses.filter((status) => status === 'passed').length;
  const notPassed = statuses.filter((status) => status !== 'passed').length;
  // Check the summary fields and the per-test statuses, so a reporter change can't hide a skip.
  if (report.numPassedTests !== passed)
    problems.push(`${label}: summary says ${report.numPassedTests} passed, tests say ${passed}`);
  if (report.numFailedTests > 0) problems.push(`${label}: ${report.numFailedTests} failed`);
  if (report.numPendingTests > 0 || report.numTodoTests > 0) {
    problems.push(`${label}: ${report.numPendingTests} skipped, ${report.numTodoTests} todo`);
  }
  if (notPassed > 0) problems.push(`${label}: ${notPassed} test(s) not passed`);
  if (passed === 0) problems.push(`${label}: no tests ran`);
  console.log(`${label}: ${passed} passed, ${report.numPendingTests + report.numTodoTests} skipped`);
  return passed;
}

const linux = summarise('npm test, Linux', linuxFile);
const windows = summarise('npm test, Windows', windowsFile);
summarise('npm run test:db, Linux', dbFile);

if (linux !== windows) problems.push(`npm test passed ${linux} on Linux but ${windows} on Windows`);

if (problems.length > 0) {
  for (const problem of problems) console.error(`FAIL: ${problem}`);
  process.exit(1);
}
console.log('OK: counts match and nothing was skipped.');
