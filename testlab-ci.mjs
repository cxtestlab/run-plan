#!/usr/bin/env node
// Run a Testlab test plan from a CI pipeline and fail the build if it does not pass.
//
//   TESTLAB_URL=https://<host>/<workspace> TESTLAB_TOKEN=cxf_… node testlab-ci.mjs <planId>
//
// Starts one run of the plan (this places a real call), waits for it to finish,
// asks for Assess with AI so outcome checks are decided, then prints each
// scenario's result. Exit code: 0 passed, 1 failed or inconclusive, 2 error.
// The token needs run access (Administration › API tokens). Node 20+; no packages.
// TESTLAB_SCENARIOS=0,2 runs only those scenarios of the plan (counting from 0).
// TESTLAB_TEST_RECORD="Test customer B" (a name or id from the test data bank)
// fills the plan's {{values}} from that record for this run only.
// TESTLAB_COLLECTION=UAT runs the plan once for each record in that test data
// collection (a batch, one call at a time) and fails if any record doesn't pass.
// TESTLAB_TIMEOUT_MINUTES then covers the whole batch (default 20 per record).
// TESTLAB_SPLIT=1 runs a plan too long for one call as a few calls of its tests.
// Runs show "scheduled" when started by a GitHub Actions schedule or with
// TESTLAB_TRIGGER=schedule, and "CI" otherwise.
// TESTLAB_FAIL_ON=fail,inconclusive,not_evaluated (the default) lists the results that fail
// the build; a batch has no not_evaluated count, so there it uses fail and inconclusive.
// TESTLAB_WAIT=0 starts the run and exits 0 without waiting for it. TESTLAB_KEY_SCOPE tells
// apart jobs that would otherwise start the same plan with the same key (matrix legs).
// In GitHub Actions the script also sets the step outputs verdict, run-id and run-url, adds
// a result table to the job summary, and keys each start by the workflow run and attempt,
// so a retried request never dials twice.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

// Everything printed is one line per call: text from the workspace (plan, scenario and
// record names, messages) can't start a new line, so it can't become a CI workflow command.
// In GitHub Actions, workflow commands are also switched off for the whole run.
const oneLine = (v) => String(v).replace(/[\r\n\u2028\u2029]+/g, ' ');
for (const level of ['log', 'error', 'warn', 'info']) {
  const write = console[level].bind(console);
  console[level] = (...parts) => write(parts.map(oneLine).join(' '));
}
if (process.env.GITHUB_ACTIONS === 'true') {
  const resume = randomBytes(16).toString('hex');
  process.stdout.write(`::stop-commands::${resume}\n`);
  process.on('exit', () => process.stdout.write(`::${resume}::\n`));
}

const base = String(process.env.TESTLAB_URL || '').replace(/\/+$/, '');
const token = process.env.TESTLAB_TOKEN || '';
const planId = process.argv[2];
const maxMinutes = Number(process.env.TESTLAB_TIMEOUT_MINUTES || 20);
const pollMs = Number(process.env.TESTLAB_POLL_SECONDS || 15) * 1000;
const RESULTS = ['fail', 'inconclusive', 'not_evaluated'];
const failOn = new Set(String(process.env.TESTLAB_FAIL_ON || RESULTS.join(',')).split(',').map((v) => v.trim()).filter(Boolean));
// Older setting, kept as it was: TESTLAB_ALLOW_INCONCLUSIVE=1 passes a build whose result is
// inconclusive (only that result).
if (process.env.TESTLAB_ALLOW_INCONCLUSIVE === '1') failOn.delete('inconclusive');
const legacyAllow = process.env.TESTLAB_ALLOW_INCONCLUSIVE === '1' && !process.env.TESTLAB_FAIL_ON;
const allowInconclusive = !failOn.has('inconclusive');
const wait = process.env.TESTLAB_WAIT !== '0';
// Shown on each run: "scheduled" for a timed job (GitHub Actions schedule, or
// TESTLAB_TRIGGER=schedule from any other scheduler), otherwise "CI".
const trigger = ['schedule', 'ci'].includes(process.env.TESTLAB_TRIGGER) ? process.env.TESTLAB_TRIGGER
  : process.env.GITHUB_EVENT_NAME === 'schedule' ? 'schedule' : 'ci';

