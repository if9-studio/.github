#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

const repoRoot = path.resolve(import.meta.dirname, '..')
const wfPath = path.join(repoRoot, '.github', 'workflows', 'web-deploy.yml')
const rawYml = fs.readFileSync(wfPath, 'utf8')

// Parse YAML into JSON (works on macOS/Ubuntu runners via ruby/python3)
function parseYaml(filePath) {
  try {
    const out = execFileSync(
      'ruby',
      ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0]), permitted_classes: [Date, Time]))', filePath],
      { encoding: 'utf8' },
    )
    return JSON.parse(out)
  } catch {
    const out = execFileSync(
      'python3',
      ['-c', 'import sys, yaml, json; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))', filePath],
      { encoding: 'utf8' },
    )
    return JSON.parse(out)
  }
}

const doc = parseYaml(wfPath)
assert.ok(doc && typeof doc === 'object' && doc.jobs, 'web-deploy.yml must define jobs')

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'if9-wf-verify-'))
try {
  let runStepCount = 0
  let inlineJsCount = 0
  let d1MigScript = ''

  for (const [jobId, job] of Object.entries(doc.jobs)) {
    for (const [idx, step] of (job.steps || []).entries()) {
      if (typeof step.run !== 'string') continue
      runStepCount++
      // Replace GitHub expression placeholders ${{ ... }} with safe literal tokens before bash -n
      const sanitizedShell = step.run.replace(/\$\{\{[^}]+\}\}/g, 'gh_expr_placeholder')
      const shFile = path.join(tmpDir, `${jobId}_${idx + 1}.sh`)
      fs.writeFileSync(shFile, sanitizedShell, 'utf8')
      execFileSync('bash', ['-n', shFile], { stdio: 'pipe' })

      if (step.id === 'd1_mig') {
        d1MigScript = sanitizedShell
      }

      // Syntax-check every inline Node heredoc and node -e snippet inside the parsed YAML step.run
      for (const m of sanitizedShell.matchAll(/node\s+-[^\n]*<<'([A-Z0-9_]+)'\n([\s\S]*?)\n\1(?:\n|$)/g)) {
        inlineJsCount++
        new vm.Script(m[2], { filename: `${jobId}_${step.id || idx}_heredoc.js` })
      }
      for (const m of sanitizedShell.matchAll(/node\s+-e\s+'([\s\S]*?)'/g)) {
        inlineJsCount++
        new vm.Script(m[1], { filename: `${jobId}_${step.id || idx}_eval.js` })
      }
    }
  }

  assert.ok(runStepCount >= 16, `expected >= 16 run steps, checked ${runStepCount}`)
  assert.ok(inlineJsCount >= 15, `expected >= 15 inline JS blocks, checked ${inlineJsCount}`)
  assert.ok(d1MigScript.length > 100, 'must locate d1_mig step script')
  console.log(`✓ Passed bash -n across all ${runStepCount} workflow run steps and ${inlineJsCount} inline Node scripts`)

  // Simulated execution harness for d1_mig across:
  // 1) No-D1 path
  // 2) Normal non-breaking D1 path
  // 3) Destructive D1 path (verifying prepare -> wrangler d1 migrations apply -> commit ordering & strict field binding)
  // 4) Retry recovery across active (empty [] ledger), registered_unreleased, and unregistered when D1 reports 0 pending
  const binDir = path.join(tmpDir, 'mock-bin')
  fs.mkdirSync(binDir)
  fs.writeFileSync(
    path.join(binDir, 'wrangler'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.MOCK_EVENTS_FILE, 'wrangler:' + args.slice(0, 3).join('_') + '\\n');
if (args[0] === 'd1' && args[1] === 'migrations' && args[2] === 'list') {
  if (process.env.MOCK_LIST_FAIL === '1') {
    console.error('D1 API error');
    process.exit(1);
  }
  console.log(process.env.MOCK_PENDING_OUTPUT || 'No migrations to apply!');
  process.exit(0);
}
if (args[0] === 'd1' && args[1] === 'time-travel') {
  console.log('Bookmark: mock-bookmark');
  process.exit(0);
}
if (args[0] === 'd1' && args[1] === 'migrations' && args[2] === 'apply') {
  if (process.env.MOCK_APPLY_FAIL === '1') {
    console.error('Migration failed mid-flight');
    process.exit(1);
  }
  console.log('Migrations applied');
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 },
  )

  fs.writeFileSync(
    path.join(binDir, 'curl'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const url = args.find(a => /^https?:\\/\\//.test(a)) || '';
if (url.includes('oidc')) {
  process.stdout.write(JSON.stringify({ value: 'mock.oidc.jwt' }));
  process.exit(0);
}
const dataIdx = args.indexOf('--data');
const payload = dataIdx >= 0 ? JSON.parse(args[dataIdx + 1]) : {};
fs.appendFileSync(process.env.MOCK_EVENTS_FILE, 'floor:' + payload.phase + ':' + (payload.migration_id || 'new') + ':' + (payload.version || 'auto') + '\\n');
const migId = '11111111-2222-4333-8444-555555555555';
const targetVer = payload.version || '1.0.4';
if (process.env.MOCK_LEGACY_RESPONSE === '1') {
  process.stdout.write(JSON.stringify({ ok: true, site: 'demo', breaking_floor: targetVer }) + '\\n200');
  process.exit(0);
}
if (payload.phase === 'prepare') {
  process.stdout.write(JSON.stringify({
    ok: true,
    site: 'demo',
    phase: 'prepare',
    migration_id: migId,
    target_version: targetVer,
    breaking_floor: null,
    confirmed_breaking_floor: null,
    pending_breaking_floor: targetVer,
    effective_breaking_floor: targetVer,
    applied_migrations_count: 0,
  }) + '\\n200');
} else {
  process.stdout.write(JSON.stringify({
    ok: true,
    site: 'demo',
    phase: 'commit',
    migration_id: payload.migration_id,
    target_version: targetVer,
    breaking_floor: targetVer,
    confirmed_breaking_floor: targetVer,
    pending_breaking_floor: null,
    effective_breaking_floor: targetVer,
    applied_migrations_count: (payload.migrations || []).length,
  }) + '\\n200');
}
`,
    { mode: 0o755 },
  )

  const d1ShFile = path.join(tmpDir, 'run_d1_mig.sh')
  fs.writeFileSync(d1ShFile, d1MigScript, 'utf8')

  function runD1Sim(extraEnv = {}, migFiles = {}) {
    const caseDir = fs.mkdtempSync(path.join(tmpDir, 'case-'))
    const migDir = path.join(caseDir, 'migrations')
    fs.mkdirSync(migDir)
    for (const [name, sql] of Object.entries(migFiles)) {
      fs.writeFileSync(path.join(migDir, name), sql, 'utf8')
    }
    const eventsFile = path.join(caseDir, 'events.txt')
    const outFile = path.join(caseDir, 'github_output.txt')
    const summaryFile = path.join(caseDir, 'summary.md')
    fs.writeFileSync(eventsFile, '')
    fs.writeFileSync(outFile, '')
    fs.writeFileSync(summaryFile, '')

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      MOCK_EVENTS_FILE: eventsFile,
      GITHUB_OUTPUT: outFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_SHA: 'a'.repeat(40),
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token',
      CLOUDFLARE_API_TOKEN: 'cf-token',
      CLOUDFLARE_ACCOUNT_ID: '845ae53fe0cbeb4120f8f4d7ce748e00',
      WRANGLER_CONFIG: 'wrangler.jsonc',
      D1_NAME: 'demo-db',
      MIGRATIONS_DIR: Object.keys(migFiles).length ? migDir : '',
      MIGRATIONS_JSON: JSON.stringify(Object.keys(migFiles).sort()),
      MIGRATIONS_SHA256: 'b'.repeat(64),
      INPUT_BREAKING_DB: 'false',
      PKG_BREAKING_DB: 'false',
      RECORD_RELEASE: 'true',
      GATEWAY_URL: 'https://dl.if9.cool',
      SITE_KEY: 'demo',
      EXPLICIT_VERSION: '',
      BASE_VERSION: '1.0.0',
      PRE_CUTOVER_STATE: 'active',
      PRE_CUTOVER_PENDING_FLOOR: '',
      PRE_CUTOVER_APPLIED_MIGRATIONS: '[]',
      PRE_CUTOVER_HAS_LEDGER: 'true',
      ...extraEnv,
    }
    execFileSync('bash', [d1ShFile], { env, stdio: 'pipe' })
    return {
      events: fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean),
      outputs: fs.readFileSync(outFile, 'utf8').trim(),
    }
  }

  // Case 1: No-D1 path
  const noD1 = runD1Sim({ D1_NAME: '' })
  assert.deepEqual(noD1.events, [])
  assert.match(noD1.outputs, /effective_breaking_db=false/)

  // Case 2: Normal non-breaking D1 path
  const normalD1 = runD1Sim(
    { MOCK_PENDING_OUTPUT: 'Migrations to be applied:\n0001_init.sql' },
    { '0001_init.sql': 'CREATE TABLE t (id TEXT PRIMARY KEY);' },
  )
  assert.deepEqual(normalD1.events, ['wrangler:d1_migrations_list', 'wrangler:d1_time-travel_info', 'wrangler:d1_migrations_apply'])
  assert.match(normalD1.outputs, /effective_breaking_db=false/)

  // Case 3: Destructive D1 path (auto-version mode binds prepare target_version -> commit -> locked_version output!)
  const breakingD1 = runD1Sim(
    { MOCK_PENDING_OUTPUT: 'Migrations to be applied:\n0002_drop.sql' },
    { '0002_drop.sql': '-- if9:breaking-db\nALTER TABLE t DROP COLUMN legacy;' },
  )
  assert.deepEqual(breakingD1.events, [
    'wrangler:d1_migrations_list',
    'floor:prepare:new:auto',
    'wrangler:d1_time-travel_info',
    'wrangler:d1_migrations_apply',
    'floor:commit:11111111-2222-4333-8444-555555555555:1.0.4',
  ])
  assert.match(breakingD1.outputs, /locked_version=1\.0\.4/)
  assert.match(breakingD1.outputs, /locked_migration_id=11111111-2222-4333-8444-555555555555/)
  assert.match(breakingD1.outputs, /effective_breaking_db=true/)

  // Case 4: Retry recovery across active (empty [] ledger), registered_unreleased, and unregistered when D1 says "No migrations to apply!"
  for (const preState of ['active', 'registered_unreleased', 'unregistered']) {
    const retryRes = runD1Sim(
      {
        PRE_CUTOVER_STATE: preState,
        PRE_CUTOVER_APPLIED_MIGRATIONS: '[]',
        PRE_CUTOVER_HAS_LEDGER: preState === 'unregistered' ? 'false' : 'true',
        MOCK_PENDING_OUTPUT: 'No migrations to apply!',
      },
      { '0002_drop.sql': '-- if9:breaking-db\nALTER TABLE t DROP COLUMN legacy;' },
    )
    assert.equal(retryRes.events[1], 'floor:prepare:new:auto', `retry must detect unrecorded breaking SQL in state=${preState}`)
    assert.equal(retryRes.events[4], 'floor:commit:11111111-2222-4333-8444-555555555555:1.0.4')
  }

  // Case 5: Legacy gateway response missing phase/migration_id MUST fail closed BEFORE applying destructive D1 migration
  const failEventsFile = path.join(tmpDir, 'legacy-fail-events.txt')
  fs.writeFileSync(failEventsFile, '')
  assert.throws(() => {
    runD1Sim(
      { MOCK_EVENTS_FILE: failEventsFile, MOCK_PENDING_OUTPUT: '0002_drop.sql', MOCK_LEGACY_RESPONSE: '1' },
      { '0002_drop.sql': '-- if9:breaking-db\nDROP TABLE old_t;' },
    )
  })
  const failEvents = fs.readFileSync(failEventsFile, 'utf8').trim().split('\n').filter(Boolean)
  assert.ok(!failEvents.includes('wrangler:d1_migrations_apply'), 'must abort before wrangler d1 migrations apply when prepare response is legacy/invalid')

  console.log('✓ Passed simulated execution across no-D1, normal-D1, destructive-D1, retry-recovery & fail-closed paths')
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
