const names=['Asha Iyer','Arjun Nair','Nila Thomas','Riya Mehta','Omar Hassan'];
const initial=['Present','Present','Late','Absent','Present'];
const holder=document.getElementById('sample-rows');
names.forEach((name,i)=>{const row=document.createElement('div');row.className='sample-row';const label=document.createElement('label');label.textContent=name;label.htmlFor='mark-'+i;const select=document.createElement('select');select.id=label.htmlFor;['Present','Absent','Late'].forEach(s=>select.add(new Option(s,s)));select.value=initial[i];select.onchange=update;row.append(label,select);holder.append(row)});
function update(){const values=[...holder.querySelectorAll('select')].map(s=>s.value);const count=s=>values.filter(v=>v===s).length;const n=5-count('Absent');document.querySelector('#demo-rate strong').textContent=n*20+'%';document.getElementById('demo-rate').style.setProperty('--rate',n*20+'%');document.getElementById('attended').textContent=n+' of 5 attended';document.getElementById('breakdown').textContent=count('Present')+' present · '+count('Late')+' late · '+count('Absent')+' absent'}
document.getElementById('reset').onclick=()=>{holder.querySelectorAll('select').forEach((s,i)=>s.value=initial[i]);update()};
document.getElementById('everyone').onclick=()=>{holder.querySelectorAll('select').forEach(s=>s.value='Present');update()};
document.getElementById('sample-csv').onclick=()=>{const lines=['Student,Status',...names.map((n,i)=>n+','+document.getElementById('mark-'+i).value)];const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([lines.join('\r\n')],{type:'text/csv'}));a.download='sample-attendance.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)};
update();
