const routes=['overview','students','reports','storage','recovery','account'];
if(location.pathname==='/'&&routes.includes(location.hash.slice(1)))location.replace('/app'+location.hash);
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