const fail = (message, code = 2) => { console.error(`testlab: ${message}`); process.exit(code); };
if (!base || !token || !planId) fail('set TESTLAB_URL and TESTLAB_TOKEN, and pass the test plan ID');
// The token only travels encrypted; plain http is for a server on this machine.
let baseUrl;
try { baseUrl = new URL(base); } catch { fail('TESTLAB_URL must be the workspace address, https://<host>/<workspace>'); }
const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(baseUrl.hostname);
if (baseUrl.protocol !== 'https:' && !(baseUrl.protocol === 'http:' && localHost)) fail('TESTLAB_URL must start with https://');
if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) fail('TESTLAB_URL must be the workspace address only');
if ([...failOn].some((v) => !RESULTS.includes(v))) fail(`TESTLAB_FAIL_ON takes ${RESULTS.join(', ')}`);

// An Idempotency-Key for a start. In GitHub Actions it is the same for every retry within one
// attempt of one job (8–200 of A-Z a-z 0-9 - _ . :), and new for a re-run attempt.
function startKey(kind) {
  const { GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt = '1', GITHUB_REPOSITORY: repo = '', GITHUB_JOB: job = '' } = process.env;
  if (!/^\d{1,20}$/.test(id || '') || !/^\d{1,6}$/.test(attempt)) return `ci-${kind}-${randomUUID()}`;
  // GITHUB_ACTION tells steps of one job apart; TESTLAB_KEY_SCOPE tells matrix legs apart.
  const parts = [repo, job, process.env.GITHUB_ACTION || '', process.env.TESTLAB_KEY_SCOPE || '', planId, kind, process.env.TESTLAB_SCENARIOS || '', process.env.TESTLAB_TEST_RECORD || '', process.env.TESTLAB_COLLECTION || ''];
  const scope = createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 20);
  return `gh-${kind}-${id}-${attempt}-${scope}`;
}

