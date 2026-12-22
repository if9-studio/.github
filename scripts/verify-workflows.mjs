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

  // Case 6: Pre-build plan & pre-cutover reverify checks for unsealed committed_migration_floor (Scenarios A & B)
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)

  const planStep = doc.jobs.build.steps.find(s => s.id === 'plan')
  assert.ok(planStep && typeof planStep.run === 'string', 'must locate plan step')
  const planJsMatch = planStep.run.match(/node\s+-\s+<<'EOF'\n([\s\S]*?)\nEOF/)
  assert.ok(planJsMatch, 'must extract plan inline Node script')
  const planScriptFile = path.join(tmpDir, 'plan.cjs')
  fs.writeFileSync(planScriptFile, planJsMatch[1], 'utf8')

  const reverifyStep = doc.jobs.deploy.steps.find(s => s.id === 'reverify')
  assert.ok(reverifyStep && typeof reverifyStep.run === 'string', 'must locate reverify step')
  const reverifyJsMatch = reverifyStep.run.match(/node\s+-\s+<<'EOF'\n([\s\S]*?)\nEOF/)
  assert.ok(reverifyJsMatch, 'must extract reverify inline Node script')
  const reverifyScriptFile = path.join(tmpDir, 'reverify.cjs')
  fs.writeFileSync(reverifyScriptFile, reverifyJsMatch[1], 'utf8')

  fs.writeFileSync(
    path.join(binDir, 'gh'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const apiPath = args[1] || '';
if (apiPath.includes('...')) {
  if (process.env.MOCK_COMMITTED_SHA && apiPath.includes(process.env.MOCK_COMMITTED_SHA + '...')) {
    process.stdout.write((process.env.MOCK_GH_COMPARE_COMMITTED || process.env.MOCK_GH_COMPARE || 'ahead') + '\\n');
    process.exit(0);
  }
  process.stdout.write((process.env.MOCK_GH_COMPARE || 'ahead') + '\\n');
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 },
  )

  // Start a local ephemeral HTTP mock gateway (using async execFile so the event loop serves HTTP without blocking)
  const http = await import('node:http')
  let mockStatusBody = {}
  let mockVersionMap = {}
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/status.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(mockStatusBody))
      return
    }
    const verMatch = req.url?.match(/\/versions\/([^/?]+)/)
    if (verMatch) {
      const ver = decodeURIComponent(verMatch[1])
      const hit = mockVersionMap[ver] || {
        status: 404,
        body: { error: 'shipped release not found', site: 'demo', version: ver, occupied: false },
      }
      res.writeHead(hit.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(hit.body))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const gatewayUrl = `http://127.0.0.1:${port}`
  const sha1 = 'a1'.repeat(20)
  const sha2 = 'b2'.repeat(20)
  const liveSha = '10'.repeat(20)
  const liveCfId = '12121212-1212-4212-8212-121212121212'
  const migId = '22222222-3333-4444-8555-666666666666'
  const migSha = 'd'.repeat(64)

  const planMigDir = path.join(tmpDir, 'plan-migs')
  fs.mkdirSync(planMigDir, { recursive: true })
  fs.writeFileSync(path.join(planMigDir, '0001_rec_drop.sql'), '-- if9:breaking-db\nDROP TABLE legacy;\n')
  const emptyMigDir = path.join(tmpDir, 'empty-migs')
  fs.mkdirSync(emptyMigDir, { recursive: true })

  async function runPlan(overrides = {}) {
    const out = path.join(tmpDir, `plan_out_${Math.random().toString(36).slice(2)}.txt`)
    fs.writeFileSync(out, '')
    await execFileAsync(process.execPath, [planScriptFile], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_REPOSITORY: 'if9-studio/demo',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: sha2,
        GATEWAY_URL: gatewayUrl,
        SITE_KEY: 'demo',
        MIGRATIONS_DIR: planMigDir,
        RECORD_RELEASE: 'true',
        INPUT_VERSION: '',
        INPUT_ROLLBACK: '',
        MOCK_COMMITTED_SHA: sha1,
        MOCK_GH_COMPARE: 'ahead',
        ...overrides,
      },
    })
    return fs.readFileSync(out, 'utf8')
  }

  async function runReverify(overrides = {}) {
    const out = path.join(tmpDir, `reverify_out_${Math.random().toString(36).slice(2)}.txt`)
    fs.writeFileSync(out, '')
    await execFileAsync(process.execPath, [reverifyScriptFile], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_REPOSITORY: 'if9-studio/demo',
        GITHUB_SHA: sha2,
        GATEWAY_URL: gatewayUrl,
        SITE_KEY: 'demo',
        RECORD_RELEASE: 'true',
        MODE: 'deploy',
        EXPLICIT_VERSION: '',
        ROLLBACK_CF_VERSION_ID: '21212121-2121-4121-8121-212121212121',
        ROLLBACK_COMMIT_SHA: '99'.repeat(20),
        PLAN_BASELINE_STATE: 'active',
        PLAN_BASELINE_VERSION: '1.0.0',
        PLAN_BASELINE_COMMIT_SHA: liveSha,
        PLAN_BASELINE_CF_VERSION_ID: liveCfId,
        PLAN_BASELINE_BREAKING_FLOOR: '2.0.0',
        PLAN_BASELINE_PENDING_FLOOR: '',
        PLAN_BASELINE_APPLIED_MIGRATIONS: JSON.stringify(['0001_rec_drop.sql']),
        PLAN_BASELINE_HAS_LEDGER: 'true',
        TRUSTED_MIGRATIONS_JSON: JSON.stringify(['0001_rec_drop.sql']),
        TRUSTED_MIGRATIONS_SHA256: migSha,
        MOCK_COMMITTED_SHA: sha1,
        MOCK_GH_COMPARE: 'ahead',
        ...overrides,
      },
    })
    return fs.readFileSync(out, 'utf8')
  }

  try {
    mockStatusBody = {
      site: 'demo',
      channel: 'stable',
      baseline_state: 'active',
      version: '1.0.0',
      commit_sha: liveSha,
      cf_version_id: liveCfId,
      breaking_floor: '2.0.0',
      confirmed_breaking_floor: '2.0.0',
      pending_breaking_floor: null,
      committed_migration_floor: {
        migration_id: migId,
        version: '2.0.0',
        commit_sha: sha1,
        migrations: ['0001_rec_drop.sql'],
        migrations_sha256: migSha,
      },
      applied_migrations: ['0001_rec_drop.sql'],
    }
    mockVersionMap = {
      '2.1.0': {
        status: 200,
        body: {
          site: 'demo',
          version: '2.1.0',
          current_version: '1.0.0',
          commit_sha: '99'.repeat(20),
          cf_version_id: '21212121-2121-4121-8121-212121212121',
          breaking_db: false,
          rollback_blocker: '生产数据库已提交破坏性迁移（目标版本 2.0.0）但尚未完成对应前向上线留档',
        },
      },
    }

    // Scenario B: Rollback to 2.1.0 (>= 2.0.0 floor) MUST be blocked in BOTH plan (explicit rollback AND bare version dispatch) and reverify!
    await assert.rejects(() => runPlan({ INPUT_ROLLBACK: '2.1.0' }), /Rollback blocked: committed destructive migration v2\.0\.0/)
    await assert.rejects(() => runPlan({ INPUT_VERSION: '2.1.0' }), /Rollback blocked: committed destructive migration v2\.0\.0/)
    await assert.rejects(() => runReverify({ MODE: 'rollback', EXPLICIT_VERSION: '2.1.0' }), /Aborting rollback cutover: committed destructive migration v2\.0\.0/)

    // Scenario A-1: Cross-commit forward deploy that drops a committed SQL file, is not ahead of sha1, or reuses explicit 2.0.0 MUST abort in BOTH plan & reverify!
    await assert.rejects(() => runPlan({ MIGRATIONS_DIR: emptyMigDir }), /missing already-committed destructive migration "0001_rec_drop\.sql"/)
    await assert.rejects(() => runPlan({ MOCK_GH_COMPARE_COMMITTED: 'diverged' }), /must be strictly "ahead" of unsealed committed migration commit/)
    await assert.rejects(() => runPlan({ INPUT_VERSION: '2.0.0' }), /must be strictly greater than unsealed committed migration v2\.0\.0/)

    await assert.rejects(() => runReverify({ TRUSTED_MIGRATIONS_JSON: '[]' }), /missing already-committed destructive migration "0001_rec_drop\.sql"/)
    await assert.rejects(() => runReverify({ MOCK_GH_COMPARE_COMMITTED: 'diverged' }), /must be strictly "ahead" of unsealed committed migration/)
    await assert.rejects(() => runReverify({ EXPLICIT_VERSION: '2.0.0' }), /must be strictly greater than unsealed committed migration v2\.0\.0/)

    // Scenario A-2: Valid cross-commit forward-fix deploy (ahead of sha1, retains committed SQL, auto-version or explicit 2.0.1) AND same-SHA retry @ 2.0.0 PASS!
    const okPlanAuto = await runPlan()
    assert.match(okPlanAuto, /mode=deploy/)
    const okPlan201 = await runPlan({ INPUT_VERSION: '2.0.1' })
    assert.match(okPlan201, /explicit_version=2\.0\.1/)
    const okPlanSameSha = await runPlan({ GITHUB_SHA: sha1, INPUT_VERSION: '2.0.0' })
    assert.match(okPlanSameSha, /explicit_version=2\.0\.0/)

    const okRevAuto = await runReverify()
    assert.match(okRevAuto, /pre_cutover_committed_migration=\{/)
    const okRev201 = await runReverify({ EXPLICIT_VERSION: '2.0.1' })
    assert.match(okRev201, /pre_cutover_committed_migration=\{/)
    const okRevSameSha = await runReverify({ GITHUB_SHA: sha1, EXPLICIT_VERSION: '2.0.0' })
    assert.match(okRevSameSha, /pre_cutover_committed_migration=\{/)
  } finally {
    server.close()
  }

  // Case 7: F1–F4 regression checks (deploy-stage symlink rejection, zero untrusted sparse-checkout outputs, JSONC escaped-quote parity, setup-node package-manager-cache: false)
  const sparseStep = doc.jobs.deploy.steps[0]
  const sparseText = String(sparseStep?.with?.['sparse-checkout'] || '')
  assert.ok(!sparseText.includes('needs.build.outputs'), 'deploy sparse-checkout must NEVER interpolate untrusted needs.build.outputs rules')
  assert.ok(sparseText.includes('drizzle/migrations') && sparseText.includes("'migrations'"), 'deploy sparse-checkout must pre-fetch both drizzle/migrations and migrations')

  for (const job of [doc.jobs.build, doc.jobs.deploy]) {
    for (const s of job.steps) {
      if (typeof s.uses === 'string' && s.uses.startsWith('actions/setup-node@')) {
        if (!s.with?.cache) {
          assert.equal(s.with?.['package-manager-cache'], false, 'lockfile-less setup-node steps must explicitly disable package-manager-cache')
        }
      }
    }
  }

  const metaStep = doc.jobs.build.steps.find(s => s.id === 'meta')
  const metaJsMatch = metaStep.run.match(/node\s+-\s+<<'EOF'\n([\s\S]*?)\nEOF/)
  assert.ok(metaJsMatch, 'must extract meta inline Node script')
  const metaScriptFile = path.join(tmpDir, 'meta.cjs')
  fs.writeFileSync(metaScriptFile, metaJsMatch[1], 'utf8')

  const trustedStep = doc.jobs.deploy.steps.find(s => s.id === 'trusted_cfg')
  const trustedJsMatch = trustedStep.run.match(/node\s+-\s+<<'EOF'\n([\s\S]*?)\nEOF/)
  assert.ok(trustedJsMatch, 'must extract trusted_cfg inline Node script')
  const trustedScriptFile = path.join(tmpDir, 'trusted_cfg.cjs')
  fs.writeFileSync(trustedScriptFile, trustedJsMatch[1], 'utf8')

  const wsRoot = path.join(tmpDir, 'ws-f1-f4')
  const realApp = path.join(wsRoot, 'apps', 'real-web')
  const realMigs = path.join(realApp, 'drizzle', 'migrations')
  fs.mkdirSync(realMigs, { recursive: true })
  fs.writeFileSync(path.join(realMigs, '0001_init.sql'), 'CREATE TABLE t (id TEXT PRIMARY KEY);\n')
  const trickyJsonc = `{
  // line comment before escaped quote string
  "name": "tricky-worker",
  "main": "dist/index.js",
  "vars": {
    "TRICKY": "quote \\" // not-comment /* still-string */ ok",
  },
  /* block comment */
  "d1_databases": [
    { "binding": "DB", "database_name": "tricky-db" },
  ],
}
`
  fs.writeFileSync(path.join(realApp, 'wrangler.jsonc'), trickyJsonc)
  fs.symlinkSync(realApp, path.join(wsRoot, 'apps', 'link-web'))

  // F3: Both meta and trusted_cfg parse escaped quotes + comments + trailing commas identically
  const metaOut = path.join(tmpDir, 'meta_out.txt')
  fs.writeFileSync(metaOut, '')
  execFileSync(process.execPath, [metaScriptFile], {
    cwd: realApp,
    env: {
      ...process.env,
      GITHUB_OUTPUT: metaOut,
      INPUT_SITE_URL: 'https://tricky.if9.cool',
      INPUT_CONFIG: 'wrangler.jsonc',
      INPUT_WD: 'apps/real-web',
    },
    stdio: 'pipe',
  })
  assert.match(fs.readFileSync(metaOut, 'utf8'), /worker_name=tricky-worker/)
  assert.match(fs.readFileSync(metaOut, 'utf8'), /migrations_dir=drizzle\/migrations/)

  const trustedOut = path.join(tmpDir, 'trusted_out.txt')
  fs.writeFileSync(trustedOut, '')
  execFileSync(process.execPath, [trustedScriptFile], {
    cwd: realApp,
    env: {
      ...process.env,
      GITHUB_WORKSPACE: wsRoot,
      GITHUB_OUTPUT: trustedOut,
      INPUT_WD: 'apps/real-web',
      WRANGLER_CONFIG: 'wrangler.jsonc',
      EXPECTED_WORKER_NAME: 'tricky-worker',
      EXPECTED_MIGRATIONS_DIR: 'drizzle/migrations',
    },
    stdio: 'pipe',
  })
  assert.match(fs.readFileSync(trustedOut, 'utf8'), /d1_name=tricky-db/)

  // F2: If untrusted Job 1 claimed EXPECTED_MIGRATIONS_DIR='', trusted_cfg independently sees drizzle/migrations and fails closed!
  assert.throws(() => {
    execFileSync(process.execPath, [trustedScriptFile], {
      cwd: realApp,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: wsRoot,
        GITHUB_OUTPUT: trustedOut,
        INPUT_WD: 'apps/real-web',
        WRANGLER_CONFIG: 'wrangler.jsonc',
        EXPECTED_WORKER_NAME: 'tricky-worker',
        EXPECTED_MIGRATIONS_DIR: '',
      },
      stdio: 'pipe',
    })
  }, /migrations_dir mismatch/)

  // F1: Symlink working_directory MUST be rejected in deploy-stage trusted_cfg!
  assert.throws(() => {
    execFileSync(process.execPath, [trustedScriptFile], {
      cwd: path.join(wsRoot, 'apps', 'link-web'),
      env: {
        ...process.env,
        GITHUB_WORKSPACE: wsRoot,
        GITHUB_OUTPUT: trustedOut,
        INPUT_WD: 'apps/link-web',
        WRANGLER_CONFIG: 'wrangler.jsonc',
        EXPECTED_WORKER_NAME: 'tricky-worker',
        EXPECTED_MIGRATIONS_DIR: 'drizzle/migrations',
      },
      stdio: 'pipe',
    })
  }, /rejected symlink/)

  // R2-01: Whitespace-padded migrations_dir (" drizzle/migrations ") MUST be rejected in BOTH meta and trusted_cfg!
  const wsPaddedApp = path.join(wsRoot, 'apps', 'padded-web')
  fs.mkdirSync(path.join(wsPaddedApp, 'drizzle', 'migrations'), { recursive: true })
  fs.writeFileSync(path.join(wsPaddedApp, 'drizzle', 'migrations', '0001_init.sql'), 'SELECT 1;\n')
  fs.writeFileSync(
    path.join(wsPaddedApp, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'padded-worker',
      main: 'dist/index.js',
      d1_databases: [{ binding: 'DB', database_name: 'padded-db', migrations_dir: ' drizzle/migrations ' }],
    }),
  )
  assert.throws(() => {
    execFileSync(process.execPath, [metaScriptFile], {
      cwd: wsPaddedApp,
      env: { ...process.env, GITHUB_OUTPUT: metaOut, INPUT_SITE_URL: 'https://padded.if9.cool', INPUT_CONFIG: 'wrangler.jsonc', INPUT_WD: 'apps/padded-web' },
      stdio: 'pipe',
    })
  }, /whitespace/)
  assert.throws(() => {
    execFileSync(process.execPath, [trustedScriptFile], {
      cwd: wsPaddedApp,
      env: { ...process.env, GITHUB_WORKSPACE: wsRoot, GITHUB_OUTPUT: trustedOut, INPUT_WD: 'apps/padded-web', WRANGLER_CONFIG: 'wrangler.jsonc', EXPECTED_WORKER_NAME: 'padded-worker', EXPECTED_MIGRATIONS_DIR: 'drizzle/migrations' },
      stdio: 'pipe',
    })
  }, /whitespace/)

  // R2-02: Nested migrations_dir ("drizzle/migrations") MUST never allow mainEntry inside drizzle/migrations/* into archive!
  const bundleStep = doc.jobs.build.steps.find(s => s.id === 'bundle')
  const bundleJsMatch = bundleStep.run.match(/node\s+-\s+<<'EOF'\n([\s\S]*?)\nEOF/)
  assert.ok(bundleJsMatch, 'must extract bundle inline Node script')
  const bundleScriptFile = path.join(tmpDir, 'bundle.cjs')
  fs.writeFileSync(bundleScriptFile, bundleJsMatch[1], 'utf8')

  fs.mkdirSync(path.join(realApp, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(realApp, 'dist', 'index.html'), '<h1>ok</h1>\n')
  fs.writeFileSync(path.join(realMigs, 'worker.js'), 'export default {}\n')
  const bundleTmp = path.join(tmpDir, 'bundle-tmp')
  fs.mkdirSync(bundleTmp, { recursive: true })
  const bundleOut = path.join(tmpDir, 'bundle_out.txt')
  fs.writeFileSync(bundleOut, '')
  execFileSync(process.execPath, [bundleScriptFile], {
    cwd: realApp,
    env: {
      ...process.env,
      GITHUB_OUTPUT: bundleOut,
      RUNNER_TEMP: bundleTmp,
      GITHUB_RUN_ID: '100',
      GITHUB_RUN_ATTEMPT: '1',
      WRANGLER_CONFIG: 'wrangler.jsonc',
      MIGRATIONS_DIR: 'drizzle/migrations',
      ASSETS_DIR: 'dist',
      MAIN_ENTRY: 'drizzle/migrations/worker.js',
    },
    stdio: 'pipe',
  })
  const tarEntries = execFileSync('tar', ['-tzf', path.join(bundleTmp, 'release-bundle.tar.gz')], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .map(e => e.replace(/^\.\/+/, ''))
  assert.ok(!tarEntries.some(e => e === 'drizzle/migrations' || e.startsWith('drizzle/migrations/')), `release archive must exclude nested migrations_dir entries (got ${JSON.stringify(tarEntries)})`)

  // Case 8: Partial-clone custom migrations_dir ("db/migrations") sparse-checkout add injects ephemeral GIT_CONFIG_* auth in env (never argv or .git/config)
  const customMigApp = path.join(wsRoot, 'apps', 'custom-mig-web')
  fs.mkdirSync(customMigApp, { recursive: true })
  fs.writeFileSync(
    path.join(customMigApp, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'custom-mig-worker',
      main: 'dist/index.js',
      d1_databases: [{ binding: 'DB', database_name: 'custom-db', migrations_dir: 'db/migrations' }],
    }),
  )
  const gitCaptureFile = path.join(tmpDir, 'git-sparse-capture.json')
  fs.writeFileSync(
    path.join(binDir, 'git'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.writeFileSync(process.env.MOCK_GIT_CAPTURE, JSON.stringify({
  args,
  count: process.env.GIT_CONFIG_COUNT || '',
  key0: process.env.GIT_CONFIG_KEY_0 || '',
  hasVal0: Boolean(process.env.GIT_CONFIG_VALUE_0 && process.env.GIT_CONFIG_VALUE_0.startsWith('AUTHORIZATION: basic ')),
  prompt: process.env.GIT_TERMINAL_PROMPT || '',
  leakedGhToken: Boolean(process.env.GH_TOKEN),
}));
const targetRel = args[args.length - 1];
const fullDir = path.join(args[1], targetRel);
fs.mkdirSync(fullDir, { recursive: true });
fs.writeFileSync(path.join(fullDir, '0001_custom.sql'), 'CREATE TABLE c (id TEXT PRIMARY KEY);\\n');
`,
    { mode: 0o755 },
  )
  const customOut = path.join(tmpDir, 'custom_trusted_out.txt')
  fs.writeFileSync(customOut, '')
  execFileSync(process.execPath, [trustedScriptFile], {
    cwd: customMigApp,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      MOCK_GIT_CAPTURE: gitCaptureFile,
      GH_TOKEN: 'ghs_ephemeral_test_token',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_WORKSPACE: wsRoot,
      GITHUB_OUTPUT: customOut,
      INPUT_WD: 'apps/custom-mig-web',
      WRANGLER_CONFIG: 'wrangler.jsonc',
      EXPECTED_WORKER_NAME: 'custom-mig-worker',
      EXPECTED_MIGRATIONS_DIR: 'db/migrations',
    },
    stdio: 'pipe',
  })
  const gitCap = JSON.parse(fs.readFileSync(gitCaptureFile, 'utf8'))
  assert.deepEqual(gitCap.args, ['-C', wsRoot, 'sparse-checkout', 'add', 'apps/custom-mig-web/db/migrations'])
  assert.equal(gitCap.count, '1')
  assert.equal(gitCap.key0, 'http.https://github.com/.extraheader')
  assert.equal(gitCap.hasVal0, true)
  assert.equal(gitCap.prompt, '0')
  assert.equal(gitCap.leakedGhToken, false)
  assert.match(fs.readFileSync(customOut, 'utf8'), /migrations_dir=db\/migrations/)

  console.log('✓ Passed simulated execution across no-D1, normal-D1, destructive-D1, retry-recovery & fail-closed paths')
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
