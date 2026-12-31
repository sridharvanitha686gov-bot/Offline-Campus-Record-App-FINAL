// Run with node tests/browser.cjs. An isolated server never receives Supabase credentials.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const {chromium} = require('playwright');

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'campus-test-'));
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = String(probe.address().port);
  await new Promise(resolve => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const python = process.env.CAMPUS_PYTHON || 'python';
  let server, browser;
  async function start() {
    server = spawn(python, ['-m', 'uvicorn', 'backend.main:app', '--port', port, '--log-level', 'warning'], {
      env: {...process.env, SUPABASE_URL: '', SUPABASE_KEY: '', CAMPUS_DB: path.join(temp, 'test.db')},
      stdio: 'inherit', windowsHide: true
    });
    for (let i = 0; i < 80; i++) {
      if (server.exitCode !== null) throw new Error('Local server failed to start');
      const response = await fetch(base + '/api/health').catch(() => null);
      if (response?.ok) {
        assert.equal((await response.json()).service, 'campus-record');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('Startup timed out');
  }
  async function stop() {
    if (!server || server.exitCode !== null || server.killed) return;
    const exit = once(server, 'exit');
    server.kill();
    await exit;
  }
  try {
    await start();
    browser = await chromium.launch({channel: process.env.CHROME_CHANNEL || undefined});
    const context = await browser.newContext({viewport: {width: 1360, height: 920}});
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', e => { console.error(e.message); errors.push(e.message); });
    async function check(selector, value) {
      await page.waitForFunction(([s, v]) => document.querySelector(s)?.textContent.includes(v), [selector, value]);
    }
    async function fill(name, status) {
      if (!await page.locator('#editor').isVisible()) await page.click('#add');
      await page.fill('#student', name);
      await page.check('[value="' + status + '"][type="radio"]');
      await page.fill('#group', 'CS 1');
      await page.fill('#subject', 'Architecture');
      await page.click('#save');
    }
    async function screenshot(name) {
      if (process.env.CAMPUS_SCREENSHOTS) {
        await fs.mkdir('test-results', {recursive: true});
        await page.screenshot({path: 'test-results/' + name + '.png', fullPage: true});
      }
    }
    const credentials={username:'admin_test',password:'example-secret-832'};
    async function signIn(tab) {
      await tab.fill('#username', credentials.username);
      await tab.fill('#password', credentials.password);
      if (await tab.isVisible('#repeat')) await tab.fill('#repeat', credentials.password);
      await tab.click('#sign-in');
      await tab.waitForSelector('#profile');
    }
    await page.goto(base+'/app');
    await check('#login-title', 'Create your administrator');
    await screenshot('setup');
    await page.click('#show-password');
    assert.equal(await page.getAttribute('#password','type'),'text');
    await page.click('#show-password');
    await signIn(page);
    assert.equal((await (await context.request.get(base+'/api/status')).json()).sync_configured,false);
    await check('#state', 'No attendance records');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await page.click('#add');
    await screenshot('editor');
    await page.fill('#notes', '=1+1, "demo"');
    await fill('Riya Sen', 'Present');
    await check('#toast', 'SQLite');
    await fill('RIYA SEN', 'Absent');
    await check('#feedback', 'already exists');
    await fill('Sam Park', 'Absent');
    await check('#Pending', '2');
    await page.click('[aria-label="Edit Sam Park"]');
    await page.check('input[value="Late"]');
    await page.click('#save');
    await check('#Late', '1');
    await page.fill('#search', 'demo');
    await check('#matches', '1 of 2');
    const download = page.waitForEvent('download');
    await page.click('#export');
    const csv = await fs.readFile(await (await download).path(), 'utf8');
    assert.ok(csv.includes("'=1+1") && csv.includes('""demo""') && !csv.includes('Sam Park'));
    await page.selectOption('#attendance', 'Absent');
    await check('#state', 'No matches');
    await page.click('#clear');
    await page.fill('#day', '2000-01-01');
    await check('#state', 'No matches');
    await page.click('#clear');
    await page.selectOption('#filter', 'Synced');
    await check('#state', 'No matches');
    await page.click('#clear');
    await page.click('[data-status="Present"]');
    await check('#matches', '1 of 2');
    await page.click('#clear');
    await page.click('[data-sort="student"]');
    assert.equal(await page.locator('.person strong').first().innerText(), 'Riya Sen');
    await page.locator('.person').first().click();
    await check('#record-fields', 'demo');
    await page.click('#done');
    await page.click('nav a[href="#reports"]');
    await check('#title', 'Reports');
    await page.click('#chart button');
    await check('#title', 'Attendance');
    assert.ok(await page.inputValue('#day'));
    await page.click('#clear');
    await page.click('nav a[href="#storage"]');
    await check('#saved', '2');
    await page.click('[data-sync="Pending"]');
    await check('#title', 'Attendance');
    assert.equal(await page.inputValue('#filter'), 'Pending');
    await page.click('#clear');
    await page.click('#theme');
    assert.equal(await page.getAttribute('#theme', 'aria-pressed'), 'true');
    await screenshot('dark');
    await page.reload();
    await check('#total', '2');
    assert.equal(await page.getAttribute('#theme', 'aria-pressed'), 'true');
    await page.click('#theme');
    await screenshot('desktop');
    console.log('PASS sorting, details, summary cards, daily reports, storage links and persistent theme');
    console.log('PASS save, edit, duplicates, search, date/status/sync filters, CSV');
    await stop();
    await context.setOffline(true);
    await page.reload();
    await check('#local', 'Browser only');
    await check('#records', 'Riya Sen');
    await fill('Kai Thomas', 'Absent');
    await check('#toast', 'Queued');
    await page.reload();
    await check('#records', 'Kai Thomas');
    await page.setViewportSize({width: 375, height: 812});
    await screenshot('mobile');
    await page.click('#toggle-filters');
    await page.selectOption('#attendance', 'Absent');
    await check('#matches', '1 of 3');
    await page.click('#clear');
    for (const width of [320, 375, 600, 680, 741, 800, 851, 921, 981, 1120, 1360]) {
      await page.setViewportSize({width, height: 850});
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overflow at ' + width);
    }
    console.log('PASS server stopped, offline shell reload, queued entry persisted, mobile layouts');
    await start();
    await context.setOffline(false);
    await check('#local', 'SQLite ready');
    await check('#total', '3');
    await page.click('#sync');
    await page.reload();
    await check('#total', '3');
    assert.equal((await (await context.request.get(base + '/api/attendance')).json()).length, 3);
    await page.click('[aria-label="Delete Kai Thomas"]');
    await page.click('#remove');
    await check('#total', '2');
    await check('#notice', 'deletion pending');
    assert.deepEqual(errors, []);
    console.log('PASS reconnect, replay exactly once, deletion');
    for (let i = 0; i < 12; i++) {
      const result = await context.request.post(base + '/api/attendance', {
        data: {student: 'Student ' + (i + 1), date: '2025-02-0' + (1 + i % 5),
          group_name: i % 2 ? 'CS 1' : 'CS 2', subject: 'Literature', status: i % 3 ? 'Present' : 'Absent'}
      });
      assert.equal(result.status(), 201);
    }
    await page.reload();
    await check('#total', '14');
    await page.click('#today-filter');
    await check('#matches','2 of 14');
    await page.click('#today-filter');
    await page.click('#next');
    await check('#range', '11â€“14 of 14');
    assert.equal(await page.locator('#records tr').count(), 4);
    await page.selectOption('#class-filter', 'CS 2');
    await check('#matches', '6 of 14');
    await page.click('#clear');
    await screenshot('register');
    await page.click('nav a[href="#reports"]');
    await screenshot('reports');
    await page.click('nav a[href="#storage"]');
    await page.waitForSelector('#backups .data-line',{state:'attached'});
    await screenshot('storage');
    console.log('PASS pagination and class filter');
    // Use a fresh, simulated cloud response to test the linked status and dashboard graphics.
    const preview = await browser.newPage({viewport: {width: 1360, height: 925}});
    const fixture = [
      ['Asha Iyer', 'CS 2A', 'Data Structures', 'Present'],
      ['Arjun Nair', 'BSc Maths', 'Calculus', 'Present'],
      ['Ishita Roy', 'CS 2A', 'Data Structures', 'Absent'],
      ['Kiran Das', 'BCA 1B', 'Web Technology', 'Present'],
      ['Nila Thomas', 'CS 2A', 'Data Structures', 'Late'],
      ['Omar Hassan', 'BSc Maths', 'Calculus', 'Present'],
      ['Dev Sharma', 'BCA 1B', 'Web Technology', 'Present'],
      ['Riya Mehta', 'CS 2A', 'Data Structures', 'Present']
    ].map(([student, group_name, subject, status], i) => ({
      id: 'example-' + i, student, group_name, subject, status, date: '2026-12-29',
      created_at: new Date(Date.now() - i * 60000).toISOString(), sync_status: 'Synced'
    }));
    await preview.route('**/api/attendance', route => route.fulfill({json:fixture}));
    await preview.route('**/api/status', route => route.fulfill({json:{
      sync_configured:true, online:true, last_synced:new Date().toISOString()
    }}));
    await preview.context().request.post(base+'/api/auth/login',{data:credentials});
    await preview.goto(base+'/app');
    await preview.getByText('Cloud online', {exact:true}).waitFor();
    await preview.locator('#records tr').first().waitFor();
    assert.equal(await preview.locator('.Present .ring').textContent(), '75%');
    assert.equal(await preview.locator('.Absent .ring').textContent(), '12.5%');
    await preview.evaluate(() => document.fonts.ready.then(() => true));
    if (process.env.CAMPUS_SCREENSHOTS) {
      await preview.screenshot({path:'test-results/preview.png'});
      await preview.setViewportSize({width: 390, height: 844});
      await preview.screenshot({path:'test-results/phone.png'});
      await preview.setViewportSize({width: 900, height: 860});
      await preview.screenshot({path:'test-results/tablet.png'});
    }
    const simulated = {
      sync_configured:true,online:true,project:'abcdefghijklmnopqrst',conflict_count:1,extra_copies:2,
      error:'Conflicting entries need review in Storage.'
    };
    const issue = {
      id:'review-test',kind:'diverged',message:'Different marks',
      local:fixture[0],remote:{...fixture[0],status:'Late'}
    };
    let decided;
    await preview.route('**/api/status', route=>route.fulfill({json:simulated}));
    await preview.route('**/api/admin/storage',route=>route.fulfill({json:{
      bin:[],backups:[],conflicts:decided?[]:[issue],recovery:{count:8,checked:new Date().toISOString()}
    }}));
    await preview.route('**/api/admin/conflicts/review-test',route=>{
      decided=route.request().postDataJSON();
      simulated.conflict_count=0;
      simulated.error=null;
      return route.fulfill({json:{resolved:true}});
    });
    await preview.route('**/api/sync/history',route=>route.fulfill({json:['Success','Failed'].map(result=>({
      at:new Date().toISOString(),result,detail:result==='Failed'?'Offline':'Completed',uploaded:1,received:3
    }))}));
    await preview.reload();
    await preview.click('#open-issues');
    await preview.locator('#conflict-list strong').waitFor();
    await preview.click('#migration');
    assert.ok((await preview.innerText('#late-sql')).includes("'Late'"));
    assert.equal(await preview.getAttribute('#editor-url','href'),'https://supabase.com/dashboard/project/'+simulated.project+'/sql/new');
    await preview.click('#migration');
    await preview.selectOption('#history-filter','Failed');
    assert.equal(await preview.locator('#history .data-line').count(),1);
    assert.ok((await preview.innerText('#history')).includes('Offline'));
    preview.once('dialog',d=>d.accept());
    await preview.getByRole('button',{name:'Use cloud version'}).click();
    await preview.locator('#conflict-list strong').waitFor({state:'detached'});
    assert.equal(decided.choice,'cloud');
    await preview.close();
    console.log('PASS simulated cloud conflict action, sync history and project SQL link');
    await page.click('nav a[href="#students"]');
    for (const [id,name] of [['ZX01','Asha Iyer'],['ZX02','Rina Das']]) {
      await page.click('#new-student');
      await page.fill('#student-id',id);
      await page.fill('#student-name',name);
      await page.fill('#student-group','Lab');
      await page.click('#student-form .actions button:last-child');
      await check('#roster',name);
    }
    await page.click('#roster button[aria-label="Edit Rina Das"]');
    await page.selectOption('#student-active','0');
    await page.click('#student-form .actions button:last-child');
    await check('#roster-count','1 student');
    await page.selectOption('#roster-state','archived');
    await check('#roster','Rina Das');
    await page.click('#roster button[aria-label="Edit Rina Das"]');
    await page.selectOption('#student-active','1');
    await page.click('#student-form .actions button:last-child');
    await check('#roster-count','0 students');
    await page.selectOption('#roster-state','active');
    await page.selectOption('#roster-class','Lab');
    await check('#roster-count','2 students');
    await page.fill('#roster-query','ZX01');
    await check('#roster-count','1 student');
    await page.fill('#roster-query','');
    await page.click('#bulk');
    await page.fill('#bulk-subject','Algebra');
    await page.click('#mark-present');
    await page.selectOption('#bulk-rows select[data-student="ZX02"]','Absent');
    await screenshot('class');
    await page.click('#bulk-save');
    await check('#total','16');
    await screenshot('directory');
    await page.locator('#roster .record-link').first().click();
    await check('#matches','1 of 16');
    await page.click('#clear');
    await page.click('#bulk');
    await page.fill('#bulk-subject','Algebra');
    await check('#bulk-count','0 unmarked');
    assert.ok(await page.isDisabled('#bulk-save'));
    await page.click('#bulk-form [data-close]');
    await page.click('nav a[href="#reports"]');
    await page.selectOption('#report-class','Lab');
    await check('#risk','1 below 75%');
    assert.equal(await page.textContent('#total'),'2');
    assert.equal(await page.locator('#chart button').count(),1);
    await page.click('[data-status="Absent"]');
    await check('#matches','1 of 16');
    await check('#records','Rina Das');
    await page.click('#clear');
    await page.click('nav a[href="#reports"]');
    await check('#rates','100%');
    const reportPeriod=await page.inputValue('#report-month');
    await page.click('#prev-month');
    await check('#month-count','0 records');
    assert.ok(await page.isDisabled('#pdf'));
    await page.click('#next-month');
    assert.equal(await page.inputValue('#report-month'),reportPeriod);
    await screenshot('month');
    for (const route of ['reports','students','storage','recovery','account','reports']) {
      await page.click(route==='account'?'#profile':'nav a[href="#'+route+'"]');
      await page.waitForFunction(route=>location.hash==='#'+route,route);
      for (const width of [320,375,768,1024]) {
        await page.setViewportSize({width,height:850});
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),route+' overflow at '+width);
      }
    }
    await page.setViewportSize({width:1360,height:920});
    await page.click('#risk');
    assert.equal(await page.locator('#rates .data-line').count(),1);
    await check('#rates','Rina Das');
    console.log('PASS student registration, batch attendance, duplicate prevention, percentage and alerts');
    await context.setOffline(true);
    await page.reload();
    await check('#local','Browser only');
    await page.selectOption('#report-class','Lab');
    await check('#month-count','2 records');
    await fs.mkdir('test-results',{recursive:true});
    for (const [id,ext,signature] of [['pdf','pdf','%PDF'],['excel','xlsx','PK']]) {
      const ready=page.waitForEvent('download',{timeout:15000});
      await page.click('#'+id);
      const destination=path.join('test-results','report.'+ext);
      await (await ready).saveAs(destination);
      assert.equal((await fs.readFile(destination)).subarray(0,signature.length).toString(),signature);
    }
    await page.click('#calendar button:not([disabled])');
    await check('#matches','2 of 16');
    await page.click('#bulk');
    await page.fill('#bulk-subject','Geometry');
    await page.click('#mark-present');
    await page.selectOption('#bulk-rows select[data-student="ZX01"]','Late');
    await page.click('#bulk-save');
    await check('#total','18');
    await page.reload();
    await check('#total','18');
    await context.setOffline(false);
    await check('#local','SQLite ready');
    await check('#total','18');
    const replayed = (await (await context.request.get(base+'/api/attendance')).json()).filter(r=>r.subject==='Geometry');
    assert.equal(replayed.length,2);
    assert.equal(replayed.find(r=>r.student==='ZX01').status,'Late');
    console.log('PASS offline PDF, Excel, calendar drilldown and batch replay with Late');
    await page.click('#profile');
    await page.click('#add-user');
    await page.fill('#new-username','faculty_test');
    await page.fill('#new-password',credentials.password);
    await page.selectOption('#new-role','faculty');
    await page.click('#user-form .actions button:last-child');
    await check('#accounts','faculty_test');
    await screenshot('account');
    page.once('dialog',d=>d.accept());
    await page.locator('#accounts button').first().click();
    await check('#accounts','Disabled');
    page.once('dialog',d=>d.accept());
    await page.locator('#accounts button').first().click();
    await page.getByRole('button',{name:'Disable',exact:true}).waitFor();
    await page.click('nav a[href="#recovery"]');
    await page.click('#verify-db');
    await check('#toast','integrity check passed');
    await screenshot('recovery');
    await page.setViewportSize({width:375,height:812});
    await screenshot('recovery-mobile');
    await page.setViewportSize({width:1360,height:920});
    await page.click('details summary');
    await page.click('details summary');
    await page.click('#make-backup');
    await check('#backups','manual-');
    await page.fill('#bin-search','missing');
    await check('#bin','No matching');
    await page.fill('#bin-search','Kai');
    await page.click('#bin button');
    await check('#total','19');
    const manual = page.locator('#backups .data-line').filter({hasText:'manual-'}).locator('button').first();
    await manual.click();
    await check('#snapshot-count','18 in backup');
    page.once('dialog',d=>d.accept());
    await page.click('#restore-backup');
    await check('#notice','paused');
    await check('#total','18');
    await page.click('nav a[href="#storage"]');
    page.once('dialog',d=>d.accept());
    await page.click('#resume');
    await page.waitForSelector('#resume',{state:'hidden'});
    await page.click('nav a[href="#overview"]');
    await page.locator('[aria-label="Delete ZX01"]').first().click();
    await page.click('#remove');
    await check('#total','17');
    await page.click('nav a[href="#recovery"]');
    await manual.click();
    await check('#snapshot-count','1 missing');
    await page.fill('#backup-search','ZX01');
    await screenshot('retrieve');
    page.once('dialog',d=>d.accept());
    await page.click('#snapshot-records button');
    await check('#total','18');
    await check('#notice','paused');
    const dbDownload=page.waitForEvent('download');
    page.once('dialog',d=>d.accept());
    await page.click('#download-db');
    const copy=await fs.readFile(await (await dbDownload).path());
    assert.equal(copy.subarray(0,15).toString(),'SQLite format 3');
    await page.click('nav a[href="#storage"]');
    page.once('dialog',d=>d.accept());
    await page.click('#resume');
    await page.waitForSelector('#resume',{state:'hidden'});
    console.log('PASS preview, retrieve one missing row, offline recovery download, database check');
    await page.click('#profile');
    await page.click('#logout');
    await page.waitForURL(base+'/app');
    await check('#login-title','Welcome back');
    credentials.username='faculty_test';
    await signIn(page);
    await check('#total','18');
    await page.click('nav a[href="#students"]');
    assert.equal(await page.isVisible('#new-student'),false);
    assert.equal(await page.isVisible('nav a[href="#recovery"]'),false);
    assert.equal((await context.request.get(base+'/api/admin/storage')).status(),403);
    assert.deepEqual(errors,[]);
    console.log('PASS manual backup, recycle bin, restore with pause, sign out and faculty permissions');
    const blocked = await browser.newPage();
    blocked.setDefaultTimeout(7000);
    await blocked.addInitScript(() => Object.defineProperty(window, 'localStorage', {
      get() {throw new DOMException('Denied', 'SecurityError');}
    }));
    await blocked.context().request.post(base+'/api/auth/login',{data:credentials});
    await blocked.goto(base+'/app');
    await blocked.getByText('Riya Sen', {exact: true}).waitFor();
    await blocked.click('#add');
    await blocked.fill('#student', 'Browser storage denied');
    await blocked.check('input[value="Present"]');
    await blocked.click('#save');
    await blocked.getByText('Attendance saved to SQLite.').waitFor();
    await stop();
    await blocked.click('#add');
    await blocked.fill('#student', 'Must retain form');
    await blocked.check('input[value="Absent"]');
    await blocked.click('#save');
    await blocked.getByText(/Save not confirmed/).waitFor();
    assert.equal(await blocked.inputValue('#student'), 'Must retain form');
    console.log('PASS storage denied, local saves still work, failed offline save keeps form');
  } finally {
    await browser?.close();
    await stop();
    await fs.rm(temp, {recursive: true, force: true});
  }
}
main().catch(error => {console.error(error); process.exitCode = 1;});
