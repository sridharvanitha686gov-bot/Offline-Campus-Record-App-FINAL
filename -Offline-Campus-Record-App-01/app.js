const $ = id => document.getElementById(id);
const form = $('entry');
const fields = {student: $('student'), date: $('date'), status: form.elements.status,
  group_name: $('group'), subject: $('subject'), notes: $('notes')};
const filters = [$('search'), $('day'), $('class-filter'), $('attendance'), $('filter')];
const categories = ['Present', 'Absent', 'Late'];
const dateFormat = new Intl.DateTimeFormat('en', {dateStyle: 'medium', timeZone: 'UTC'});
const displayDate = value => dateFormat.format(new Date(value));
const collator = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});
let rows = [], visible = [], status = null, monthFilter = '', studentFilter = '';
let editing = null, checking = null, removing = null;
let timer, toastTimer, shellWarning = '';
let view = 'overview', page = 1, sortKey = 'date', direction = -1;

function setTheme(dark) {
  document.documentElement.classList.toggle('dark', dark);
  $('theme').setAttribute('aria-pressed', String(dark));
  $('theme').querySelector('use').setAttribute('href', dark ? '#i-sun' : '#i-moon');
}
try { setTheme(localStorage.getItem('campus.theme') === 'dark'); } catch { setTheme(false); }
$('theme').onclick = () => {
  const dark = !document.documentElement.classList.contains('dark');
  setTheme(dark);
  try { localStorage.setItem('campus.theme', dark ? 'dark' : 'light'); } catch { /* Session only. */ }
};

function toast(message, error = false) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').classList.toggle('error', error);
  toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 4200);
}

function openEditor(row = null) {
  editing = row;
  form.reset();
  $('feedback').textContent = '';
  if (row) {
    for (const key in fields) fields[key].value = row[key] || '';
  } else {
    const today = new Date();
    fields.date.valueAsNumber = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    if (view === 'overview') {
      if ($('day').value) fields.date.value = $('day').value;
      fields.group_name.value = $('class-filter').value;
    }
  }
  $('form-title').textContent = row ? 'Edit attendance' : 'Add attendance';
  $('save').textContent = row?.extra_copies ? 'Update all ' + (1 + row.extra_copies) + ' cloud copies' :
    row ? 'Save changes' : 'Save attendance';
  $('editor').showModal();
}

function openDetails(row) {
  checking = row;
  $('record-name').textContent = studentLabel(row.student);
  $('record-fields').replaceChildren();
  const values = [
    ['Date', displayDate(row.date)], ['Class / Section', row.group_name], ['Subject', row.subject],
    ['Status', row.status], ['Sync status', row.needs_review ? 'Needs review' : row.sync_status],
    ...(row.extra_copies ? [['Grouped copies', (1 + row.extra_copies) + ' matching Supabase rows']] : []),
    ['Storage', row.browser ? 'Browser queue' : status ? 'Local SQLite database' : 'Cached copy'],
    ['Notes', row.notes]
  ];
  for (const [label, value] of values) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value || '—';
    $('record-fields').append(dt, dd);
  }
  $('edit-details').disabled = row.browser || !status;
  $('details').showModal();
}

function confirmRemoval(row) {
  removing = row;
  $('delete-title').textContent = row.browser ? 'Discard queued entry?' : 'Delete attendance?';
  $('remove').textContent = row.browser ? 'Discard' : 'Delete';
  const label = row.student + ' on ' + displayDate(row.date);
  $('deletion').textContent = row.browser ? 'Discard the browser copy for ' + label + '?' :
    'Move the entry for ' + label + ' to the recycle bin and queue deletion of ' +
    (row.extra_copies ? 'all ' + (1+row.extra_copies) + ' matching copies' : 'this entry') + ' from Supabase?';
  $('confirm').showModal();
}

$('add').onclick = () => openEditor();
$('cancel').onclick = $('close-editor').onclick = () => $('editor').close();
$('done').onclick = $('close-details').onclick = () => $('details').close();
$('edit-details').onclick = () => { $('details').close(); openEditor(checking); };
$('keep').onclick = () => $('confirm').close();
$('remove').onclick = async () => {
  const row = removing;
  $('confirm').close();
  try {
    await attendanceService.remove(row);
    await refresh();
    toast(row.browser ? 'Browser copy discarded.' : 'Attendance deleted locally.');
  } catch (error) {
    toast(error.message, true);
    await refresh();
  }
};

