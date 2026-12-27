/* The page a phone sees before it is paired. The QR code on the PC opens it with the code after the #, so a scan only
   needs a tap on Connect. POST /api/pair {code, name} answers {pc} and sets this phone's own cookie, or {error}. */
'use strict';
const el = id => document.getElementById(id);
const code = el('pairCode'), err = el('pairErr'), go = el('pairGo');
const tidy = v => { const d = v.replace(/\D/g, '').slice(0, 6); return d.length > 3 ? `${d.slice(0, 3)} ${d.slice(3)}` : d; };
const ua = navigator.userAgent, model = (ua.match(/Android[^;]*; ([^;)]+)/)?.[1] || '').trim();
el('pairName').value = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : model.length > 1 ? model : 'My phone';   // newer Androids only say "K"
code.value = tidy(location.hash.slice(1));
if (code.value.length === 7) {
  history.replaceState(null, '', location.pathname);   // the code doesn't stay in the address
  el('pairTitle').textContent = 'Ready to connect';
  el('pairHelp').textContent = 'The code was added from the QR code. Name this phone, then connect.';
}
code.oninput = () => { code.value = tidy(code.value); err.textContent = ''; code.removeAttribute('aria-invalid'); };
const problem = text => { err.textContent = text; code.setAttribute('aria-invalid', 'true'); code.focus(); };
el('pairForm').onsubmit = async e => {
  e.preventDefault();
  if (code.value.length < 7) return problem('Enter the six-digit code.');
  go.disabled = true; go.textContent = 'Connecting…';
  try {
    const r = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code.value.replace(' ', ''), name: el('pairName').value.trim() || 'My phone' }) });
    const d = await r.json();
    if (!r.ok) problem(d.error || 'That code didn\'t work. Check it on the PC and try again.');
    else {
      el('pairForm').hidden = true; el('pairDone').hidden = false;
      el('pairDoneMsg').textContent = `This phone can now use Lumi on ${d.pc}. The PC needs to stay on while you use it.`;
      document.querySelector('#pairDone a').focus();
    }
  } catch { problem('Can\'t reach the PC. Check that Lumi is open there and that this phone is on the same Wi-Fi, then try again.'); }
  finally { go.disabled = false; go.textContent = 'Connect'; }
};
