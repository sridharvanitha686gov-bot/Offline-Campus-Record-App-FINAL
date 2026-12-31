// Reports use the same cached register in connected and offline sessions.
function attendanceRate(entries) {
  const present = entries.filter(r => r.status === 'Present').length;
  const late = entries.filter(r => r.status === 'Late').length;
  const total = entries.length;
  const rate = total ? (present + late) / total : null;
  return {present, late, total, absent:total-present-late, rate,
    low:total > 0 && rate < 0.75, label:total ? Number((rate*100).toFixed(1)) + '%' : '—'};
}

function rateBar(stats) {
  const group = element('div',undefined,'rate' + (stats.low?' below':''));
  const track = element('span',undefined,'rate-track');
  const bar = element('span');
  bar.style.width=(100*stats.rate)+'%';
  track.append(bar);
  group.append(track,element('strong',stats.label));
  return group;
}

function monthlyData() {
  const month = $('report-month').value, group = $('report-class').value;
  const entries = rows.filter(r => r.date.slice(0,7) === month && (!group || group === r.group_name));
  const students = new Map();
  for (const r of entries) {
    const key = r.student.toLowerCase();
    if (!students.has(key)) students.set(key,{student:r.student, name:studentFor(r.student)?.name || '', entries:[]});
    students.get(key).entries.push(r);
  }
  const results = [...students.values()].map(s => ({...s,...attendanceRate(s.entries)}))
    .sort((a,b) => a.rate-b.rate || collator.compare(a.student,b.student));
  const title = new Date(month + '-01T12:00:00').toLocaleString('en',{month:'long',year:'numeric'});
  return {title,month,group,entries,results,alerts:results.filter(s=>s.low).length};
}

function renderMonth() {
  if (!$('report-month').value) $('report-month').value = localDay().slice(0,7);
  populateClasses($('report-class'), rows.map(r => r.group_name));
  const report = monthlyData();
  renderStats(report.entries);
  renderReports(report.entries);
  $('calendar-title').textContent = report.title;
  $('month-count').textContent = report.entries.length + (report.entries.length === 1 ? ' record' : ' records');
  $('pdf').disabled = $('excel').disabled = !report.entries.length;
  const first = new Date(report.month + '-01T12:00:00');
  const last = new Date(first);
  last.setMonth(first.getMonth()+1,0);
  const calendar = $('calendar');
  calendar.replaceChildren(...['Mo','Tu','We','Th','Fr','Sa','Su'].map(day=>element('span',day)));
  for (let n=0; n<(first.getDay()+6)%7; n++) calendar.append(element('span'));
  for (let n=1;n<=last.getDate();n++) {
    const date = report.month + '-' + String(n).padStart(2,'0');
    const count = report.entries.filter(r => r.date===date).length;
    const day = element('button',String(n),date===localDay()?'today-cell':'');
    day.disabled = !count;
    if (count) day.append(element('small',String(count)));
    day.title = displayDate(date) + ' · ' + count + ' records';
    day.setAttribute('aria-label',day.title);
    day.onclick = () => showRecords('day',date);
    calendar.append(day);
  }
  const onlyLow = $('risk').getAttribute('aria-pressed') === 'true';
  $('risk').textContent = onlyLow ? 'Show everyone' : report.alerts + ' below 75%';
  const items = report.results.filter(s => !onlyLow || s.low).map(s =>
    line(studentLabel(s.student),s.present + ' present · ' + s.absent + ' absent · ' + s.late + ' late',
      rateBar(s)));
  fillList('rates',items,onlyLow ? 'No students below the threshold.' : 'No attendance recorded for this month.');
}
$('report-month').onchange = $('report-class').onchange = renderMonth;
$('risk').onclick = () => {
  $('risk').setAttribute('aria-pressed', String($('risk').getAttribute('aria-pressed') !== 'true'));
  renderMonth();
};
function moveMonth(delta) {
  const d = new Date($('report-month').value + '-01T12:00:00Z');
  d.setUTCMonth(d.getUTCMonth()+delta);
  if (d.getUTCFullYear()<1 || d.getUTCFullYear()>9999) return;
  $('report-month').value = d.toISOString().slice(0,7);
  renderMonth();
}
$('prev-month').onclick=()=>moveMonth(-1);
$('next-month').onclick=()=>moveMonth(1);