form.oninput = () => { $('feedback').textContent = ''; };
form.onsubmit = async event => {
  event.preventDefault();
  if ($('save').disabled) return;
  const entry = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value.trim()]));
  $('save').disabled = true;
  try {
    const row = await attendanceService.save(entry, editing, rows);
    $('editor').close();
    resetFilters();
    await refresh();
    toast(row.browser ? 'Queued in this browser until the local server returns.' : 'Attendance saved to SQLite.');
  } catch (error) {
    if ($('editor').open) $('feedback').textContent = error.message;
    else toast(error.message, true);
  } finally {
    $('save').disabled = false;
  }
};

function setAvatar(node, name) {
  node.textContent = name.trim().split(/\s+/).slice(0,2).map(word=>Array.from(word)[0]).join('').toUpperCase();
  node.dataset.tone = Array.from(name).reduce((n,c) => n+c.codePointAt(0),0)%6;
}

function tableRow(row) {
  const item = $('row').content.firstElementChild.cloneNode(true);
  const find = selector => item.querySelector(selector);
  item.dataset.id = row.id;
  const member = studentFor(row.student);
  const name = member?.name || row.student;
  setAvatar(find('.avatar'), name);
  find('strong').textContent = name;
  if (member) {
    find('.person-name small').textContent = member.student_id;
    find('.person-name small').hidden = false;
  }
  find('.person').onclick = () => openDetails(row);
  find('.person').title = row.notes || 'View record';
  find('.note').toggleAttribute('hidden', !row.notes);
  find('.day').textContent = displayDate(row.date);
  find('.group').textContent = row.group_name || '—';
  find('.subject').textContent = row.subject || '—';
  find('.group').classList.toggle('blank', !row.group_name);
  find('.subject').classList.toggle('blank', !row.subject);
  find('.problem').textContent = row.problem || '';
  find('.badge').textContent = row.status;
  find('.badge').classList.add(row.status);
  find('.sync-state span').textContent = row.browser ? 'Browser only' : row.needs_review ? 'Needs review' : row.sync_status;
  if (row.needs_review || row.sync_status === 'Pending') {
    find('.sync-state').classList.add('pending');
    find('.sync-state use').setAttribute('href', '#i-clock');
  }
  const edit = find('.edit'), remove = find('.delete');
  edit.title = 'Edit ' + row.student;
  edit.setAttribute('aria-label', edit.title);
  edit.disabled = row.browser || !status;
  edit.onclick = () => openEditor(row);
  remove.title = (row.browser ? 'Discard queued entry for ' : 'Delete ') + row.student;
  remove.setAttribute('aria-label', remove.title);
  remove.hidden = !row.browser && !isAdmin();
  remove.disabled = !row.browser && !status;
  remove.onclick = () => confirmRemoval(row);
  return item;
}

function resetFilters() {
  monthFilter = studentFilter = '';
  filters.forEach(input => { input.value = ''; });
  page = 1;
  renderTable();
}

function renderTable() {
  const query = $('search').value.trim().toLowerCase();
  $('today-filter').setAttribute('aria-pressed',String($('day').value===localDay()));
  const selected = Boolean(monthFilter) || filters.some(input => input.value);
  document.querySelector('.filtered').hidden = !selected;
  document.querySelector('.date-control span').textContent = $('day').value ? displayDate($('day').value) : 'All dates';
  $('toggle-filters').classList.toggle('active', filters.slice(1).some(input => input.value));
  for (const filter of filters.slice(1)) filter.parentNode.classList.toggle('selected', Boolean(filter.value));
  document.querySelectorAll('[data-status]').forEach(card => {
    card.setAttribute('aria-pressed', String(view === 'overview' && Boolean(card.dataset.status) &&
      card.dataset.status === $('attendance').value));
  });
  visible = rows.filter(row =>
    (!monthFilter || row.date.startsWith(monthFilter)) &&
    (!$('day').value || row.date === $('day').value) &&
    (!$('class-filter').value || row.group_name === $('class-filter').value) &&
    (!$('attendance').value || row.status === $('attendance').value) &&
    (!$('filter').value || ($('filter').value === 'review' ? row.needs_review : row.sync_status === $('filter').value)) &&
    (!studentFilter || row.student.toLowerCase() === studentFilter) &&
    [studentLabel(row.student), row.group_name, row.subject, row.notes].some(value => value?.toLowerCase().includes(query)));
  visible.sort((a, b) => direction * collator.compare(a[sortKey] || '', b[sortKey] || ''));
  document.querySelectorAll('[data-sort]').forEach(button => {
    const column = button.parentNode;
    if (button.dataset.sort === sortKey) column.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
    else column.removeAttribute('aria-sort');
  });
  $('export').disabled = !(view === 'overview' ? visible : rows).length;
  $('export').title = view === 'overview' && selected ? 'Export all matching records' : 'Export all records';
  $('record-count').textContent = visible.length;
  $('matches').textContent = visible.length + ' of ' + rows.length + ' records' + (monthFilter ? ' · ' + monthFilter : '');
  $('state').replaceChildren();
  if (!rows.length) {
    const heading = document.createElement('strong');
    heading.textContent = status ? 'No attendance records yet' : 'No cached records';
    $('state').append(heading, status ? 'Use Add attendance to save your first entry.' : 'Reconnect to load the local register.');
  } else if (!visible.length) {
    $('state').textContent = 'No matches. Try another student or clear the filters.';
  }
  const size = Number($('size').value);
  const pages = Math.max(1, Math.ceil(visible.length / size));
  page = Math.max(1, Math.min(page, pages));
  const start = (page - 1) * size;
  const current = visible.slice(start, start + size);
  $('records').replaceChildren(...current.map(tableRow));
  document.querySelector('.pagination').hidden = !visible.length;
  $('range').textContent = (start + 1) + '–' + (start + current.length) + ' of ' + visible.length + ' records';
  $('page').textContent = page + ' / ' + pages;
  $('previous').disabled = page === 1;
  $('next').disabled = page === pages;
}

