// All accounts and rosters belong to this local register.
const api = attendanceService.request;
let user = null, roster = [], setup = false, syncHistory = [];
const studentIndex = new Map();
const sessionKey = 'campus.tab.account';
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('campus-account') : null;
const isAdmin = () => user?.role === 'admin';
const studentFor = value => studentIndex.get(value.trim().toLowerCase());
function studentLabel(value) {
  const s = studentFor(value);
  return s ? s.name + ' · ' + s.student_id : value;
}
function localDay() {
  const today = new Date();
  return new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().slice(0,10);
}
function element(tag, text, style) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (style) node.className = style;
  return node;
}
function action(label, run) {
  const button = element('button', label, 'link');
  button.type = 'button';
  button.onclick = async () => {
    button.disabled = true;
    try { await run(); } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  };
  return button;
}
function line(title, detail, ...actions) {
  const node = element('div', undefined, 'data-line');
  const content = element('div');
  content.append(element('strong', title), element('p', detail, 'subtle'));
  node.append(content, ...actions);
  return node;
}
function fillList(id, items, empty) {
  $(id).replaceChildren(...(items.length ? items : [element('p',empty,'quiet')]));
}
function revealPassword(visible) {
  $('password').type = visible ? 'text' : 'password';
  $('show-password').setAttribute('aria-pressed',String(visible));
  $('show-password').setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
  $('show-password').querySelector('use').setAttribute('href',visible ? '#i-hide' : '#i-eye');
}
$('show-password').onclick = () => revealPassword($('password').type === 'password');
function setLogin(first, message = '') {
  revealPassword(false);
  setup = first;
  $('login-title').textContent = first ? 'Create your administrator' : 'Welcome back';
  $('login-info').textContent = first ? 'Set up a local account to manage this register. Use 3–40 letters, numbers, dots, dashes or underscores for the username.' : 'Sign in to the attendance register on this device.';
  $('sign-in').textContent = first ? 'Create administrator' : 'Sign in';
  $('password').autocomplete = first ? 'new-password' : 'current-password';
  $('repeat-label').hidden = !first;
  $('repeat').required = first;
  $('login-error').textContent = message;
  $('sign-in').disabled = false;
}
function endSession() {
  clearTimeout(timer);
  document.body.classList.add('locked');
  document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
  user = null;
  previousAdmin = '';
  managementVersion++;
  for (const id of ['accounts','history','bin','backups','conflict-list','records','roster','rates','student-list']) $(id).replaceChildren();
  roster = [];
  studentIndex.clear();
  syncHistory = [];
  deletedRows = [];
  rows = [];
  visible = [];
  status = null;
  attendanceService.clearCache();
  try { sessionStorage.removeItem(sessionKey); } catch {}
  setLogin(false, 'Sign in to continue.');
}
window.addEventListener('session-ended', endSession);
if (channel) channel.onmessage = () => { endSession(); location.reload(); };

async function beginSession(account) {
  user = account;
  attendanceService.activate(user);
  try { sessionStorage.setItem(sessionKey, JSON.stringify(account)); } catch {}
  document.body.classList.toggle('faculty', !isAdmin());
  const role = isAdmin() ? 'Administrator' : 'Faculty';
  $('initials').textContent = $('user-avatar').textContent = user.username.slice(0,2).toUpperCase();
  $('profile-name').textContent = user.username;
  $('profile-role').textContent = $('account-role').textContent = role;
  $('profile').setAttribute('aria-label','My account, ' + user.username);
  $('profile').title = user.username + ' · ' + user.role;
  $('account-info').textContent = user.username;
  $('login-form').reset();
  revealPassword(false);
  navigate();
  await refresh();
  if (user) document.body.classList.remove('locked');
}

