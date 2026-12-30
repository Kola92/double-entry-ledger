// Checks the whole history and every tracked file before anything is merged.
//
// Why the whole history and not just the newest push: a clean commit pushed on top of a bad one
// would turn the check green while the bad commit is still in the branch, ready to merge.
//
// The blocked patterns are not in this file. They come from COMMIT_BLOCKLIST (a CI secret) or, on
// a developer's machine, from .git/commit-blocklist, which git never commits. Output names the
// commit or file and the pattern's number, never the matched text, so the log can't leak it either.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const AUTHOR_EMAIL = '28545284+Kola92@users.noreply.github.com';
const TRAILER = /^\s*co-authored-by\s*:/im;
// The lock file holds random integrity hashes that could match a short pattern by chance.
const SKIP_FILES = new Set(['package-lock.json']);

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function loadPatterns() {
  let source = process.env.COMMIT_BLOCKLIST ?? '';
  if (!source.trim()) {
    const local = join(git(['rev-parse', '--git-dir']).trim(), 'commit-blocklist');
    if (existsSync(local)) source = readFileSync(local, 'utf8');
  }
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  // An empty list would pass everything, so a deleted or misnamed secret must fail loudly.
  if (lines.length === 0) {
    console.error('FAIL: the blocklist is empty. Set COMMIT_BLOCKLIST or .git/commit-blocklist.');
    process.exit(1);
  }
  return lines.map((line, index) => {
    try {
      return new RegExp(line, 'i');
    } catch {
      console.error(`FAIL: blocked pattern number ${index + 1} is not a valid regular expression.`);
      process.exit(1);
    }
  });
}

function firstMatch(patterns, text) {
  const index = patterns.findIndex((pattern) => pattern.test(text));
  return index === -1 ? null : index + 1;
}

const patterns = loadPatterns();
const problems = [];

// No exclamation marks in commit messages from here on. History that's already pushed isn't rewritten,
// so the one older commit with an exclamation mark, inside a line of code, stays as it is.
const NO_EXCLAMATION_AFTER = 'd93027fccddad74db725ea1e055f674d37e312a4';
const checkedForExclamation = new Set(
  git(['rev-list', `${NO_EXCLAMATION_AFTER}..HEAD`])
    .split('\n')
    .filter(Boolean),
);

// Every commit reachable from HEAD. Fields are split by a unit separator, commits by a record separator.
const log = git(['log', '--format=%H%x1f%ae%x1f%B%x1e', 'HEAD']);
const commits = log
  .split('\x1e')
  .map((record) => record.replace(/^\n/, ''))
  .filter((record) => record.includes('\x1f'));

for (const record of commits) {
  const [hash = '', email = '', message = ''] = record.split('\x1f');
  const short = hash.slice(0, 7);
  if (email !== AUTHOR_EMAIL)
    problems.push(`commit ${short}: author email is not the project's noreply address`);
  if (TRAILER.test(message)) problems.push(`commit ${short}: has a Co-Authored-By line`);
  if (checkedForExclamation.has(hash) && message.includes('!'))
    problems.push(`commit ${short}: has an exclamation mark in its message`);
  const blocked = firstMatch(patterns, message);
  if (blocked) problems.push(`commit ${short}: blocked pattern number ${blocked}`);
}

const files = git(['ls-files', '-z']).split('\0').filter(Boolean);
for (const file of files) {
  const pathHit = firstMatch(patterns, file);
  if (pathHit) problems.push(`file ${file}: path matches blocked pattern number ${pathHit}`);
  if (SKIP_FILES.has(file)) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    const blocked = firstMatch(patterns, line);
    if (blocked) problems.push(`file ${file} line ${index + 1}: blocked pattern number ${blocked}`);
  });
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`FAIL: ${problem}`);
  console.error(`${problems.length} problem(s) in ${commits.length} commit(s) and ${files.length} file(s).`);
  process.exit(1);
}
console.log(
  `OK: ${commits.length} commit(s) and ${files.length} file(s) checked, ${patterns.length} pattern(s).`,
);