function showRecords(filter, value) {
  resetFilters();
  $(filter).value = value;
  if (view === 'reports') {
    $('class-filter').value = $('report-class').value;
    if (filter === 'attendance') monthFilter = $('report-month').value;
  }
  if (view !== 'overview') location.hash = 'overview';
  else renderTable();
}
for (const card of document.querySelectorAll('[data-status]')) {
  card.onclick = () => showRecords('attendance',
    view === 'overview' && card.dataset.status === $('attendance').value ? '' : card.dataset.status);
}
for (const button of document.querySelectorAll('[data-sync]')) {
  button.onclick = () => showRecords('filter', button.dataset.sync);
}
for (const button of document.querySelectorAll('[data-sort]')) {
  button.onclick = () => {
    direction = button.dataset.sort === sortKey ? -direction : 1;
    sortKey = button.dataset.sort;
    page = 1;
    renderTable();
  };
}
$('clear').onclick = resetFilters;
$('toggle-filters').onclick = () => {
  const expanded = $('filters').classList.toggle('expanded');
  $('toggle-filters').setAttribute('aria-expanded', String(expanded));
};
const compact = window.matchMedia('(max-width: 740px)');
function setPlaceholder() {
  $('search').placeholder = compact.matches ? 'Search records' : 'Search student, class or subject';
}
compact.addEventListener('change', setPlaceholder);
setPlaceholder();
$('today-filter').onclick = () => {
  monthFilter = '';
  $('day').value = $('day').value === localDay() ? '' : localDay();
  page = 1;
  renderTable();
};
$('day').onclick = () => {
  if (navigator.userActivation?.isActive) $('day').showPicker?.();
};
[...filters, $('size')].forEach(input => {
  input.oninput = () => { if (input === $('day')) monthFilter = ''; if (input === $('search')) studentFilter = ''; page = 1; renderTable(); };
});
function turnPage(amount) {
  page += amount;
  renderTable();
  if ($('register').getBoundingClientRect().top < 0) $('register').scrollIntoView();
}
$('previous').onclick = () => turnPage(-1);
$('next').onclick = () => turnPage(1);

function renderStats(entries = rows) {
  $('stats').setAttribute('aria-label',view === 'reports' ? 'Selected month and class' : 'All attendance records');
  $('total').textContent = entries.length;
  for (const label of categories) {
    const count = entries.filter(row => row.status === label).length;
    const percent = entries.length ? 100 * count / entries.length : 0;
    $(label).textContent = count;
    const ring = $(label).nextElementSibling;
    ring.style.setProperty('--percentage', percent + '%');
    ring.textContent = Number(percent.toFixed(1)) + '%';
    ring.classList.toggle('fractional', ring.textContent.length > 4);
  }
  for (const [key, id] of [['group_name', 'groups'], ['subject', 'subjects']]) {
    const names = [...new Set([...rows, ...roster].map(r => r[key]).filter(Boolean))].sort(collator.compare);
    $(id).replaceChildren(...names.map(name => new Option(name, name)));
    if (id === 'groups') {
      const select = $('class-filter'), last = select.value;
      if (last && !names.includes(last)) names.push(last);
      select.replaceChildren(new Option('All classes', ''), ...names.map(name => new Option(name, name)));
      select.value = last;
    }
  }
}