// GitHub Actions: step outputs and the job summary. Elsewhere these do nothing.
const runUrl = (id) => `${base}/#runs?id=${encodeURIComponent(id)}`;
// One table cell: no line breaks, and no HTML, table, link or image syntax.
const cell = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/[|<>[\]!`*_\\]/g, (c) => `&#${c.charCodeAt(0)};`).slice(0, 200);
// Step outputs are compared by workflows, so they stay plain: a verdict is a lower-case word,
// a run ID its own characters, anything else becomes empty. No line breaks can get through.
const outWord = (v) => (/^[a-z_]{1,40}$/.test(String(v)) ? String(v) : '');
const outId = (v) => (/^[A-Za-z0-9._:-]{1,100}$/.test(String(v)) ? String(v) : '');
function report({ verdict, runId = '', rows = [], title }) {
  if (process.env.GITHUB_OUTPUT) {
    const id = outId(runId);
    appendFileSync(process.env.GITHUB_OUTPUT, `verdict=${outWord(verdict)}\nrun-id=${id}\nrun-url=${id ? runUrl(id) : ''}\n`);
  }
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const lines = [`### Testlab: ${cell(title)} · ${cell(verdict)}`, ''];
  if (rows.length) lines.push('| Result | Scenario | Run |', '|---|---|---|', ...rows.map((r) => `| ${cell(r.verdict)} | ${cell(r.name)} | ${r.runId ? `[open](${runUrl(r.runId)})` : ''} |`), '');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
}

// The API never redirects; a redirect is refused, so the token is never re-sent elsewhere.
// A busy workspace (429) is retried at most 6 times, waiting 1-60 s as it asks.
async function api(path, { method = 'GET', body, headers = {} } = {}, tries = 0) {
  let res;
  try {
    res = await fetch(`${base}/api/v1${path}`, {
      method, redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    fail(`could not reach the workspace (${e.name === 'TimeoutError' ? 'timed out' : 'connection failed or redirected'})`);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 429) {
    if (tries >= 6) fail('the workspace is busy (429); try again later');
    const header = res.headers.get('retry-after');
    const asked = header === null || header.trim() === '' ? NaN : Number(header);
    await sleep((Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 60) : 10) * 1000);
    return api(path, { method, body, headers }, tries + 1);
  }
  return { status: res.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ready = await api(`/plans/${encodeURIComponent(planId)}/readiness`);
if (ready.status !== 200) fail(`could not read the plan (${ready.status}): ${ready.data.detail || ready.data.title || ''}`);
if (!ready.data.executionAllowed) fail(`the plan is not ready to run: ${[...(ready.data.issues || []).map((i) => i.message), ...(ready.data.executionBlockers || []).map((b) => b.message || b)].join('; ') || 'see the plan page'}`);

// Batch mode: one call per record of a collection, one at a time.
const collection = String(process.env.TESTLAB_COLLECTION || '').trim();
if (collection) await runBatch({ collection });
// TESTLAB_SPLIT=1: the plan has too many tests for one call; run them in a few calls.
if (process.env.TESTLAB_SPLIT === '1') await runBatch({ split: true });

async function runBatch({ collection: name = '', split = false }) {
  const label = `${trigger === 'schedule' ? 'Scheduled' : 'CI'} · ${split ? 'split run' : name}`;
  const created = await api(`/plans/${encodeURIComponent(planId)}/batches`, { method: 'POST', body: { ...(split ? { split: true } : { collection: name }), name: label, trigger }, headers: { 'Idempotency-Key': startKey(split ? 'split' : 'batch') } });
  if (created.status !== 201) fail(`could not start the batch (${created.status}): ${created.data.detail || created.data.title || ''}`);
  const batchId = created.data.id;
  console.log(split ? `testlab: split run ${batchId} · ${created.data.total} calls` : `testlab: batch ${batchId} · ${created.data.total} records in "${name}"`);
  if (!wait) { report({ verdict: 'started', title: `${split ? 'split run' : 'batch'} ${batchId}` }); process.exit(0); }
  const until = Date.now() + (Number(process.env.TESTLAB_TIMEOUT_MINUTES) || 20 * created.data.total) * 60000;
  let batch = created.data;
  for (;;) {
    if (Date.now() > until) {
      await api(`/batches/${batchId}/stop`, { method: 'POST', body: {} });
      fail(`batch ${batchId} did not finish in time; it was stopped (${batch.called} of ${batch.total} called)`);
    }
    if (batch.status === 'running' && !batch.calling && batch.next) {
      const next = await api(`/batches/${batchId}/next`, { method: 'POST', body: { trigger }, headers: { 'Idempotency-Key': `ci-next-${randomUUID()}` } });
      if (next.status === 202) console.log(`testlab: calling ${next.data.name || next.data.testRecordId} (run ${next.data.runId})`);
      else if (!['batch_busy', 'batch_finished'].includes(next.data.code)) fail(`the next call was not started (${next.status}): ${next.data.detail || next.data.title || ''}`);
    }
    await sleep(pollMs);
    batch = (await api(`/batches/${batchId}`)).data;
    if (batch.status === 'paused') fail(`batch ${batchId} paused: ${batch.reason || 'see Monitor'}`, 1);
    if (batch.status === 'stopped') fail(`batch ${batchId} was stopped`, 1);
    if (batch.status === 'finished') break;
    console.log(`testlab: ${batch.called + batch.callFailed} of ${batch.total} called…`);
  }
  // Decide outcome checks each call left for review, then read the batch again.
  for (const item of batch.items) if (item.runId && item.state === 'called') await api(`/runs/${item.runId}/assessment`, { method: 'POST', body: {} });
  batch = (await api(`/batches/${batchId}`)).data;
  if (split) {
    // One line per scenario, from the call that ran it.
    const scenarios = batch.scenarios || [];
    for (const s of scenarios) console.log(`  ${String(s.verdict).padEnd(13)} ${s.name}${s.runId ? ` · run ${s.runId}` : ''}`);
    const n = (v) => scenarios.filter((s) => s.verdict === v).length;
    const unsure = scenarios.length - n('pass') - n('fail');
    console.log(`testlab: ${n('pass')} passed, ${n('fail')} failed, ${unsure} couldn't check · split run ${batchId}`);
    // A scenario that never got a result (still pending, not called) fails the build. The older
    // TESTLAB_ALLOW_INCONCLUSIVE=1 alone keeps its meaning here: only failed scenarios fail.
    const bad = scenarios.filter((s) => s.verdict !== 'pass' && (legacyAllow ? s.verdict === 'fail' : !RESULTS.includes(s.verdict) || failOn.has(s.verdict)));
    report({ verdict: n('fail') ? 'fail' : unsure ? 'inconclusive' : 'pass', title: `split run ${batchId}`, rows: scenarios.map((s) => ({ verdict: s.verdict, name: s.name, runId: s.runId })) });
    process.exit(bad.length === 0 ? 0 : 1);
  }
  for (const item of batch.items) console.log(`  ${String(item.verdict || item.state).padEnd(13)} ${item.name}${item.runId ? ` · run ${item.runId}` : ''}`);
  console.log(`testlab: ${batch.passed} passed, ${batch.failed} failed, ${batch.inconclusive} couldn't check · batch ${batchId}`);
  const ok = (batch.failed === 0 || !failOn.has('fail')) && (batch.inconclusive === 0 || allowInconclusive);
  report({ verdict: batch.failed ? 'fail' : batch.inconclusive ? 'inconclusive' : 'pass', title: `batch ${batchId}`, rows: batch.items.map((i) => ({ verdict: i.verdict || i.state, name: i.name, runId: i.runId })) });
  process.exit(ok ? 0 : 1);
}

// One key per run: a retry of this request never dials twice.
// Optional: TESTLAB_SCENARIOS=0,2 runs only those scenarios (counting from 0).
const scenarioIndexes = process.env.TESTLAB_SCENARIOS ? process.env.TESTLAB_SCENARIOS.split(',').map(Number) : null;
// Optional: TESTLAB_TEST_RECORD names a test data record (name or id) for this run.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let testRecordId = null;
const recordWanted = String(process.env.TESTLAB_TEST_RECORD || '').trim();
if (recordWanted && UUID.test(recordWanted)) testRecordId = recordWanted;
else if (recordWanted) {
  const found = await api(`/test-data?${new URLSearchParams({ search: recordWanted, limit: '200' })}`);
  if (found.status !== 200) fail(`could not read the test data bank (${found.status}): ${found.data.detail || found.data.title || ''}`);
  const exact = (found.data.items || []).filter((r) => r.name.toLowerCase() === recordWanted.toLowerCase());
  if (exact.length !== 1) fail(`no single test data record is named "${recordWanted}"`);
  testRecordId = exact[0].id;
  console.log(`testlab: using test data record "${exact[0].name}"`);
}
const body = { ...(scenarioIndexes ? { scenarioIndexes } : {}), ...(testRecordId ? { testRecordId } : {}), trigger };
const started = await api(`/plans/${encodeURIComponent(planId)}/runs`, { method: 'POST', body, headers: { 'Idempotency-Key': startKey('run') } });
if (started.status !== 202) fail(`could not start the run (${started.status}): ${started.data.detail || started.data.title || ''}`);
const runId = started.data.id;
console.log(`testlab: started run ${runId}`);
if (!wait) { report({ verdict: 'started', runId, title: `run ${runId}` }); process.exit(0); }

const deadline = Date.now() + maxMinutes * 60000;
let run;
for (;;) {
  if (Date.now() > deadline) fail(`run ${runId} did not finish within ${maxMinutes} minutes`);
  await sleep(pollMs);
  run = (await api(`/runs/${runId}`)).data;
  if (['completed', 'stopped', 'failed'].includes(run.status) && run.evidenceStatus !== 'pending') break;
  console.log(`testlab: ${run.status || 'waiting'}…`);
}
if (run.status !== 'completed') {
  report({ verdict: run.status, runId, title: `run ${runId}` });
  fail(`run ${runId} ended as ${run.status}${run.stopReason ? ` (${run.stopReason})` : ''}`, 1);
}

// Decide outcome checks the run left for review, as Assess with AI does on the run page.
const assessed = await api(`/runs/${runId}/assessment`, { method: 'POST', body: {} });
if (![200, 201].includes(assessed.status)) console.warn(`testlab: Assess with AI was not available (${assessed.status}): ${assessed.data.detail || ''}`);

const read = await api(`/runs/${runId}/results`);
if (read.status !== 200 || !read.data || typeof read.data.assessedVerdict !== 'string') {
  report({ verdict: 'error', runId, title: `run ${runId}` });
  fail(`could not read the results of run ${runId} (${read.status})`);
}
const results = read.data;
for (const s of results.scenarios || []) console.log(`  ${s.assessedVerdict.padEnd(13)} ${s.name}${s.decidedBy === 'ai_assessment' ? ' (AI assessed)' : ''}`);
const { pass = 0, fail: failed = 0, inconclusive = 0 } = results.counts || {};
console.log(`testlab: ${results.assessedVerdict} · ${pass} passed, ${failed} failed, ${inconclusive} couldn't check · run ${runId}`);
report({ verdict: results.assessedVerdict, runId, title: `run ${runId}`, rows: (results.scenarios || []).map((s) => ({ verdict: s.assessedVerdict, name: s.name, runId })) });
process.exit(results.passed || (RESULTS.includes(results.assessedVerdict) && !failOn.has(results.assessedVerdict)) ? 0 : 1);
