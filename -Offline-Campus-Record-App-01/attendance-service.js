// SQLite is authoritative. This queue only bridges outages of the local API.
const attendanceService = (() => {
  let cacheKey, queuePrefix, rosterKey;
  let students = [];

  function activate(user) {
    snapshot = [];
    students = [];
    const scope = 'campus.' + user.account_id;
    cacheKey = scope + '.records';
    rosterKey = scope + '.students';
    queuePrefix = scope + '.pending.';
    try {
      localStorage.removeItem('campus.snapshot.v2');
      if (user.role === 'admin') {
        for (const key of Object.keys(localStorage).filter(k => k.startsWith('campus.pending.v2.'))) {
          const raw = localStorage.getItem(key);
          localStorage.setItem(queuePrefix + key.slice('campus.pending.v2.'.length), raw);
          localStorage.removeItem(key);
        }
      }
    } catch { /* Online SQLite access still works. */ }
  }

  function clearCache() {
    snapshot = [];
    students = [];
    try {
      localStorage.removeItem(cacheKey);
      localStorage.removeItem(rosterKey);
    } catch { /* The cache is optional. */ }
  }
  let storageWarning = '';
  let snapshot = [];
  const valid = row => row && typeof row.id === 'string' && typeof row.student === 'string' &&
    ['Present', 'Absent', 'Late'].includes(row.status) && Number.isFinite(Date.parse(row.date));

  function readStorage() {
    const queued = [];
    try {
      const cachedStudents = JSON.parse(localStorage.getItem(rosterKey) || '[]');
      if (Array.isArray(cachedStudents)) students = cachedStudents;
      const cached = JSON.parse(localStorage.getItem(cacheKey) || '[]');
      if (Array.isArray(cached)) snapshot = cached.filter(valid);
    } catch {
      storageWarning = 'Browser cache unavailable. Keep the local server running.';
    }
    try {
      for (const key of Object.keys(localStorage).filter(k => k.startsWith(queuePrefix))) {
        try {
          const row = JSON.parse(localStorage.getItem(key));
          if (!valid(row) || key !== queuePrefix + row.id) throw new Error();
          queued.push(row);
        } catch {
          storageWarning = 'An unreadable queued entry was preserved in browser storage.';
        }
      }
    } catch {
      storageWarning = 'Browser storage unavailable. Keep the local server running.';
    }
    return queued;
  }

  async function request(path, method = 'GET', body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch('/api/' + path, {
        method, cache: 'no-store', signal: controller.signal,
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
      });
      if (!response.headers.get('content-type')?.includes('application/json')) {
        throw new Error('Open the app through the Campus Record server.');
      }
      const result = await response.json();
      if (response.status === 401 && !path.startsWith('auth/')) {
        window.dispatchEvent(new Event('session-ended'));
      }
      if (!response.ok) {
        const message = typeof result.detail === 'string' ? result.detail :
          (response.status === 422 ? 'Check the name, date and attendance status.' : 'Local API request failed.');
        throw Object.assign(new Error(message), {status: response.status});
      }
      return result;
    } finally {
      clearTimeout(timeout);
    }
  }

  function payload(row) {
    const {student, date, status, group_name, subject, notes} = row;
    return {student, date, status, group_name, subject, notes};
  }

  function duplicate(a, b) {
    return ['student', 'date', 'group_name', 'subject'].every(key =>
      (a[key] || '').trim().toLowerCase() === (b[key] || '').trim().toLowerCase());
  }

  function discard(id) {
    localStorage.removeItem(queuePrefix + id);
  }

  async function load(sync = false) {
    storageWarning = '';
    const queued = readStorage();
    let status, message = '';
    try {
      status = await request('status');
      if (sync && status.sync_configured && !status.paused) status = await request('sync', 'POST');
      for (const row of queued) {
        try {
          await request('attendance', 'POST', {id: row.id, ...payload(row)});
          discard(row.id);
        } catch (error) {
          if (!error.status || error.status === 401) throw error;
          row.problem = error.message;
        }
      }
      const [data, list] = await Promise.all([request('attendance'), request('students')]);
      students = list;
      if (!Array.isArray(data) || !data.every(valid)) throw new Error('Unexpected local data.');
      snapshot = data;
      try {
        localStorage.setItem(cacheKey, JSON.stringify(data));
        localStorage.setItem(rosterKey, JSON.stringify(students));
      } catch {
        storageWarning = 'Offline cache unavailable. SQLite is still active.';
      }
      if (queued.length) status = await request('status');
    } catch (error) {
      if (error.status === 401) throw error;
      status = null;
      message = error.status ? error.message : 'Local server unavailable. Start Campus Record to sync browser entries.';
    }
    const savedIds = new Set(snapshot.map(row => row.id));
    const browserRows = queued.filter(row => !savedIds.has(row.id));
    const rows = [...browserRows, ...snapshot].sort((a, b) =>
      b.date.localeCompare(a.date) || b.created_at.localeCompare(a.created_at));
    return {rows, students, status, message: [message, storageWarning].filter(Boolean).join(' ')};
  }

  async function save(entry, editing, rows) {
    if (editing) {
      return request('attendance/' + editing.id + '?revision=' + editing.revision, 'PUT', entry);
    }
    if (rows.some(row => duplicate(row, entry))) {
      throw new Error('Attendance already exists for this student, date, class and subject.');
    }
    const record = {id: crypto.randomUUID(), ...entry};
    try {
      return await request('attendance', 'POST', record);
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      const queued = {...record, browser: true, sync_status: 'Pending', created_at: new Date().toISOString()};
      try {
        localStorage.setItem(queuePrefix + record.id, JSON.stringify(queued));
      } catch {
        throw new Error('Save not confirmed. Restore the local server or allow browser storage, then retry.');
      }
      return queued;
    }
  }

  async function remove(row) {
    if (row.browser) return discard(row.id);
    return request('attendance/' + row.id + '?revision=' + row.revision, 'DELETE');
  }

  async function batch(entries) {
    const items = entries.map(entry => ({...entry, id: crypto.randomUUID()}));
    try {
      await request('bulk', 'POST', items);
      return 'Saved ' + items.length + ' records to SQLite.';
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      const written = [];
      try {
        for (const entry of items) {
          const row = {...entry, browser:true, sync_status:'Pending', created_at:new Date().toISOString()};
          localStorage.setItem(queuePrefix + row.id, JSON.stringify(row));
          written.push(row.id);
        }
        return 'Queued ' + items.length + ' records in this browser.';
      } catch {
        for (const id of written) discard(id);
        throw new Error('Batch not confirmed. Restore the local server and check the class before retrying.');
      }
    }
  }
  return {load, save, remove, request, activate, clearCache, batch};
})();
