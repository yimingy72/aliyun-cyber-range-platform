// Read-only browser checks against existing local R12 fixtures. Never submits business writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, origin, api, login, artifacts } = require('./check-r01-session.cjs');

const batchId = process.env.R12_UI_BATCH_ID;
const recoveryId = process.env.R12_UI_RECOVERY_ID;
const username = process.env.R12_UI_USERNAME;
const password = process.env.R12_UI_PASSWORD;
const syntheticReady = process.env.R12_UI_SYNTHETIC_READY === '1';
if (syntheticReady) assert(recoveryId, 'Synthetic ready state must identify the exact existing recovery task');
const expectedCandidates = process.env.R12_UI_EXPECT_CANDIDATES ? Number(process.env.R12_UI_EXPECT_CANDIDATES) : null;
assert(batchId && username && password, 'Set the local batch id and fixture login through R12_UI_* environment variables');
fs.mkdirSync(artifacts, { recursive: true });

function businessUrl(raw) {
  const url = new URL(raw);
  return [new URL(api).origin, new URL(origin).origin].includes(url.origin) && /^\/admin\/(teaching|identity\/imports)(\/|$)/.test(url.pathname);
}
function requestKind(raw) {
  const url = new URL(raw);
  if (url.origin !== new URL(api).origin) return null;
  const pathname = url.pathname;
  const root = `/admin/teaching/imports/${encodeURIComponent(batchId)}`;
  if (pathname === root) return 'batch';
  if (pathname === `${root}/credential-recoveries`) return 'taskList';
  if (pathname.startsWith(`${root}/credential-recoveries/`)) return 'taskDetail';
  return null;
}
async function tableGeometry(table) {
  return table.evaluate(element => {
    const container = element.closest('[data-slot="table-container"]');
    const rect = container.getBoundingClientRect();
    const actionHeader = element.querySelector('thead [data-column-id="actions"]');
    const headerStart = actionHeader ? actionHeader.getBoundingClientRect().left + parseFloat(getComputedStyle(actionHeader).paddingLeft) : null;
    const controls = [...element.querySelectorAll('tbody [data-column-id="actions"]')].flatMap(cell => {
      const cellRect = cell.getBoundingClientRect();
      return [...cell.querySelectorAll('button')].map((button, index) => {
        const buttonRect = button.getBoundingClientRect();
        return { label: button.innerText, leftInset: buttonRect.left - cellRect.left, rightInset: cellRect.right - buttonRect.right,
          fits: buttonRect.left >= cellRect.left && buttonRect.right <= cellRect.right, headerStartOffset: headerStart === null || index > 0 ? null : buttonRect.left - headerStart };
      });
    });
    return { width: rect.width, height: rect.height, computedMaxHeight: getComputedStyle(container).maxHeight, overflowY: getComputedStyle(container).overflowY, scrollWidth: container.scrollWidth, clientWidth: container.clientWidth,
      bodyOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, controls };
  });
}
async function cancelImpactDialog(page) {
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  const confirm = dialog.getByRole('checkbox');
  const submit = dialog.getByRole('button').last();
  assert(await submit.isDisabled(), 'Impact confirmation must be required');
  await confirm.check();
  assert(await submit.isEnabled(), 'Explicit impact confirmation must enable the authorized action');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  const report = { evidenceMode: syntheticReady ? 'synthetic-ready' : 'real-readonly', syntheticResponses: 0, checks: [], blockedWrites: [], pageErrors: [] };
  try {
    for (const theme of ['cel', 'data-dense']) {
      const { context, page } = await login(browser, username, password, theme);
      page.on('pageerror', failure => report.pageErrors.push(failure.message));
      await page.route('**/*', async route => {
        const request = route.request();
        if (businessUrl(request.url()) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
          report.blockedWrites.push({ method: request.method(), pathname: new URL(request.url()).pathname });
          return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ message: 'Read-only UI verification blocked a business write.' }) });
        }
        if (syntheticReady && request.method() === 'GET' && requestKind(request.url()) === 'taskDetail'
          && new URL(request.url()).pathname.endsWith(`/credential-recoveries/${encodeURIComponent(recoveryId)}`)) {
          const response = await route.fetch();
          assert.equal(response.status(), 200, 'Synthetic ready state must derive from a real authorized task response');
          const body = await response.json();
          assert.equal(body.id, recoveryId); assert.equal(body.items.length, 500, 'Use the existing 500-row recovery task');
          assert(body.items.every(row => row.status === 'completed'), 'Only real completed rows may receive this synthetic delivery state');
          const expiresAt = new Date(Date.now() + 900000).toISOString();
          body.items = body.items.map(row => ({ ...row, credentialAvailable: true, credentialState: 'available', expiresAt }));
          body.summary = { ...body.summary, completed: body.items.length };
          report.syntheticResponses++;
          return route.fulfill({ response, json: body });
        }
        return route.continue();
      });
      for (const width of [1100, 1600]) {
        await page.setViewportSize({ width, height: 1000 });
        const query = new URLSearchParams();
        if (recoveryId) query.set('recoveryId', recoveryId);
        await page.goto(`${origin}/admin/teaching/imports/${encodeURIComponent(batchId)}?${query}`);
        await page.getByRole('heading', { name: '学员导入进度', exact: true }).waitFor();
        const creationTable = page.getByRole('table', { name: '导入逐行结果', exact: true });
        await creationTable.getByRole('checkbox').first().waitFor();
        assert.equal(await page.locator('html').getAttribute('data-platform-theme'), theme);
        const creation = await tableGeometry(creationTable);
        assert(!creation.bodyOverflow, 'A wide table must scroll inside the content instead of widening the page');
        assert(creation.controls.every(control => control.fits && control.rightInset >= 8 && (control.headerStartOffset === null || Math.abs(control.headerStartOffset) <= 2)), 'Creation actions need complete controls and right padding');
        await page.screenshot({ path: path.join(artifacts, `r12-ui-${theme}-${width}-creation.png`) });
        const panel = page.locator('section[aria-label="批次凭据恢复"]');
        const expand = page.getByRole('button', { name: '展开凭据恢复', exact: true });
        if (await expand.count()) await expand.click();
        const candidates = page.getByRole('table', { name: '凭据恢复候选', exact: true });
        await candidates.waitFor();
        await page.getByRole('button', { name: '选择全部可恢复项', exact: true }).waitFor({ state: 'visible' });
        await page.waitForFunction(() => { const button = [...document.querySelectorAll('button')].find(element => element.textContent.trim() === '选择全部可恢复项'); return button && !button.disabled; });
        const eligible = candidates.getByRole('checkbox').filter({ visible: true });
        const eligibleCount = await eligible.evaluateAll(elements => elements.filter(element => !element.disabled).length);
        if (expectedCandidates !== null) assert.equal(await candidates.locator('tbody tr:has([role="checkbox"])').count(), expectedCandidates);
        if (eligibleCount) {
          await page.getByRole('button', { name: '选择全部可恢复项', exact: true }).click();
          assert.equal(await candidates.getByRole('checkbox', { checked: true }).count(), eligibleCount);
          const first = candidates.locator('[role="checkbox"]:not([disabled])').first();
          if (await first.isEnabled()) { await first.uncheck(); await first.check(); }
          await page.getByRole('button', { name: `重新生成所选凭据（${eligibleCount}）`, exact: true }).click();
          assert((await page.getByRole('dialog').innerText()).includes('将替换当前密码并撤销会话'));
          await cancelImpactDialog(page);
        }
        const candidateGeometry = await tableGeometry(candidates);
        assert(parseFloat(candidateGeometry.computedMaxHeight) <= 260 && candidateGeometry.height <= parseFloat(candidateGeometry.computedMaxHeight) + 2, '500 candidates must stay in a bounded table region');
        await panel.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(artifacts, `r12-ui-${theme}-${width}-recovery.png`) });
        const more = page.getByRole('button', { name: '更多凭据恢复操作', exact: true });
        if (await more.count() && await more.isEnabled()) {
          await more.click();
          const menu = page.getByRole('menu');
          await menu.waitFor();
          const box = await menu.boundingBox();
          assert(box && box.x >= 0 && box.x + box.width <= width + 1, 'The recovery menu must stay within the viewport');
          await page.screenshot({ path: path.join(artifacts, `r12-ui-${theme}-${width}-menu.png`) });
          await page.keyboard.press('Escape');
        }
        let readySelectedCount = 0;
        const resultTable = page.getByRole('table', { name: '凭据恢复逐项结果', exact: true });
        if (await resultTable.count()) { const geometry = await tableGeometry(resultTable); assert(parseFloat(geometry.computedMaxHeight) <= 292 && geometry.height <= parseFloat(geometry.computedMaxHeight) + 2, 'Recovery results must stay in their own bounded table region'); }
        const selectReady = page.getByRole('button', { name: '选择已完成可领取项', exact: true });
        if (await selectReady.count() && await selectReady.isEnabled()) {
          await selectReady.click();
          const claim = page.getByRole('button', { name: /^领取新凭据（[1-9][0-9]*）$/ });
          readySelectedCount = Number((await claim.innerText()).match(/（([0-9]+)）/)[1]);
          if (syntheticReady) assert.equal(readySelectedCount, 500, 'Select all ready rows in the current task, including rows beyond the creation page');
          await claim.click();
          const dialog = page.getByRole('dialog', { name: '领取本次新凭据' });
          assert((await dialog.innerText()).includes('领取窗口到期'));
          assert(await dialog.getByRole('button', { name: `确认领取 ${readySelectedCount} 人新凭据`, exact: true }).isVisible());
          await dialog.getByRole('button', { name: '取消', exact: true }).click();
        }
        const counts = { batch: 0, taskList: 0, taskDetail: 0 };
        const taskPaths = new Set();
        const countRequest = request => {
          if (request.method() !== 'GET') return;
          const kind = requestKind(request.url());
          if (kind) counts[kind]++;
          if (kind === 'taskDetail') taskPaths.add(new URL(request.url()).pathname);
        };
        page.on('request', countRequest);
        await page.waitForTimeout(3500);
        page.off('request', countRequest);
        assert(counts.taskList <= counts.batch + 1 && counts.taskDetail <= counts.taskList + 1, 'One batch pulse may read at most one selected task detail');
        assert(taskPaths.size <= 1, 'Polling must keep one selected task instead of requesting each task detail');
        assert.equal(await page.locator('input[type="password"]:visible').count(), 0, 'The default batch view must not render passwords');
        report.checks.push({ theme, width, eligibleCount, readySelectedCount, creation, candidateGeometry, polling: counts });
      }
      await context.close();
    }
    assert.deepEqual(report.blockedWrites, []);
    assert.deepEqual(report.pageErrors, []);
    fs.writeFileSync(path.join(artifacts, 'r12-ui-readonly-results.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ evidenceMode: report.evidenceMode, checks: report.checks.length, blockedWrites: report.blockedWrites.length, pageErrors: report.pageErrors.length }));
  } finally { await browser.close(); }
})().catch(failure => { console.error(failure.stack); process.exitCode = 1; });