async function bootstrap() {
  $('retry-login').hidden = true;
  try {
    let state = await api('auth/state');
    if (state.user) return beginSession(state.user);
    setLogin(state.setup);
  } catch {
    let cached;
    try { cached = JSON.parse(sessionStorage.getItem(sessionKey)); } catch {}
    if (cached && cached.expires * 1000 > Date.now()) return beginSession(cached);
    $('login-info').textContent = 'Start the local Campus Record server to sign in. Internet access is optional.';
    $('retry-login').hidden = false;
  }
}
$('retry-login').onclick = bootstrap;
$('login-form').onsubmit = async event => {
  event.preventDefault();
  if (setup && $('password').value !== $('repeat').value) {
    $('login-error').textContent = 'The passwords do not match.';
    return;
  }
  $('sign-in').disabled = true;
  try {
    const account = await api('auth/' + (setup ? 'setup' : 'login'), 'POST', {
      username:$('username').value.trim(), password:$('password').value
    });
    channel?.postMessage('account-changed');
    await beginSession(account);
  } catch (error) {
    if (setup && error.status === 409) setLogin(false);
    $('login-error').textContent = error.status ? error.message : 'Local service unavailable. Start Campus Record.';
  } finally { $('sign-in').disabled = false; }
};
$('logout').onclick = async () => {
  try {
    await api('auth/logout', 'POST');
    endSession();
    channel?.postMessage('signed-out');
    location.replace(location.pathname);
  } catch { toast('Reconnect to the local server to sign out.', true); }
};

function renderWorkspace() {
  if (!user) return;
  $('new-student').disabled = !status;
  $('add-user').disabled = !status;
  $('student-list').replaceChildren(...roster.filter(s => s.active).map(s => new Option(s.name,s.student_id)));
  if (view === 'students') renderRoster();
  if (view === 'reports') renderMonth();
  if (['storage','account','recovery'].includes(view)) fetchManagement();
}
$('student').onchange = () => {
  const match = studentFor($('student').value);
  if (match?.active && !$('group').value) $('group').value = match.group_name;
};
function populateClasses(select, names) {
  const choice = select.value;
  const options = [...new Set(names.filter(Boolean))].sort(collator.compare);
  select.replaceChildren(new Option('All classes',''), ...options.map(group => new Option(group,group)));
  if (options.includes(choice)) select.value = choice;
}

function renderRoster() {
  const query = $('roster-query').value.trim().toLowerCase();
  const active = $('roster-state').value === 'active';
  const members = roster.filter(s => Boolean(s.active) === active);
  populateClasses($('roster-class'), members.map(s => s.group_name));
  const group = $('roster-class').value;
  const visible = members.filter(s => (!group || s.group_name===group) &&
    [s.name,s.student_id,s.group_name].some(value => value.toLowerCase().includes(query)));
  $('roster-count').textContent = visible.length + (visible.length === 1 ? ' student' : ' students');
  $('roster-head').hidden = !visible.length;
  const byId = new Map();
  for (const row of rows) {
    const key = row.student.toLowerCase();
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(row);
  }
  const items = visible.map(s => {
    const attended = byId.get(s.student_id.toLowerCase()) || [];
    const percent = attendanceRate(attended);
    const item = element('div',undefined,'directory-row');
    const person = element('div',undefined,'identity');
    const avatar = element('span',undefined,'avatar');
    setAvatar(avatar,s.name);
    person.append(avatar,element('strong',s.name));
    const rate = element('div',undefined,'rate-cell');
    if (attended.length) {
      rate.append(rateBar(percent));
    } else {
      rate.append(element('span','No records','subtle'));
    }
    const count = attended.length ? action(String(attended.length), () => {
      showRecords('search', s.student_id);
      studentFilter = s.student_id.toLowerCase();
    }) : element('span','0');
    count.classList.add('record-link');
    count.title='Attendance records for ' + s.name;
    count.setAttribute('aria-label', count.title + ' (' + attended.length + ')');
    item.append(person,element('span',s.student_id,'student-code'),element('span',s.group_name,'student-class'),count,rate);
    if (isAdmin()) {
      const edit = action('Edit', () => openStudent(s));
      edit.setAttribute('aria-label','Edit ' + s.name);
      edit.disabled = !status;
      item.append(edit);
    }
    return item;
  });
  fillList('roster',items,roster.length ? 'No students match these filters.' :
    'No students registered. An administrator can add students to start marking classes.');
}
$('roster-query').oninput = $('roster-state').onchange = $('roster-class').onchange = renderRoster;
function openStudent(s) {
  $('student-id').readOnly = Boolean(s);
  $('student-title').textContent = s ? 'Edit student' : 'Register student';
  $('student-id').value = s?.student_id || '';
  $('student-name').value = s?.name || '';
  $('student-group').value = s?.group_name || '';
  $('student-active').value = String(s?.active ?? 1);
  $('student-active-label').hidden = !s;
  $('student-form').querySelector('.form-error').textContent = '';
  $('student-editor').showModal();
}
$('new-student').onclick = () => openStudent();
function submitDialog(id, callback) {
  const form = $(id);
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = event.submitter;
    if (submit) submit.disabled = true;
    try {
      const message = await callback();
      form.closest('dialog').close();
      await refresh();
      toast(message);
    } catch (error) { form.querySelector('.form-error').textContent = error.message; }
    finally { if (submit) submit.disabled = false; }
  };
}
document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => button.closest('dialog').close();
});
submitDialog('student-form', async () => {
  await api('students', $('student-id').readOnly ? 'PUT' : 'POST', {
    student_id:$('student-id').value.trim(), name:$('student-name').value.trim(),
    group_name:$('student-group').value.trim(), active:$('student-active').value === '1'
  });
  return 'Student saved locally.';
});
$('add-user').onclick = () => {
  $('user-form').reset();
  $('user-form').querySelector('.form-error').textContent = '';
  $('user-editor').showModal();
};
submitDialog('user-form',async () => {
  await api('auth/users','POST',{username:$('new-username').value.trim(),
    password:$('new-password').value, role:$('new-role').value});
  $('user-form').reset();
  return 'Account created.';
});

