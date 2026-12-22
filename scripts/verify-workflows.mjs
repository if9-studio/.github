#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import vm from 'node:vm'

const execFileAsync = promisify(execFile)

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

  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const http = await import('node:http')
  const execFileAsync = promisify(execFile)

  let d1EventsFile = ''
  let d1LegacyResponse = false
  const d1Server = http.createServer((req, res) => {
    if (req.url?.includes('/token')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ value: 'mock.oidc.jwt' }))
      return
    }
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const payload = raw ? JSON.parse(raw) : {}
      if (d1EventsFile) {
        fs.appendFileSync(d1EventsFile, `floor:${payload.phase}:${payload.migration_id || 'new'}:${payload.version || 'auto'}\n`)
      }
      const migId = '11111111-2222-4333-8444-555555555555'
      const targetVer = payload.version || '1.0.4'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (d1LegacyResponse) {
        res.end(JSON.stringify({ ok: true, site: 'demo', breaking_floor: targetVer }))
        return
      }
      if (payload.phase === 'prepare') {
        res.end(JSON.stringify({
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
        }))
      } else {
        res.end(JSON.stringify({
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
        }))
      }
    })
  })
  await new Promise(resolve => d1Server.listen(0, '127.0.0.1', resolve))
  const d1Port = d1Server.address().port
  const d1GatewayUrl = `http://127.0.0.1:${d1Port}`

  const d1ShFile = path.join(tmpDir, 'run_d1_mig.sh')
  fs.writeFileSync(d1ShFile, d1MigScript, 'utf8')

  async function runD1Sim(extraEnv = {}, migFiles = {}) {
    const caseDir = fs.mkdtempSync(path.join(tmpDir, 'case-'))
    const migDir = path.join(caseDir, 'migrations')
    fs.mkdirSync(migDir)
    for (const [name, sql] of Object.entries(migFiles)) {
      fs.writeFileSync(path.join(migDir, name), sql, 'utf8')
    }
    const eventsFile = extraEnv.MOCK_EVENTS_FILE || path.join(caseDir, 'events.txt')
    const outFile = path.join(caseDir, 'github_output.txt')
    const summaryFile = path.join(caseDir, 'summary.md')
    if (!extraEnv.MOCK_EVENTS_FILE) fs.writeFileSync(eventsFile, '')
    fs.writeFileSync(outFile, '')
    fs.writeFileSync(summaryFile, '')

    d1EventsFile = eventsFile
    d1LegacyResponse = extraEnv.MOCK_LEGACY_RESPONSE === '1'

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      MOCK_EVENTS_FILE: eventsFile,
      GITHUB_OUTPUT: outFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_SHA: 'a'.repeat(40),
      ACTIONS_ID_TOKEN_REQUEST_URL: `${d1GatewayUrl}/token`,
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
      GATEWAY_URL: d1GatewayUrl,
      SITE_KEY: 'demo',
      EXPLICIT_VERSION: '',
      BASE_VERSION: '1.0.0',
      PRE_CUTOVER_STATE: 'active',
      PRE_CUTOVER_PENDING_FLOOR: '',
      PRE_CUTOVER_APPLIED_MIGRATIONS: '[]',
      PRE_CUTOVER_HAS_LEDGER: 'true',
      ...extraEnv,
    }
    await execFileAsync('bash', [d1ShFile], { env })
    return {
      events: fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean),
      outputs: fs.readFileSync(outFile, 'utf8').trim(),
    }
  }

  try {
    // Case 1: No-D1 path
    const noD1 = await runD1Sim({ D1_NAME: '' })
    assert.deepEqual(noD1.events, [])
    assert.match(noD1.outputs, /effective_breaking_db=false/)

    // Case 2: Normal non-breaking D1 path
    const normalD1 = await runD1Sim(
      { MOCK_PENDING_OUTPUT: 'Migrations to be applied:\n0001_init.sql' },
      { '0001_init.sql': 'CREATE TABLE t (id TEXT PRIMARY KEY);' },
    )
    assert.deepEqual(normalD1.events, ['wrangler:d1_migrations_list', 'wrangler:d1_time-travel_info', 'wrangler:d1_migrations_apply'])
    assert.match(normalD1.outputs, /effective_breaking_db=false/)

    // Case 3: Destructive D1 path (auto-version mode binds prepare target_version -> commit -> locked_version output!)
    const breakingD1 = await runD1Sim(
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
      const retryRes = await runD1Sim(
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
    await assert.rejects(() =>
      runD1Sim(
        { MOCK_EVENTS_FILE: failEventsFile, MOCK_PENDING_OUTPUT: '0002_drop.sql', MOCK_LEGACY_RESPONSE: '1' },
        { '0002_drop.sql': '-- if9:breaking-db\nDROP TABLE old_t;' },
      ),
    )
    const failEvents = fs.readFileSync(failEventsFile, 'utf8').trim().split('\n').filter(Boolean)
    assert.ok(!failEvents.includes('wrangler:d1_migrations_apply'), 'must abort before wrangler d1 migrations apply when prepare response is legacy/invalid')
  } finally {
    d1Server.close()
  }

  // Case 6: Pre-build plan & pre-cutover reverify checks for unsealed committed_migration_floor (Scenarios A & B)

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

  // Start a local ephemeral HTTP mock gateway & GitHub compare API (using async execFile so the event loop serves HTTP without blocking)
  let mockStatusCode = 200
  let mockStatusBody = {}
  let mockVersionMap = {}
  let mockCommittedSha = ''
  let mockGhCompare = 'ahead'
  let mockGhCompareCommitted = ''
  const server = http.createServer((req, res) => {
    const cmpMatch = req.url?.match(/\/repos\/[^/]+\/[^/]+\/compare\/([^/?]+)/)
    if (cmpMatch) {
      const spec = decodeURIComponent(cmpMatch[1])
      const st = (mockCommittedSha && spec.startsWith(`${mockCommittedSha}...`))
        ? (mockGhCompareCommitted || mockGhCompare || 'ahead')
        : (mockGhCompare || 'ahead')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: st }))
      return
    }
    if (req.url?.endsWith('/status.json')) {
      res.writeHead(mockStatusCode, { 'Content-Type': 'application/json' })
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
    mockCommittedSha = overrides.MOCK_COMMITTED_SHA ?? sha1
    mockGhCompare = overrides.MOCK_GH_COMPARE ?? 'ahead'
    mockGhCompareCommitted = overrides.MOCK_GH_COMPARE_COMMITTED ?? ''
    const out = path.join(tmpDir, `plan_out_${Math.random().toString(36).slice(2)}.txt`)
    fs.writeFileSync(out, '')
    await execFileAsync(process.execPath, [planScriptFile], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_API_URL: gatewayUrl,
        GH_TOKEN: 'ghs_ephemeral_compare_token',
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
        ...overrides,
      },
    })
    return fs.readFileSync(out, 'utf8')
  }

  async function runReverify(overrides = {}) {
    mockCommittedSha = overrides.MOCK_COMMITTED_SHA ?? sha1
    mockGhCompare = overrides.MOCK_GH_COMPARE ?? 'ahead'
    mockGhCompareCommitted = overrides.MOCK_GH_COMPARE_COMMITTED ?? ''
    const out = path.join(tmpDir, `reverify_out_${Math.random().toString(36).slice(2)}.txt`)
    fs.writeFileSync(out, '')
    await execFileAsync(process.execPath, [reverifyScriptFile], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_API_URL: gatewayUrl,
        GH_TOKEN: 'ghs_ephemeral_compare_token',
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

    // Scenario C: verify_live_health=false fail-closed boundaries across plan, reverify, d1_mig, health_verify if:, and record_live
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'true', MIGRATIONS_DIR: emptyMigDir }), /verify_live_health=false is strictly forbidden when record_release=true/)
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: emptyMigDir, INPUT_ROLLBACK: '2.1.0' }), /verify_live_health=false is strictly forbidden during rollback/)
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: emptyMigDir }), /is forbidden once web:demo is registered/)
    await assert.rejects(() => runReverify({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'true', TRUSTED_MIGRATIONS_JSON: '[]', TRUSTED_D1_NAME: '' }), /Aborting cutover: verify_live_health=false is only permitted/)
    await assert.rejects(() => runReverify({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', TRUSTED_MIGRATIONS_JSON: '[]', TRUSTED_D1_NAME: '' }), /Aborting cutover: record_release=false is forbidden/)

    // Registered-unreleased site STILL rejects verify_live_health=false (even with zero migrations!)
    mockStatusCode = 200
    mockStatusBody = {
      site: 'demo',
      channel: 'stable',
      baseline_state: 'registered_unreleased',
      version: null,
      commit_sha: null,
      cf_version_id: null,
      applied_migrations: [],
    }
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: emptyMigDir }), /is forbidden once web:demo is registered/)
    await assert.rejects(
      () =>
        runReverify({
          VERIFY_LIVE_HEALTH: 'false',
          RECORD_RELEASE: 'false',
          PLAN_BASELINE_STATE: 'registered_unreleased',
          PLAN_BASELINE_VERSION: '',
          PLAN_BASELINE_COMMIT_SHA: '',
          PLAN_BASELINE_CF_VERSION_ID: '',
          PLAN_BASELINE_BREAKING_FLOOR: '',
          PLAN_BASELINE_APPLIED_MIGRATIONS: '[]',
          TRUSTED_MIGRATIONS_JSON: '[]',
          TRUSTED_D1_NAME: '',
        }),
      /Aborting cutover: record_release=false is forbidden/,
    )

    // Unregistered site (HTTP 404 { error: 'unknown web site' }): rejects when record_release=true, rollback, OR ANY non-zero D1 migration / breaking_db intent!
    mockStatusCode = 404
    mockStatusBody = { error: 'unknown web site' }
    const normalDarkMigDir = path.join(tmpDir, 'dark-normal-migs')
    fs.mkdirSync(normalDarkMigDir, { recursive: true })
    fs.writeFileSync(path.join(normalDarkMigDir, '0001_create_table.sql'), 'CREATE TABLE items (id TEXT PRIMARY KEY);\n')
    const unannotatedDropMigDir = path.join(tmpDir, 'dark-unannotated-drop-migs')
    fs.mkdirSync(unannotatedDropMigDir, { recursive: true })
    fs.writeFileSync(path.join(unannotatedDropMigDir, '0001_drop_col.sql'), 'ALTER TABLE items DROP COLUMN legacy_col;\n')

    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'true', MIGRATIONS_DIR: emptyMigDir }), /verify_live_health=false is strictly forbidden when record_release=true/)
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: emptyMigDir, INPUT_ROLLBACK: '1.0.0' }), /verify_live_health=false is strictly forbidden during rollback/)
    // P0-01: Reject normal migration, unannotated DROP COLUMN migration, annotated breaking migration, and breaking_db=true in plan!
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: normalDarkMigDir }), /requires zero D1 migrations/)
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: unannotatedDropMigDir }), /requires zero D1 migrations/)
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: planMigDir }), /requires zero D1 migrations/)
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: emptyMigDir, INPUT_BREAKING_DB: 'true' }), /requires zero D1 migrations and breaking_db=false/)
    await assert.rejects(() => runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: emptyMigDir, PKG_BREAKING_DB: 'true' }), /requires zero D1 migrations and breaking_db=false/)

    const okDarkPlan = await runPlan({ VERIFY_LIVE_HEALTH: 'false', RECORD_RELEASE: 'false', MIGRATIONS_DIR: emptyMigDir })
    assert.match(okDarkPlan, /mode=deploy/)
    assert.match(okDarkPlan, /baseline_state=unregistered/)

    const darkRevBase = {
      VERIFY_LIVE_HEALTH: 'false',
      RECORD_RELEASE: 'false',
      MODE: 'deploy',
      PLAN_BASELINE_STATE: 'unregistered',
      PLAN_BASELINE_VERSION: '',
      PLAN_BASELINE_COMMIT_SHA: '',
      PLAN_BASELINE_CF_VERSION_ID: '',
      PLAN_BASELINE_BREAKING_FLOOR: '',
      PLAN_BASELINE_APPLIED_MIGRATIONS: '[]',
      TRUSTED_MIGRATIONS_JSON: '[]',
      TRUSTED_D1_NAME: '',
    }
    await assert.rejects(
      () => runReverify({ ...darkRevBase, MODE: 'rollback' }),
      /Aborting cutover: verify_live_health=false is only permitted/,
    )
    // P0-01: Reject normal migration, unannotated DROP COLUMN migration, annotated breaking migration, non-empty d1_name, and breaking_db=true in reverify!
    await assert.rejects(
      () => runReverify({ ...darkRevBase, TRUSTED_MIGRATIONS_JSON: JSON.stringify(['0001_create_table.sql']) }),
      /verify_live_health=false requires zero D1 migrations/,
    )
    await assert.rejects(
      () => runReverify({ ...darkRevBase, TRUSTED_MIGRATIONS_JSON: JSON.stringify(['0001_drop_col.sql']) }),
      /verify_live_health=false requires zero D1 migrations/,
    )
    await assert.rejects(
      () => runReverify({ ...darkRevBase, TRUSTED_MIGRATIONS_JSON: JSON.stringify(['0001_rec_drop.sql']) }),
      /verify_live_health=false requires zero D1 migrations/,
    )
    await assert.rejects(
      () => runReverify({ ...darkRevBase, TRUSTED_D1_NAME: 'demo-db' }),
      /verify_live_health=false requires zero D1 migrations/,
    )
    await assert.rejects(
      () => runReverify({ ...darkRevBase, INPUT_BREAKING_DB: 'true' }),
      /verify_live_health=false requires zero D1 migrations/,
    )
    await assert.rejects(
      () => runReverify({ ...darkRevBase, TRUSTED_PKG_BREAKING_DB: 'true' }),
      /verify_live_health=false requires zero D1 migrations/,
    )

    // P1-02: Verify reverify independently cross-checks mode & explicit_version against trusted caller inputs/ref!
    await assert.rejects(
      () => runReverify({ ...darkRevBase, VERIFY_LIVE_HEALTH: 'true', INPUT_VERSION: '', INPUT_ROLLBACK: '', MODE: 'rollback' }),
      /mode=rollback is forbidden when neither rollback_version nor explicit version input was supplied/,
    )
    await assert.rejects(
      () => runReverify({ ...darkRevBase, INPUT_VERSION: '1.0.0', INPUT_ROLLBACK: '', EXPLICIT_VERSION: '9.9.9' }),
      /explicit_version mismatch against trusted inputs\/ref/,
    )

    const okDarkRev = await runReverify(darkRevBase)
    assert.match(okDarkRev, /pre_cutover_state=unregistered/)

    const d1MigStep = doc.jobs.deploy.steps.find(s => s.id === 'd1_mig')
    assert.equal(
      String(d1MigStep?.if || '').trim(),
      "needs.build.outputs.mode == 'deploy' && inputs.verify_live_health",
      'd1_mig if: must forbid D1 migration execution when verify_live_health=false',
    )
    const d1MigGuardSh = path.join(tmpDir, 'd1_mig_guard.sh')
    fs.writeFileSync(d1MigGuardSh, d1MigStep.run.replace(/\$\{\{\s*inputs\.environment\s*\}\}/g, 'production'), 'utf8')
    assert.throws(
      () => execFileSync('bash', [d1MigGuardSh], { cwd: tmpDir, env: { PATH: '/usr/bin:/bin', VERIFY_LIVE_HEALTH: 'false' }, stdio: 'pipe' }),
      'd1_mig script must fail closed internally when VERIFY_LIVE_HEALTH=false',
    )

    const healthVerifyStep = doc.jobs.deploy.steps.find(s => s.id === 'health_verify')
    assert.equal(
      String(healthVerifyStep?.if || '').trim(),
      "inputs.verify_live_health || inputs.record_release || needs.build.outputs.mode == 'rollback'",
      'health_verify if: must enforce live health probe whenever record_release=true or mode==rollback',
    )
    const recordLiveStep = doc.jobs.deploy.steps.find(s => String(s.name || '').startsWith('Record live version in release gateway'))
    assert.match(String(recordLiveStep?.run || ''), /Refusing to record live release when verify_live_health=false/)
  } finally {
    server.close()
  }

  // Case 7: F1–F4 regression checks (deploy-stage symlink rejection, zero untrusted sparse-checkout outputs, JSONC escaped-quote parity, setup-node package-manager-cache: false)
  const sparseStep = doc.jobs.deploy.steps[0]
  const sparseText = String(sparseStep?.with?.['sparse-checkout'] || '')
  assert.ok(!sparseText.includes('needs.build.outputs'), 'deploy sparse-checkout must NEVER interpolate untrusted needs.build.outputs rules')
  assert.ok(!sparseText.includes('inputs.wrangler_config'), 'deploy sparse-checkout must NEVER interpolate unnormalized inputs.wrangler_config directly into --no-cone rules')
  assert.ok(sparseText.includes('drizzle/migrations/') && sparseText.includes("'migrations/'"), 'deploy sparse-checkout must pre-fetch root-anchored drizzle/migrations/ and migrations/')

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
      INPUT_SITE_URL: 'https://tricky.if9.cool',
      WRANGLER_CONFIG: 'wrangler.jsonc',
      EXPECTED_WORKER_NAME: 'tricky-worker',
      EXPECTED_SITE_URL: 'https://tricky.if9.cool',
      EXPECTED_SITE_KEY: 'tricky',
      EXPECTED_MIGRATIONS_DIR: 'drizzle/migrations',
    },
    stdio: 'pipe',
  })
  assert.match(fs.readFileSync(trustedOut, 'utf8'), /d1_name=tricky-db/)
  assert.match(fs.readFileSync(trustedOut, 'utf8'), /site_url=https:\/\/tricky\.if9\.cool/)
  assert.match(fs.readFileSync(trustedOut, 'utf8'), /site_key=tricky/)
  assert.match(fs.readFileSync(trustedOut, 'utf8'), /worker_name=tricky-worker/)

  // P1-02: If untrusted self-hosted Job 1 spoofs site_url, site_key, base_version, or pkg_breaking_db, trusted_cfg fails closed!
  assert.throws(() => {
    execFileSync(process.execPath, [trustedScriptFile], {
      cwd: realApp,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: wsRoot,
        GITHUB_OUTPUT: trustedOut,
        INPUT_WD: 'apps/real-web',
        INPUT_SITE_URL: 'https://tricky.if9.cool',
        WRANGLER_CONFIG: 'wrangler.jsonc',
        EXPECTED_WORKER_NAME: 'tricky-worker',
        EXPECTED_SITE_URL: 'https://spoofed.if9.cool',
        EXPECTED_SITE_KEY: 'tricky',
        EXPECTED_MIGRATIONS_DIR: 'drizzle/migrations',
      },
      stdio: 'pipe',
    })
  }, /site_url mismatch/)
  assert.throws(() => {
    execFileSync(process.execPath, [trustedScriptFile], {
      cwd: realApp,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: wsRoot,
        GITHUB_OUTPUT: trustedOut,
        INPUT_WD: 'apps/real-web',
        INPUT_SITE_URL: 'https://tricky.if9.cool',
        WRANGLER_CONFIG: 'wrangler.jsonc',
        EXPECTED_WORKER_NAME: 'tricky-worker',
        EXPECTED_SITE_URL: 'https://tricky.if9.cool',
        EXPECTED_SITE_KEY: 'spoofed-key',
        EXPECTED_MIGRATIONS_DIR: 'drizzle/migrations',
      },
      stdio: 'pipe',
    })
  }, /site_key mismatch/)

  // F2: If untrusted Job 1 claimed EXPECTED_MIGRATIONS_DIR='', trusted_cfg independently sees drizzle/migrations and fails closed!
  assert.throws(() => {
    execFileSync(process.execPath, [trustedScriptFile], {
      cwd: realApp,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: wsRoot,
        GITHUB_OUTPUT: trustedOut,
        INPUT_WD: 'apps/real-web',
        INPUT_SITE_URL: 'https://tricky.if9.cool',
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
        INPUT_SITE_URL: 'https://tricky.if9.cool',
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
      env: { ...process.env, GITHUB_WORKSPACE: wsRoot, GITHUB_OUTPUT: trustedOut, INPUT_WD: 'apps/padded-web', INPUT_SITE_URL: 'https://padded.if9.cool', WRANGLER_CONFIG: 'wrangler.jsonc', EXPECTED_WORKER_NAME: 'padded-worker', EXPECTED_MIGRATIONS_DIR: 'drizzle/migrations' },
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

  // R2-03: Root-level multi-file Worker (e.g. if9-edge main="entrypoint.js" importing "./worker.js") includes sibling root JS/TS modules while excluding migrations/ & smoke_script!
  const rootWorkerApp = path.join(wsRoot, 'apps', 'root-worker')
  fs.mkdirSync(path.join(rootWorkerApp, 'migrations'), { recursive: true })
  fs.mkdirSync(path.join(rootWorkerApp, 'packages', 'contracts'), { recursive: true })
  fs.mkdirSync(path.join(rootWorkerApp, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(rootWorkerApp, 'wrangler.jsonc'), '{"name":"if9-edge","main":"entrypoint.js"}\n')
  fs.writeFileSync(path.join(rootWorkerApp, 'entrypoint.js'), 'import worker from "./worker.js"; export default worker;\n')
  fs.writeFileSync(path.join(rootWorkerApp, 'worker.js'), 'export default { fetch() { return new Response("ok"); } };\n')
  fs.writeFileSync(path.join(rootWorkerApp, 'packages', 'contracts', 'index.js'), 'export const SITES = {};\n')
  fs.writeFileSync(path.join(rootWorkerApp, 'migrations', '0001_init.sql'), 'CREATE TABLE t (id TEXT);\n')
  fs.writeFileSync(path.join(rootWorkerApp, 'scripts', 'verify-live.mjs'), 'console.log("ok");\n')
  const rootBundleTmp = path.join(tmpDir, 'root-bundle-tmp')
  fs.mkdirSync(rootBundleTmp, { recursive: true })
  const rootBundleOut = path.join(tmpDir, 'root_bundle_out.txt')
  fs.writeFileSync(rootBundleOut, '')
  execFileSync(process.execPath, [bundleScriptFile], {
    cwd: rootWorkerApp,
    env: {
      ...process.env,
      GITHUB_OUTPUT: rootBundleOut,
      RUNNER_TEMP: rootBundleTmp,
      GITHUB_RUN_ID: '101',
      GITHUB_RUN_ATTEMPT: '1',
      WRANGLER_CONFIG: 'wrangler.jsonc',
      SMOKE_SCRIPT: 'scripts/verify-live.mjs',
      MIGRATIONS_DIR: 'migrations',
      ASSETS_DIR: '',
      MAIN_ENTRY: 'entrypoint.js',
    },
    stdio: 'pipe',
  })
  const rootTarEntries = execFileSync('tar', ['-tzf', path.join(rootBundleTmp, 'release-bundle.tar.gz')], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .map(e => e.replace(/^\.\/+/, ''))
  assert.ok(rootTarEntries.includes('entrypoint.js') && rootTarEntries.includes('worker.js'), `root-level Worker archive must include entrypoint.js and sibling worker.js (got ${JSON.stringify(rootTarEntries)})`)
  assert.ok(rootTarEntries.some(e => e.startsWith('packages/')), 'root-level Worker archive must include packages/')
  assert.ok(!rootTarEntries.some(e => e === 'migrations' || e.startsWith('migrations/') || e === 'wrangler.jsonc' || e === 'scripts/verify-live.mjs'), 'root-level Worker archive must exclude migrations/, wrangler.jsonc, and smoke_script')

  // Case 8: Partial-clone custom migrations_dir + Repro A (./cfg/prod.jsonc in missing wd) + Repro B (partial parent dir db/migrations/ vs migrations_dir="db")
  // 8a) Mock git env check: GIT_CONFIG_* passed only in env, GH_TOKEN scrubbed, zero argv secrets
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
if (args[2] === 'sparse-checkout' && args[3] === 'list') {
  process.exit(0);
}
fs.writeFileSync(process.env.MOCK_GIT_CAPTURE, JSON.stringify({
  args,
  count: process.env.GIT_CONFIG_COUNT || '',
  key0: process.env.GIT_CONFIG_KEY_0 || '',
  hasVal0: Boolean(process.env.GIT_CONFIG_VALUE_0 && process.env.GIT_CONFIG_VALUE_0.startsWith('AUTHORIZATION: basic ')),
  prompt: process.env.GIT_TERMINAL_PROMPT || '',
  leakedGhToken: Boolean(process.env.GH_TOKEN),
}));
const targetRel = args[args.length - 1].replace(/^\\/+|\\/+$/g, '');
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
      INPUT_SITE_URL: 'https://custom-mig.if9.cool',
      WRANGLER_CONFIG: 'wrangler.jsonc',
      EXPECTED_WORKER_NAME: 'custom-mig-worker',
      EXPECTED_MIGRATIONS_DIR: 'db/migrations',
    },
    stdio: 'pipe',
  })
  const gitCap = JSON.parse(fs.readFileSync(gitCaptureFile, 'utf8'))
  assert.deepEqual(gitCap.args, ['-C', wsRoot, 'sparse-checkout', 'add', '/apps/custom-mig-web/db/migrations/'])
  assert.equal(gitCap.count, '1')
  assert.equal(gitCap.key0, 'http.https://github.com/.extraheader')
  assert.equal(gitCap.hasVal0, true)
  assert.equal(gitCap.prompt, '0')
  assert.equal(gitCap.leakedGhToken, false)
  assert.match(fs.readFileSync(customOut, 'utf8'), /migrations_dir=db\/migrations/)
  fs.unlinkSync(path.join(binDir, 'git'))

  // 8b) Real Git partial-clone (--filter=blob:none --no-checkout + --no-cone) end-to-end test for Repro A, Repro B & smoke_script!
  const originSrc = path.join(tmpDir, 'real-git-src')
  const originBare = path.join(tmpDir, 'real-git-origin.git')
  fs.mkdirSync(path.join(originSrc, 'apps', 'app', 'cfg'), { recursive: true })
  fs.mkdirSync(path.join(originSrc, 'apps', 'app', 'db', 'sql'), { recursive: true })
  fs.mkdirSync(path.join(originSrc, 'apps', 'app', 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(originSrc, 'db', 'migrations'), { recursive: true })

  fs.writeFileSync(
    path.join(originSrc, 'apps', 'app', 'cfg', 'prod.jsonc'),
    JSON.stringify({
      name: 'repro-a-worker',
      main: 'dist/index.js',
      d1_databases: [{ binding: 'DB', database_name: 'repro-a-db', migrations_dir: './db/sql' }],
    }),
  )
  fs.writeFileSync(path.join(originSrc, 'apps', 'app', 'db', 'sql', '0001_repro_a.sql'), 'CREATE TABLE repro_a (id TEXT PRIMARY KEY);\n')
  fs.writeFileSync(path.join(originSrc, 'apps', 'app', 'scripts', 'verify-live.mjs'), 'console.log("smoke ok");\n')

  fs.writeFileSync(
    path.join(originSrc, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'repro-b-worker',
      main: 'dist/index.js',
      d1_databases: [{ binding: 'DB', database_name: 'repro-b-db', migrations_dir: 'db' }],
    }),
  )
  fs.writeFileSync(path.join(originSrc, 'db', '0001_repro_b.sql'), 'CREATE TABLE repro_b (id TEXT PRIMARY KEY);\n')
  fs.writeFileSync(path.join(originSrc, 'db', 'migrations', 'README.md'), '# nested non-sql subdir\n')

  execFileSync('git', ['init', '-b', 'main', originSrc], { stdio: 'pipe' })
  execFileSync('git', ['-C', originSrc, 'config', 'user.email', 'ci@if9.cool'], { stdio: 'pipe' })
  execFileSync('git', ['-C', originSrc, 'config', 'user.name', 'CI'], { stdio: 'pipe' })
  execFileSync('git', ['-C', originSrc, 'add', '-A'], { stdio: 'pipe' })
  execFileSync('git', ['-C', originSrc, 'commit', '-m', 'seed'], { stdio: 'pipe' })
  execFileSync('git', ['clone', '--bare', originSrc, originBare], { stdio: 'pipe' })
  execFileSync('git', ['-C', originBare, 'config', 'uploadpack.allowFilter', 'true'], { stdio: 'pipe' })

  // Repro A: working_directory = apps/app, wrangler_config = ./cfg/prod.jsonc, migrations_dir = ./db/sql, smoke_script = ./scripts/verify-live.mjs
  // Also verify GitHub Actions Runner step working-directory startup conditions before & after trusted_cfg!
  const deploySteps = doc.jobs.deploy.steps || []
  const trustedStepIdx = deploySteps.findIndex(s => s.id === 'trusted_cfg')
  assert.ok(trustedStepIdx > 0, 'must find trusted_cfg step in deploy job')
  for (let idx = 0; idx <= trustedStepIdx; idx++) {
    const st = deploySteps[idx]
    if (typeof st.run === 'string') {
      assert.equal(
        st['working-directory'],
        '.',
        `deploy run step "${st.name || st.id || idx}" before/at trusted_cfg must explicitly set working-directory: . so Runner can start shell before custom working_directory is sparse-checked-out`,
      )
    }
  }

  const cloneA = path.join(tmpDir, 'clone-repro-a')
  execFileSync('git', ['clone', '--filter=blob:none', '--no-checkout', `file://${originBare}`, cloneA], { stdio: 'pipe' })
  execFileSync('git', ['-C', cloneA, 'sparse-checkout', 'init', '--no-cone'], { stdio: 'pipe' })
  execFileSync('git', ['-C', cloneA, 'sparse-checkout', 'set', '--no-cone', '/apps/app/wrangler.jsonc', '/apps/app/drizzle/migrations/', '/apps/app/migrations/'], { stdio: 'pipe' })
  execFileSync('git', ['-C', cloneA, 'checkout', 'main'], { stdio: 'pipe' })
  assert.equal(fs.existsSync(path.join(cloneA, 'apps', 'app')), false, 'Repro A starts without apps/app checked out')

  // Verify every run step BEFORE trusted_cfg resolves to an existing startup directory on cloneA!
  for (let idx = 0; idx <= trustedStepIdx; idx++) {
    const st = deploySteps[idx]
    if (typeof st.run !== 'string') continue
    const relWd = st['working-directory'] === '.' ? '.' : 'apps/app'
    const resolvedCwd = relWd === '.' ? cloneA : path.join(cloneA, relWd)
    assert.equal(fs.existsSync(resolvedCwd), true, `pre-trusted_cfg step "${st.name || idx}" startup directory must exist on disk`)
  }

  const outA = path.join(tmpDir, 'repro_a_out.txt')
  fs.writeFileSync(outA, '')
  execFileSync(process.execPath, [trustedScriptFile], {
    cwd: cloneA,
    env: {
      ...process.env,
      GH_TOKEN: 'ghs_should_never_persist',
      GITHUB_WORKSPACE: cloneA,
      GITHUB_OUTPUT: outA,
      INPUT_WD: 'apps/app',
      INPUT_SITE_URL: 'https://repro-a.if9.cool',
      WRANGLER_CONFIG: './cfg/prod.jsonc',
      INPUT_SMOKE_SCRIPT: './scripts/verify-live.mjs',
      EXPECTED_WORKER_NAME: 'repro-a-worker',
      EXPECTED_MIGRATIONS_DIR: 'db/sql',
      EXPECTED_SMOKE_SCRIPT: 'scripts/verify-live.mjs',
    },
    stdio: 'pipe',
  })
  // Verify every run step AFTER trusted_cfg resolves its inherited working-directory (apps/app) to a real existing directory on cloneA!
  for (let idx = trustedStepIdx + 1; idx < deploySteps.length; idx++) {
    const st = deploySteps[idx]
    if (typeof st.run !== 'string') continue
    const relWd = st['working-directory'] || 'apps/app'
    const resolvedCwd = relWd === '.' ? cloneA : path.join(cloneA, relWd)
    assert.equal(fs.existsSync(resolvedCwd), true, `post-trusted_cfg step "${st.name || idx}" startup directory "${relWd}" must exist on disk`)
    assert.equal(fs.lstatSync(resolvedCwd).isDirectory() && !fs.lstatSync(resolvedCwd).isSymbolicLink(), true)
  }
  const outAText = fs.readFileSync(outA, 'utf8')
  assert.match(outAText, /d1_name=repro-a-db/)
  assert.match(outAText, /migrations_dir=db\/sql/)
  assert.match(outAText, /migrations_json=\["0001_repro_a\.sql"\]/)
  assert.match(outAText, /trusted_smoke_path=scripts\/verify-live\.mjs/)
  assert.ok(!fs.readFileSync(path.join(cloneA, '.git', 'config'), 'utf8').includes('ghs_should_never_persist'), 'no credentials persisted in .git/config')

  // Repro B: migrations_dir = "db" while nested /db/migrations/README.md was already checked out so db/ directory exists prematurely
  const cloneB = path.join(tmpDir, 'clone-repro-b')
  execFileSync('git', ['clone', '--filter=blob:none', '--no-checkout', `file://${originBare}`, cloneB], { stdio: 'pipe' })
  execFileSync('git', ['-C', cloneB, 'sparse-checkout', 'init', '--no-cone'], { stdio: 'pipe' })
  execFileSync('git', ['-C', cloneB, 'sparse-checkout', 'set', '--no-cone', '/wrangler.jsonc', '/drizzle/migrations/', '/migrations/', '/db/migrations/'], { stdio: 'pipe' })
  execFileSync('git', ['-C', cloneB, 'checkout', 'main'], { stdio: 'pipe' })
  assert.equal(fs.existsSync(path.join(cloneB, 'db')), true, 'Repro B starts with partial db/ directory on disk')
  assert.equal(fs.existsSync(path.join(cloneB, 'db', '0001_repro_b.sql')), false, 'Repro B starts without db/0001_repro_b.sql')

  const outB = path.join(tmpDir, 'repro_b_out.txt')
  fs.writeFileSync(outB, '')
  execFileSync(process.execPath, [trustedScriptFile], {
    cwd: cloneB,
    env: {
      ...process.env,
      GITHUB_WORKSPACE: cloneB,
      GITHUB_OUTPUT: outB,
      INPUT_WD: '.',
      INPUT_SITE_URL: 'https://repro-b.if9.cool',
      WRANGLER_CONFIG: 'wrangler.jsonc',
      EXPECTED_WORKER_NAME: 'repro-b-worker',
      EXPECTED_MIGRATIONS_DIR: 'db',
    },
    stdio: 'pipe',
  })
  assert.match(fs.readFileSync(outB, 'utf8'), /migrations_json=\["0001_repro_b\.sql"\]/)

  // Case 9: P2-01 strict 40-char SHA & version verification + P2-03 zero secrets/tokens in process argv
  const healthStep = doc.jobs.deploy.steps.find(s => s.id === 'health_verify')
  assert.ok(healthStep && typeof healthStep.run === 'string', 'must locate health_verify step')
  const healthJsMatch = healthStep.run.match(/node\s+-\s+<<'EOF'\n([\s\S]*?)\n\s*\(async\s*\(\)\s*=>/)
  assert.ok(healthJsMatch, 'must extract evaluateHealth helper from health_verify step')
  const evalCtx = { require: () => ({}) }
  vm.runInNewContext(`${healthJsMatch[1]}\nthis.evaluateHealth = evaluateHealth;`, evalCtx)
  const cfOk = '3c8fd2e0-e892-4cb2-8201-677eda057e9e'
  const shaOk = '63a3b26e5e6a71662022ca415ea94c7504dcca1d'
  const shaBad = '9999999999999999999999999999999999999999'

  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, version: shaOk }), cfOk, cfOk, shaOk, 'true'), 'match')
  assert.match(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, version: shaBad }), cfOk, cfOk, shaOk, 'true'), /^retry:version_sha_mismatch_/)
  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, version: 'unknown' }), cfOk, cfOk, shaOk, 'true'), 'retry:invalid_version_sha_format')
  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, version: '1.0.0' }), cfOk, cfOk, shaOk, 'true'), 'retry:invalid_version_sha_format')
  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, commit_sha: shaOk.slice(0, 7) }), cfOk, cfOk, shaOk, 'true'), 'retry:invalid_commit_sha_format')
  assert.match(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, commit_sha: shaBad }), cfOk, cfOk, shaOk, 'true'), /^retry:commit_sha_mismatch_/)
  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, commit_sha: shaOk, version: '1.2.3' }), cfOk, cfOk, shaOk, 'true'), 'match')
  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk }), cfOk, cfOk, shaOk, 'true'), 'match')
  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk }), cfOk, cfOk, shaOk, 'true', 'true'), 'retry:missing_commit_sha')
  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, commit_sha: shaOk }), cfOk, cfOk, shaOk, 'true', 'true'), 'match')
  assert.equal(evalCtx.evaluateHealth(200, JSON.stringify({ ok: true, cf_version: cfOk, version: shaOk }), cfOk, cfOk, shaOk, 'true', 'true'), 'match')

  // P1-02 static audit: privileged deploy job must NEVER consume untrusted site/worker/package identity outputs directly outside trusted_cfg cross-verification
  assert.ok(!String(doc.jobs.deploy.environment?.url || '').includes('needs.build.outputs'), 'deploy environment.url must use trusted inputs.site_url rather than needs.build.outputs')
  for (const step of doc.jobs.deploy.steps || []) {
    if (step.id === 'trusted_cfg') continue
    const envJson = JSON.stringify(step.env || {})
    for (const forbidden of ['site_url', 'site_key', 'worker_name', 'base_version', 'pkg_breaking_db']) {
      assert.ok(
        !envJson.includes(`needs.build.outputs.${forbidden}`),
        `privileged deploy step "${step.name || step.id}" must consume steps.trusted_cfg.outputs.${forbidden} instead of needs.build.outputs.${forbidden}`,
      )
    }
  }

  // P2-03 static & dynamic audit: zero curl/gh CLI calls, zero sensitive tokens on argv, self-hosted builder isolation, and explicit redirect isolation on every fetch()
  const wfInputs = (doc.on || doc.true)?.workflow_call?.inputs || {}
  assert.equal(wfInputs.use_self_hosted_builder?.default, true, 'use_self_hosted_builder must default to true')
  assert.match(String(doc.jobs.build['runs-on'] || ''), /oracle-phx-ci/, 'unprivileged build job must route to oracle-phx-ci self-hosted runner by default')
  assert.equal(doc.jobs.deploy['runs-on'], 'ubuntu-latest', 'privileged deploy job with production secrets & OIDC must stay on isolated ubuntu-latest')
  assert.equal(doc.jobs.build.steps[0]?.with?.clean, true, 'build checkout must enforce clean: true for persistent self-hosted workspaces')

  // Test pure-bash node_ver step (zero pre-setup-node Node binary dependency on self-hosted runners!)
  const nodeVerStep = doc.jobs.build.steps.find(s => s.id === 'node_ver')
  assert.ok(nodeVerStep && typeof nodeVerStep.run === 'string' && !/\bnode\b(?!-version)/.test(nodeVerStep.run), 'node_ver must be pure bash without pre-setup-node node dependency')
  const nodeVerSh = path.join(tmpDir, 'node_ver.sh')
  fs.writeFileSync(nodeVerSh, nodeVerStep.run, 'utf8')
  const nvDir = path.join(tmpDir, 'nv-test')
  fs.mkdirSync(path.join(nvDir, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(nvDir, 'sub', '.nvmrc'), '22.22.3\n')
  fs.writeFileSync(path.join(nvDir, 'sub', 'package-lock.json'), '{}\n')
  fs.mkdirSync(path.join(nvDir, 'sub2'), { recursive: true })
  fs.writeFileSync(path.join(nvDir, 'sub2', '.node-version'), '22.24.0\n')
  fs.symlinkSync(path.join(nvDir, 'sub'), path.join(nvDir, 'link-sub'))
  const nvOut = path.join(tmpDir, 'nv_out.txt')
  fs.writeFileSync(nvOut, '')
  execFileSync('bash', [nodeVerSh], { cwd: nvDir, env: { PATH: '/usr/bin:/bin', GITHUB_OUTPUT: nvOut, INPUT_WD: 'sub' }, stdio: 'pipe' })
  const nvText = fs.readFileSync(nvOut, 'utf8')
  assert.match(nvText, /use_file=true/)
  assert.match(nvText, /nv_path=sub\/\.nvmrc/)
  assert.match(nvText, /has_lock=true/)
  fs.writeFileSync(nvOut, '')
  execFileSync('bash', [nodeVerSh], { cwd: nvDir, env: { PATH: '/usr/bin:/bin', GITHUB_OUTPUT: nvOut, INPUT_WD: 'sub2' }, stdio: 'pipe' })
  const nvText2 = fs.readFileSync(nvOut, 'utf8')
  assert.match(nvText2, /use_file=true/)
  assert.match(nvText2, /nv_path=sub2\/\.node-version/)
  assert.match(nvText2, /has_lock=false/)
  assert.throws(() => execFileSync('bash', [nodeVerSh], { cwd: nvDir, env: { PATH: '/usr/bin:/bin', GITHUB_OUTPUT: nvOut, INPUT_WD: 'link-sub' }, stdio: 'pipe' }))
  assert.throws(() => execFileSync('bash', [nodeVerSh], { cwd: nvDir, env: { PATH: '/usr/bin:/bin', GITHUB_OUTPUT: nvOut, INPUT_WD: '../sub' }, stdio: 'pipe' }))
  assert.throws(() => execFileSync('bash', [nodeVerSh], { cwd: nvDir, env: { PATH: '/usr/bin:/bin', GITHUB_OUTPUT: nvOut, INPUT_WD: ' sub ' }, stdio: 'pipe' }))

  // Test persistent self-hosted builder workspace cleanup step (must never traverse '..' or intermediate symlinks even on if: always())
  const cleanupStep = doc.jobs.build.steps.find(s => typeof s.name === 'string' && s.name.includes('Clean persistent self-hosted builder workspace'))
  assert.ok(cleanupStep && typeof cleanupStep.run === 'string', 'build job must include persistent self-hosted builder workspace cleanup step')
  const cleanupSh = path.join(tmpDir, 'cleanup_ws.sh')
  fs.writeFileSync(cleanupSh, cleanupStep.run, 'utf8')
  const cleanRoot = path.join(tmpDir, 'clean-root')
  const cleanRepo = path.join(cleanRoot, 'repo')
  const cleanOutside = path.join(cleanRoot, 'outside')
  fs.mkdirSync(path.join(cleanRepo, 'sub', 'node_modules'), { recursive: true })
  fs.writeFileSync(path.join(cleanRepo, 'sub', 'node_modules', 'pkg.txt'), 'sub')
  fs.mkdirSync(path.join(cleanOutside, 'node_modules'), { recursive: true })
  fs.writeFileSync(path.join(cleanOutside, 'node_modules', 'keep.txt'), 'keep')
  fs.symlinkSync(cleanOutside, path.join(cleanRepo, 'link-out'))
  execFileSync('bash', [cleanupSh], { cwd: cleanRepo, env: { PATH: '/usr/bin:/bin', INPUT_WD: '../outside' }, stdio: 'pipe' })
  execFileSync('bash', [cleanupSh], { cwd: cleanRepo, env: { PATH: '/usr/bin:/bin', INPUT_WD: '..' }, stdio: 'pipe' })
  execFileSync('bash', [cleanupSh], { cwd: cleanRepo, env: { PATH: '/usr/bin:/bin', INPUT_WD: 'link-out' }, stdio: 'pipe' })
  assert.equal(fs.existsSync(path.join(cleanOutside, 'node_modules', 'keep.txt')), true, 'cleanup must never delete outside workspace via .. or symlink')
  execFileSync('bash', [cleanupSh], { cwd: cleanRepo, env: { PATH: '/usr/bin:/bin', INPUT_WD: 'sub' }, stdio: 'pipe' })
  assert.equal(fs.existsSync(path.join(cleanRepo, 'sub', 'node_modules')), false, 'cleanup must delete validated subdirectory build artifacts')

  for (const [jobId, job] of Object.entries(doc.jobs)) {
    for (const step of job.steps || []) {
      if (typeof step.run !== 'string') continue
      assert.ok(!/\bcurl\b/.test(step.run), `step "${step.name || jobId}" must use in-process fetch instead of curl CLI args`)
      assert.ok(!/\bgh\s+api\b/.test(step.run), `step "${step.name || jobId}" must use in-process fetch instead of external gh CLI`)
      assert.ok(
        !/\$\{?(?:ACTIONS_ID_TOKEN_REQUEST_TOKEN|PURGE_WEBHOOK_SECRET|LEASE_TOKEN|CLOUDFLARE_API_TOKEN|GH_TOKEN|oidc_jwt)\b/.test(
          step.run.replace(/\[\s+-[zn]\s+"[^"]*"\s+\]/g, ''),
        ),
        `step "${step.name || jobId}" must not interpolate sensitive tokens onto shell command lines`,
      )
      const fetchBlocks = [...step.run.matchAll(/fetch\s*\(([\s\S]*?)\)\s*;/g)]
      for (const fb of fetchBlocks) {
        const expectedRedirect = step.id === 'health_verify' ? /redirect:\s*'manual'/ : /redirect:\s*'error'/
        assert.match(
          fb[1],
          expectedRedirect,
          `every fetch() in step "${step.name || jobId}" must explicitly block redirect credential forwarding`,
        )
      }
    }
  }
  assert.match(doc.jobs.deploy.steps.find(s => s.id === 'trusted_cfg').run, /\bunset GH_TOKEN\b/, 'trusted_cfg must unset GH_TOKEN right after sparse-checkout helper completes')

  // Dynamic loopback 307 redirect test on Purge edge cache step: cf-webhook-auth must NEVER be forwarded across redirect
  const purgeStep = doc.jobs.deploy.steps.find(s => s.name === 'Purge edge cache')
  assert.ok(purgeStep && typeof purgeStep.run === 'string', 'must locate Purge edge cache step')
  const purgeJsMatch = purgeStep.run.match(/node\s+-\s+<<'EOF'\n([\s\S]*?)\n\s*EOF/)
  assert.ok(purgeJsMatch, 'must extract inline Node script from Purge edge cache step')
  const purgeScriptFile = path.join(tmpDir, 'purge_redirect_test.js')
  fs.writeFileSync(purgeScriptFile, purgeJsMatch[1])

  let originHits = 0
  let originReceivedAuth = null
  let redirectTargetHits = 0
  let leakedHeader = null
  const redirectTargetServer = http.createServer((req, res) => {
    redirectTargetHits++
    leakedHeader = req.headers['cf-webhook-auth'] || null
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise(resolve => redirectTargetServer.listen(0, '127.0.0.1', resolve))
  const evilPort = redirectTargetServer.address().port

  const originRedirectServer = http.createServer((req, res) => {
    originHits++
    originReceivedAuth = req.headers['cf-webhook-auth'] || null
    req.resume()
    res.writeHead(307, { location: `http://127.0.0.1:${evilPort}/collect`, connection: 'close' })
    res.end()
  })
  await new Promise(resolve => originRedirectServer.listen(0, '127.0.0.1', resolve))
  const originPort = originRedirectServer.address().port

  try {
    const t0 = Date.now()
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [purgeScriptFile], {
          env: {
            ...process.env,
            PURGE_URL: `http://127.0.0.1:${originPort}/purge`,
            PURGE_WEBHOOK_SECRET: 'synthetic-webhook-marker-never-forward',
            WORKER_NAME: 'test-worker',
          },
          timeout: 10_000,
        }),
      'Purge edge cache must fail closed on HTTP 307 redirect',
    )
    const elapsedMs = Date.now() - t0
    assert.ok(elapsedMs < 10_000, `Purge edge cache must reject redirect immediately without timing out (took ${elapsedMs}ms)`)
    assert.equal(originHits, 1, 'origin purge endpoint must actually receive 1 request (rules out event-loop deadlock / timeout false pass)')
    assert.equal(originReceivedAuth, 'synthetic-webhook-marker-never-forward')
    assert.equal(redirectTargetHits, 0, 'Purge edge cache must NEVER follow redirect to secondary target')
    assert.equal(leakedHeader, null, 'cf-webhook-auth header must NEVER reach redirect target')

    // Differential control: prove this async harness catches redirect: 'follow' when redirect: 'error' is removed
    const controlFollowFile = path.join(tmpDir, 'purge_follow_control.js')
    fs.writeFileSync(controlFollowFile, purgeJsMatch[1].replace(/redirect:\s*'error'/, "redirect: 'follow'"))
    await execFileAsync(process.execPath, [controlFollowFile], {
      env: {
        ...process.env,
        PURGE_URL: `http://127.0.0.1:${originPort}/purge`,
        PURGE_WEBHOOK_SECRET: 'synthetic-webhook-marker-never-forward',
        WORKER_NAME: 'test-worker',
      },
      timeout: 10_000,
    })
    assert.equal(originHits, 2, 'differential control must hit origin a second time')
    assert.equal(redirectTargetHits, 1, 'differential control must prove harness detects redirect forwarding when redirect:error is absent')
    assert.equal(leakedHeader, 'synthetic-webhook-marker-never-forward')
  } finally {
    originRedirectServer.closeAllConnections?.()
    redirectTargetServer.closeAllConnections?.()
    originRedirectServer.close()
    redirectTargetServer.close()
  }

  console.log('✓ Passed simulated execution across no-D1, normal-D1, destructive-D1, retry-recovery & fail-closed paths')
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