function renderReports(reportEntries) {
  const dates = [...new Set(reportEntries.map(row => row.date))].sort().slice(-10);
  $('period').textContent = dates.length ? 'Last ' + dates.length + (dates.length === 1 ? ' active date' : ' active dates') : '';
  $('chart').replaceChildren();
  if (!dates.length) $('chart').textContent = 'Save attendance to see your daily breakdown.';
  for (const day of dates.reverse()) {
    const entries = reportEntries.filter(r => r.date === day);
    const bar = document.createElement('button');
    const date = document.createElement('time');
    date.textContent = displayDate(day);
    const segments = document.createElement('span');
    const key = [];
    for (const label of categories) {
      const n = entries.filter(r => r.status === label).length;
      const segment = document.createElement('span');
      segment.className = label;
      segment.style.width = 100 * n / entries.length + '%';
      if (n / entries.length > 0.11) segment.textContent = n;
      key.push(n + ' ' + label);
      segments.append(segment);
    }
    const total = document.createElement('strong');
    total.textContent = entries.length;
    bar.title = key.join(', ');
    bar.setAttribute('aria-label', 'View ' + date.textContent + ' — ' + bar.title);
    bar.append(date, segments, total);
    bar.onclick = () => showRecords('day', day);
    $('chart').append(bar);
  }
}

function renderStorage() {
  const browser = rows.filter(r => r.browser).length;
  const deletions = status?.pending_deletions || 0;
  $('saved').textContent = status ? rows.length - browser : '—';
  $('Synced').textContent = rows.filter(r => r.sync_status === 'Synced').length;
  $('Pending').textContent = rows.filter(r => r.sync_status === 'Pending').length + deletions;
  $('local-info').textContent = status ? 'Active entries in data/attendance.db on this device.' :
    'Showing the last browser snapshot. Start the local server to reconnect.';
  $('last-sync').textContent = status?.last_synced ?
    'Last successful sync ' + new Date(status.last_synced).toLocaleString() :
    status?.sync_configured ? 'Waiting for the first cloud sync.' : 'Cloud sync is unavailable.';
  $('queue-info').textContent = browser + ' in the browser queue. ' +
    (status ? deletions + (deletions === 1 ? ' deletion waiting.' : ' deletions waiting.') : 'Start the server to check pending deletions.');
}

function showStatus(message) {
  const configured = status?.sync_configured;
  $('local').textContent = status ? 'SQLite ready' : 'Browser only';
  let text = 'Checking cloud', kind = '';
  if (!status) { text = 'Browser only'; kind = 'warning'; }
  else if (status.paused) { text = 'Sync paused'; kind = 'warning'; }
  else if (!configured) text = 'Local only';
  else if (status.syncing) text = 'Syncing…';
  else if (status.online === false) { text = 'Cloud offline'; kind = 'warning'; }
  else if (status.error) { text = 'Sync issue'; kind = 'warning'; }
  else if (status.online) { text = 'Cloud online'; kind = 'ready'; }
  $('cloud').textContent = text;
  $('cloud').className = kind;
  const last = status?.last_synced ? new Date(status.last_synced) : null;
  const recent = last?.toDateString() === new Date().toDateString();
  $('summary').textContent = !status ? 'Local server unavailable' :
    !configured ? 'Local SQLite' :
    last ? 'Last synced ' + last.toLocaleString([], recent ? {timeStyle: 'short'} : {dateStyle: 'medium', timeStyle: 'short'}) :
    'Waiting for sync';
  const deletions = status?.pending_deletions;
  $('issue-link').hidden = view === 'storage' || (!status?.conflict_count && !status?.error && !status?.paused);
  const problem = status?.paused ? 'Sync paused after restore. Check your records before resuming.' : status?.error;
  $('cloud-subtitle').textContent = !status ? 'Reconnect local server' :
    status.paused ? 'Review restored data' : !configured ? 'Saved on this device' :
    status.pending_count ? status.pending_count + ' pending' : $('summary').textContent;
  $('sync-alert').hidden = !status?.error && !status?.paused && !status?.conflict_count;
  $('notice').textContent = [message, problem, status?.backup_warning, shellWarning,
    deletions && deletions + (deletions === 1 ? ' deletion pending.' : ' deletions pending.')
  ].filter(Boolean).join(' ');
  for (const button of [$('sync'), $('storage-sync')]) {
    button.querySelector('span').textContent = !status ? 'Retry connection' :
      !configured || status.paused ? 'Refresh' : status.syncing ? 'Syncing…' : 'Sync now';
    button.disabled = Boolean(status?.syncing);
    button.classList.toggle('syncing', Boolean(status?.syncing));
  }
}