function classList() {
  return [...new Set(roster.filter(s => s.active).map(s => s.group_name))].sort(collator.compare);
}
$('bulk').onclick = () => {
  $('bulk-form').reset();
  $('bulk-rows').replaceChildren();
  $('bulk-form').querySelector('.form-error').textContent = '';
  $('bulk-date').value = $('day').value || localDay();
  const classes = classList();
  if (!classes.length) {
    location.hash = 'students';
    toast('Register at least one student before marking a class.');
    return;
  }
  $('bulk-class').replaceChildren(...classes.map(name => new Option(name,name)));
  if (classes.includes($('class-filter').value)) $('bulk-class').value = $('class-filter').value;
  renderBulk();
  $('class-editor').showModal();
};
function renderBulk() {
  const group = $('bulk-class').value, date = $('bulk-date').value;
  const subject = $('bulk-subject').value.trim().toLowerCase();
  const members = roster.filter(s => s.active && s.group_name === group);
  const marked = new Set(rows.filter(r => r.date===date && r.group_name.toLowerCase()===group.toLowerCase() &&
      r.subject.toLowerCase()===subject).map(r => r.student.toLowerCase()));
  const previous = new Map([...$('bulk-rows').querySelectorAll('select')].map(el => [el.dataset.student,el.value]));
  const items = members.map(s => {
    const row = line(s.name,s.student_id);
    if (marked.has(s.student_id.toLowerCase())) {
      row.append(element('span','Already marked','subtle'));
    } else {
      const select = element('select');
      select.dataset.student = s.student_id;
      select.setAttribute('aria-label','Status for ' + s.name);
      select.required = true;
      select.add(new Option('Choose status',''));
      categories.forEach(status => select.add(new Option(status,status)));
      select.value = previous.get(s.student_id) || '';
      row.append(select);
    }
    return row;
  });
  $('bulk-rows').replaceChildren(...items);
  const n = $('bulk-rows').querySelectorAll('select').length;
  $('bulk-count').textContent = n + ' unmarked of ' + members.length;
  $('mark-present').disabled = $('bulk-save').disabled = !n;
}
$('bulk-class').onchange = $('bulk-date').onchange = () => {
  $('bulk-rows').replaceChildren();
  renderBulk();
};
$('bulk-subject').oninput = renderBulk;
$('mark-present').onclick = () => {
  $('bulk-rows').querySelectorAll('select').forEach(select => { select.value = 'Present'; });
};
submitDialog('bulk-form', () => attendanceService.batch([...$('bulk-rows').querySelectorAll('select')].map(select => ({
  student:select.dataset.student, date:$('bulk-date').value, group_name:$('bulk-class').value,
  subject:$('bulk-subject').value.trim(), status:select.value, notes:''
}))));
$('open-issues').onclick = () => { location.hash='storage'; };
$('migration').onclick = () => {
  $('copy-sql').hidden = $('late-sql').hidden = !$('late-sql').hidden;
  $('migration').setAttribute('aria-expanded',String(!$('late-sql').hidden));
  $('migration').textContent = $('late-sql').hidden ? 'Show Late status SQL' : 'Hide SQL';
};
$('copy-sql').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('late-sql').textContent);
    toast('SQL copied.');
  } catch {
    const range = document.createRange();
    range.selectNodeContents($('late-sql'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    toast('SQL selected. Use your device’s Copy command.');
  }
};
async function adminRequest(path, body) {
  const result = await api('admin/' + path, 'POST', body);
  await refresh();
  return result;
}
$('resume').onclick = async () => {
  if (!confirm('Resume synchronization? Restored pending changes, including deletions, will be sent to the configured project.')) return;
  try { await adminRequest('resume'); toast('Sync resumed.'); }
  catch (error) { toast(error.message,true); }
};
$('make-backup').onclick = async () => {
  try { await adminRequest('backup'); toast('SQLite backup created.'); }
  catch (error) { toast(error.message,true); }
};
function versionText(r) {
  if (!r) return 'No record';
  return [r.student, displayDate(r.date),r.group_name,r.subject,r.status,r.notes,r.deleted ? 'Deletion requested' : ''].filter(Boolean).join(' · ');
}
function conflictCard(issue) {
  const card = element('div',undefined,'conflict');
  card.append(element('strong',issue.message),element('p','Local — ' + versionText(issue.local)),
    element('p','Cloud — ' + versionText(issue.remote)));
  const solve = async (choice,subject='') => {
    if (!confirm('Apply this decision and run sync? A safety backup will be kept.')) return;
    await adminRequest('conflicts/' + issue.id,{choice,subject});
    toast('Decision saved. Check sync history for confirmation.');
  };
  if (issue.kind==='duplicate') {
    const input=element('input');
    input.placeholder='Distinct subject for cloud entry';
    input.maxLength=80;
    input.setAttribute('aria-label',input.placeholder);
    card.append(input,action('Keep as separate entry',()=>solve('separate',input.value)));
  } else if (issue.kind !== 'reused') {
    card.append(action(issue.remote ? 'Use local version' : 'Re-upload local',()=>solve('local')),
      action(issue.remote ? 'Use cloud version' : 'Move to recycle bin',()=>solve('cloud')));
  }
  return card;
}

function renderHistory() {
  const result = $('history-filter').value;
  const shown = syncHistory.filter(r => !result || result === r.result);
  fillList('history',shown.map(r => line(new Date(r.at).toLocaleString(),
    r.detail + ' · ' + r.uploaded + ' sent · ' + r.received + ' received',
    element('span',r.result,r.result==='Failed'?'badge Absent':'badge Present'))),
    syncHistory.length ? 'No matching attempts.' : 'No sync attempts yet.');
}
$('history-filter').onchange = renderHistory;

let managementVersion=0, previousAdmin='';
async function fetchManagement() {
  const version = ++managementVersion;
  const page = view;
  try {
    if (page === 'account') {
      if (!status || !isAdmin()) {
        $('accounts').replaceChildren();
        return;
      }
      const accounts = await api('auth/users');
      if (version !== managementVersion || !user || page !== view) return;
      const list = accounts.map(account => {
        const row = line(account.username,account.role === 'admin' ? 'Administrator' : 'Faculty');
        const avatar=element('span',undefined,'avatar');
        setAvatar(avatar,account.username);
        row.prepend(avatar);
        row.append(element('span',account.active ? 'Active' : 'Disabled',account.active ? 'badge Present' : 'badge Absent'));
        if (account.account_id === user.account_id) row.append(element('span','You','subtle'));
        if (account.account_id !== user.account_id) row.append(action(account.active ? 'Disable' : 'Enable',async () => {
          if (!confirm((account.active ? 'Disable ' : 'Enable ') + account.username + '?')) return;
          await api('auth/users/' + account.account_id + '?active=' + !account.active,'PUT');
          await fetchManagement();
        }));
        return row;
      });
      fillList('accounts',list,'No accounts.');
      return;
    }
    const project = status?.project;
    const validProject = /^[a-z0-9]{20}$/.test(project || '');
    $('project-ref').textContent = project || 'Local only';
    $('editor-url').hidden = !validProject;
    if (validProject) $('editor-url').href = 'https://supabase.com/dashboard/project/' + project + '/sql/new';
    $('resume').hidden = !status?.paused;
    $('migration').hidden = !validProject;
    if (!validProject) {
      $('copy-sql').hidden = $('late-sql').hidden = true;
      $('migration').textContent = 'Show Late status SQL';
    }
    $('connection-detail').textContent = !status ? 'Start Campus Record to access backups and sync history.' :
      status.paused ? 'Sync is paused. Review restored entries before resuming.' :
      status.error || (project ? 'Automatic sync runs after changes and every minute.' : 'Cloud sync is not configured.');
    $('copy-info').hidden = !status?.extra_copies;
    $('copy-info').textContent = status?.extra_copies ?
      status.extra_copies + ' extra cloud copies match across all attendance fields. Reports count each entry once. Editing or deleting a grouped entry applies to all its matching copies.' : '';
    for (const id of ['make-backup','verify-db','download-db']) $(id).disabled = !status;
    const queued = rows.filter(r=>r.browser).length;
    $('queued-count').textContent = queued + (queued===1 ? ' record' : ' records');
    $('history-filter').disabled = !status;
    if (!status) {
      syncHistory=[];
      deletedRows=[];
      $('health-result').textContent = 'Local server unavailable';
      $('checked-at').textContent = 'Restart Campus Record to check backups.';
      $('recovery-records').textContent = $('latest-backup').textContent = '—';
      $('recovery-event').hidden = true;
      previousAdmin='';
      for (const id of ['bin','backups','history','conflict-list','bin-count']) $(id).replaceChildren();
      return;
    }
    const [history,management] = await Promise.all([api('sync/history'), isAdmin() ? api('admin/storage') : null]);
    if (version !== managementVersion || !user || page !== view) return;
    syncHistory = history;
    renderHistory();
    if (!management) return;
    showRecovery(management);
    if (JSON.stringify(management)===previousAdmin) return;
    previousAdmin=JSON.stringify(management);
    $('conflict-list').replaceChildren(...management.conflicts.map(conflictCard));
    deletedRows = management.bin;
    showDeleted();
    fillList('backups',management.backups.map(b => line(b.name,
      new Date(b.created*1000).toLocaleString() + ' · ' + Math.ceil(b.bytes/1024) + ' KB',
      action('Review',()=>openBackup(b.name)))), 'No backups available.');
  } catch (error) { if (user) toast(error.message,true); }
}
let deletedRows = [], preview = null;
function showRecovery({recovery,backups}) {
  const date = value=>new Date(value).toLocaleString([], {dateStyle:'medium', timeStyle:'short'});
  $('health-result').textContent = recovery.check_failed ? 'Verification incomplete' :
    recovery.warning ? 'Backup needs attention' : 'Database checked';
  $('checked-at').textContent = recovery.check_failed ? 'Check free space and permissions. Preserve the data folder before restarting.' :
    recovery.warning || 'Last integrity check passed · ' + date(recovery.checked);
  $('recovery-records').textContent = recovery.count + (recovery.count === 1 ? ' saved record' : ' saved records');
  $('latest-backup').textContent = backups.length ? date(backups[0].created*1000) : 'No backup';
  $('recovery-event').hidden = !recovery.recovered_from;
  if (recovery.recovered_from) {
    $('recovery-event').textContent = 'Last restored from ' + recovery.recovered_from + ' on ' +
      date(recovery.recovered_at) + '.' + (recovery.recovery_folder ?
        ' Original files preserved in ' + recovery.recovery_folder + '.' : '');
  }
}
function searchRecords(records,query) {
  const search = query.trim().toLowerCase();
  return records.filter(r => [studentLabel(r.student),r.date,r.group_name,r.subject,r.notes,r.status]
    .some(value=>value?.toLowerCase().includes(search)));
}
function showDeleted() {
  const list=searchRecords(deletedRows,$('bin-search').value);
  $('bin-count').textContent = list.length + (list.length===1?' entry':' entries');
  fillList('bin',list.map(r => line(studentLabel(r.student),[displayDate(r.date),r.group_name,r.subject,r.status].filter(Boolean).join(' · '),
    action('Restore',async () => {
      await adminRequest('undelete/' + r.id);
      toast('Record restored.');
    }))), deletedRows.length?'No matching entries.':'The recycle bin is empty.');
}
$('bin-search').oninput=showDeleted;
$('verify-db').onclick=async () => {
  $('verify-db').disabled=true;
  try { await adminRequest('verify'); toast('SQLite integrity check passed.'); }
  catch (error) {
    $('health-result').textContent='Verification incomplete';
    $('checked-at').textContent=error.message;
    toast(error.message,true);
  } finally { $('verify-db').disabled=!status; }
};
$('download-db').onclick=async () => {
  if (!confirm('This file includes attendance, students and local account data. Store it on a private backup drive. Download now?')) return;
  $('download-db').disabled=true;
  try {
    const response=await fetch('/api/admin/download',{method:'POST',cache:'no-store'});
    if (!response.ok || !response.headers.get('content-type')?.includes('application/octet-stream')) {
      throw new Error('Backup unavailable. Check the local server and your sign-in.');
    }
    const saved=document.createElement('a');
    saved.href=URL.createObjectURL(await response.blob());
    saved.download=response.headers.get('content-disposition')?.match(/manual-[0-9-]+\.db/)?.[0] ||
      'manual-'+Date.now()+'.db';
    saved.click();
    setTimeout(()=>URL.revokeObjectURL(saved.href),5000);
    await refresh();
    toast('Backup created. Check your browser downloads.');
  } catch (error) { toast(error.message,true); }
  finally { $('download-db').disabled=!status; }
};
async function openBackup(name) {
  const result = await api('admin/preview?name='+encodeURIComponent(name));
  if (!user || !isAdmin() || view!=='recovery') return;
  preview=result;
  $('backup-file').textContent = name + ' · Integrity check passed';
  $('backup-search').value = $('preview-error').textContent = '';
  const n=preview.records.filter(r=>r.retrievable).length;
  $('snapshot-count').textContent = preview.records.length + ' in backup · ' + n + ' missing from the register';
  renderPreview();
  $('snapshot').showModal();
}
function renderPreview() {
  const matches=searchRecords(preview.records,$('backup-search').value);
  fillList('snapshot-records',matches.map(r => line(studentLabel(r.student),
    [displayDate(r.date),r.group_name,r.subject,r.status,r.notes].filter(Boolean).join(' · '),
    r.retrievable ? action('Retrieve',()=>recover(r)) : element('span','In register','subtle'))),
    'No matching records in this backup.');
}
$('backup-search').oninput=renderPreview;
$('snapshot').onclose=()=>{
  preview=null;
  $('snapshot-records').replaceChildren();
};
$('restore-backup').onclick=()=>recover();
async function recover(row) {
  const name=preview.name;
  const prompt=row ? 'Retrieve the missing entry for '+studentLabel(row.student)+'?' :
    'Replace attendance and the student directory with '+name+'? Accounts will stay unchanged.';
  if (!confirm(prompt+' A safety copy will be saved and sync will pause.')) return;
  const path=row ? 'retrieve/'+row.id : 'restore';
  $('restore-backup').disabled=true;
  try {
    await adminRequest(path+'?name='+encodeURIComponent(name));
    $('snapshot').close();
    toast(row?'Record retrieved. Review it before resuming sync.':'Backup restored. Review the register before resuming sync.');
  } catch (error) { $('preview-error').textContent=error.message; }
  finally { $('restore-backup').disabled=false; }
}
if (location.protocol !== 'file:') bootstrap();
