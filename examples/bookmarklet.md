# Bookmarklet Example

One-click browser bookmarklet to send the current tab's URL to `dudu` (`POST /jobs`) with a non-blocking status toast.

## Setup

Create a new browser bookmark and paste the line below as its **URL** (replace `http://127.0.0.1:8787` and `replace-with-strong-api-token` with your values from `dudu.config.json`):

```text
javascript:void((async()=>{const a='http://127.0.0.1:8787',t='replace-with-strong-api-token',m=(s,o)=>{const e=document.createElement('div');e.textContent=s;e.style.cssText='position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:10px 14px;border-radius:8px;font:13px/1.4 system-ui,sans-serif;color:rgb(255,255,255);box-shadow:0 4px 16px rgba(0,0,0,0.25);background:'+(o?'rgb(24,24,27)':'rgb(185,28,28)');document.documentElement.appendChild(e);setTimeout(()=>e.remove(),3500);};try{const r=await fetch(a+'/jobs',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+t},body:JSON.stringify({url:location.href})});const d=await r.json().catch(()=>({}));r.ok?m('dudu: queued ('+String(d.job_id||'').slice(0,8)+')',1):m('dudu: '+(d.message||d.error||'HTTP '+r.status),0);}catch{m('dudu: request failed (check server, HTTPS, or page CSP)',0);}})());
```

## Readable Source

```js
(async () => {
  const api = 'http://127.0.0.1:8787';
  const token = 'replace-with-strong-api-token';

  const toast = (text, ok) => {
    const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText =
      'position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:10px 14px;border-radius:8px;font:13px/1.4 system-ui,sans-serif;color:rgb(255,255,255);box-shadow:0 4px 16px rgba(0,0,0,0.25);background:' +
      (ok ? 'rgb(24,24,27)' : 'rgb(185,28,28)');
    document.documentElement.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  };

  try {
    const res = await fetch(api + '/jobs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({ url: location.href }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      toast('dudu: queued (' + String(data.job_id || '').slice(0, 8) + ')', true);
    } else {
      toast('dudu: ' + (data.message || data.error || 'HTTP ' + res.status), false);
    }
  } catch {
    toast('dudu: request failed (check server, HTTPS, or page CSP)', false);
  }
})();
```

## Notes

- **Localhost (`http://127.0.0.1:8787`)**: Works from HTTPS pages in Chrome, Edge, and Firefox (`dudu` responds to CORS + Private Network Access preflights).
- **Remote LAN host**: Browsers block `https://` -> `http://<lan-ip>` mixed content; expose `dudu` over HTTPS (e.g., Tailscale Serve or a local reverse proxy) when submitting from another machine.
- **Strict page CSP**: Sites with a strict `connect-src` CSP (such as GitHub) block in-page `fetch()` from bookmarklets; use Apple Shortcuts or the CLI for those pages.