const modules = new Map();
function loadReportLibrary(name) {
  if (!modules.has(name)) modules.set(name,new Promise((resolve,reject) => {
    const script = document.createElement('script');
    script.onload = resolve;
    script.onerror = () => {
      modules.delete(name);
      reject(new Error('Report library unavailable. Reconnect to Campus Record and refresh.'));
    };
    script.src = '/vendor/' + name;
    document.head.append(script);
  }));
  return modules.get(name);
}
function reportTitle(r) { return r.title + ' · ' + (r.group || 'All classes'); }
async function pdfReport(report) {
  await loadReportLibrary('pdfmake.min.js');
  await loadReportLibrary('vfs_fonts.js');
  const body = [['Student / ID','Present','Absent','Late','Total','Rate'].map((text,i)=>({
    text,alignment:i?'right':'left',color:'white',bold:true,fillColor:'#24345c',margin:[4,6]
  }))];
  report.results.forEach((s,i) => {
    body.push([studentLabel(s.student),s.present,s.absent,s.late,s.total,s.label].map((value,j)=>({
      text:String(value),alignment:j?'right':'left',margin:[4,6],
      color:j===5 && s.low ? '#ab2445':'#213358',bold:j===5,
      fillColor:j===5 && s.low?'#ffeaf0':i%2?'#f1f5ff':'#ffffff'
    })));
  });
  const doc = {
    pageSize:'A4',pageMargins:[36,45,36,50],defaultStyle:{font:'Roboto',fontSize:10,color:'#233657'},
    footer:(page,total)=>({text:'Campus Record    /    ' + page + ' of ' + total,alignment:'right',margin:[0,15,36,0],color:'#64748b',fontSize:9}),
    content:[
      {text:'CAMPUS RECORD',bold:true,color:'#3956c6',characterSpacing:1.4},
      {text:'Monthly attendance',fontSize:23,bold:true,margin:[0,9,0,4]},
      {text:reportTitle(report),fontSize:13,margin:[0,0,0,16]},
      {text:report.results.length+' students    /    '+report.entries.length+' records    /    '+report.alerts+' below 75%',bold:true,margin:[0,0,0,9]},
      {text:'Rate = (Present + Late) / recorded entries. Missing sessions are excluded.',margin:[0,0,0,17],color:'#536682'},
      {table:{headerRows:1,widths:['*',54,47,40,40,48],body},layout:'noBorders'}
    ]
  };
  await new Promise(resolve => pdfMake.createPdf(doc).download('attendance-'+report.month+'.pdf',resolve));
}

async function excelReport(report) {
  await loadReportLibrary('exceljs.min.js');
  const book = new ExcelJS.Workbook();
  const summary = book.addWorksheet('Monthly summary');
  const records = book.addWorksheet('Records');
  function prepare(sheet,widths,title,headers,hint) {
    sheet.views = [{state:'frozen',ySplit:5,showGridLines:false}];
    widths.forEach((width,i)=>{ sheet.getColumn(i+1).width=width; });
    for (const [n,value] of [[2,title],[3,hint]]) {
      sheet.mergeCells(n,1,n,widths.length);
      const cell=sheet.getCell(n,1);
      cell.value=value;
      cell.font={name:'Calibri',size:n===2?16:11,bold:n===2,color:{argb:'FF203358'}};
      cell.alignment={vertical:'middle',wrapText:true};
      sheet.getRow(n).height=n===2?36:30;
    }
    const top=sheet.getRow(5);
    top.values=headers;
    top.height=24;
    top.eachCell(cell=>{
      cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF24345C'}};
      cell.font={name:'Calibri',size:11,bold:true,color:{argb:'FFFFFFFF'}};
      cell.alignment={vertical:'middle',indent:1};
    });
    sheet.autoFilter={from:{row:5,column:1},to:{row:5,column:widths.length}};
  }
  const title=reportTitle(report);
  prepare(summary,[25,30,14,14,12,12,16,20],title,
    ['Student / ID','Name','Present','Absent','Late','Total','Rate','Review'],
    'Present and Late count as attended. Rates below 75% need review. Blank names indicate unregistered IDs or free-text entries.');
  prepare(records,[24,28,18,22,26,16,46,15],'Attendance records · '+title,
    ['Student / ID','Name','Date','Class','Subject','Status','Notes','Sync'],
    'Recorded sessions for the selected month and class, including pending attendance.');
  function add(sheet,values) {
    const row=sheet.addRow(values);
    row.eachCell(cell=>{
      cell.font={name:'Calibri',size:11,color:{argb:'FF203358'}};
      cell.alignment={vertical:'middle',wrapText:true};
      if (row.number%2===0) cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFF1F5FF'}};
    });
    return row;
  }
  for (const r of report.entries) {
    const line=add(records,[r.student,studentFor(r.student)?.name||'',new Date(r.date),r.group_name,r.subject,r.status,r.notes,r.sync_status]);
    line.getCell(3).numFmt='dd mmm yyyy';
  }
  const end=5+report.entries.length;
  for (const s of report.results) {
    const i=summary.rowCount+1;
    const count=(label,result)=>({
      formula:'SUMPRODUCT(--(Records!$A$6:$A$'+end+'=A'+i+'),--(Records!$F$6:$F$'+end+'="'+label+'"))',result
    });
    const row=add(summary,[s.student,s.name,count('Present',s.present),count('Absent',s.absent),count('Late',s.late),
      {formula:'SUM(C'+i+':E'+i+')',result:s.total},
      {formula:'IF(F'+i+'=0,"",(C'+i+'+E'+i+')/F'+i+')',result:s.rate},
      {formula:'IF(G'+i+'="","",IF(G'+i+'<75%,"Below 75%","OK"))',result:s.low?'Below 75%':'OK'}]);
    row.getCell(7).numFmt='0.0%';
    if (s.low) row.getCell(8).font={name:'Calibri',bold:true,color:{argb:'FFB42243'}};
  }
  const url=URL.createObjectURL(new Blob([await book.xlsx.writeBuffer()],{
    type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  }));
  const a=element('a');
  a.href=url;
  a.download='attendance-'+report.month+'.xlsx';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(url),2000);
}
for (const [id,generate] of [['pdf',pdfReport],['excel',excelReport]]) {
  $(id).onclick=async () => {
    $(id).disabled=true;
    try { await generate(monthlyData()); }
    catch (error) { toast(error.message,true); }
    finally { $(id).disabled=false; }
  };
}