function navigate() {
  const titles = {overview: 'Attendance', students: 'Students', reports: 'Reports', storage: 'Storage', account: 'Account', recovery: 'Disaster recovery'};
  const key = location.hash.slice(1);
  view = Object.hasOwn(titles, key) && (key !== 'recovery' || isAdmin()) ? key : 'overview';
  const detail = {
    students:'Class lists and attendance across all recorded sessions',
    reports:'Monthly attendance by student and class',
    storage:'Local records, cloud sync and connection history',
    recovery:'Check your database, retrieve records or restore a backup',
    account:isAdmin()?'Profile and access to this register':'Your local profile'
  };
  document.querySelector('.today').hidden = view !== 'overview';
  $('view-detail').textContent = detail[view] || '';
  $('view-detail').hidden = view === 'overview';
  $('report-controls').hidden = $('report-actions').hidden = view !== 'reports';
  $('recovery-view').hidden = view !== 'recovery';
  document.title = titles[view] + ' | Campus Record';
  $('title').textContent = titles[view];
  document.querySelectorAll('nav a, #profile').forEach(link => {
    if (link.hash === '#' + view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  $('stats').hidden = !['overview','reports'].includes(view);
  $('issue-link').hidden = view === 'storage' || (!status?.conflict_count && !status?.error && !status?.paused);
  $('students-view').hidden = view !== 'students';
  $('maintenance').hidden = view !== 'storage';
  $('account-view').hidden = view !== 'account';
  $('report-suite').hidden = view !== 'reports';
  $('new-student').hidden = view !== 'students';
  $('bulk').hidden = !['overview','students'].includes(view);
  $('add').hidden = view !== 'overview';
  $('export').hidden = view !== 'overview';
  renderWorkspace();
  $('register').hidden = view !== 'overview';
  $('reports-view').hidden = view !== 'reports';
  $('storage-view').hidden = view !== 'storage';
  if (view !== 'reports') renderStats();
  renderTable();
  window.scrollTo(0, 0);
}

let currentRefresh = Promise.resolve();
function refresh(sync = false) {
  if (!user) return Promise.resolve();
  const session = user;
  clearTimeout(timer);
  currentRefresh = currentRefresh.then(async () => {
    if (session !== user) return;
    if (user.expires * 1000 < Date.now()) return endSession();
    const result = await attendanceService.load(sync);
    if (session !== user) return;
    const changed = JSON.stringify(roster) !== JSON.stringify(result.students) || !rows.length || Boolean(status) !== Boolean(result.status) ||
      JSON.stringify(rows) !== JSON.stringify(result.rows);
    status = result.status;
    roster = result.students;
    studentIndex.clear();
    for (const student of roster) studentIndex.set(student.student_id.toLowerCase(),student);
    rows = result.rows;
    $('today').textContent = new Date().toLocaleDateString('en-US', {dateStyle: 'full'});
    showStatus(result.message);
    renderStorage();
    if (changed) {
      renderStats();
      renderTable();
    }
    renderWorkspace();
  }).catch(() => {
    $('notice').textContent = 'Could not refresh the register. Retry the connection.';
    $('sync').disabled = $('storage-sync').disabled = false;
  }).finally(() => {
    $('add').disabled = false;
    clearTimeout(timer);
    if (user) timer = setTimeout(() => refresh(), status?.syncing ? 1200 : 10000);
  });
  return currentRefresh;
}

$('export').onclick = () => {
  function quote(value) {
    let text = String(value || '');
    if (/^\s*[=+@-]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  }
  const data = [['Student', 'Date', 'Status', 'Class', 'Subject', 'Notes', 'Sync'],
    ...(view === 'overview' ? visible : rows).map(r => [studentLabel(r.student), r.date, r.status, r.group_name, r.subject, r.notes, r.sync_status])];
  const csv = data.map(row => row.map(quote).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\ufeff', csv], {type: 'text/csv;charset=utf-8'}));
  link.download = 'attendance-' + (view === 'overview' && $('day').value || 'records') + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};


$('sync').onclick = $('storage-sync').onclick = async () => {
  $('sync').disabled = $('storage-sync').disabled = true;
  await refresh(true);
  if (status && !status.sync_configured) toast('Local records refreshed.');
};
window.addEventListener('hashchange', navigate);
window.addEventListener('online', () => refresh(true));
window.addEventListener('offline', () => refresh());
window.addEventListener('storage', event => {
  if (event.key?.includes('.pending.')) refresh();
});
if (location.protocol === 'file:') {
  location.replace('http://127.0.0.1:8081/');
} else {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      shellWarning = 'Offline page reload unavailable. Keep this tab open.';
    });
  }
}
