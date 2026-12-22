const banner = document.getElementById('update');
const ok = document.getElementById('ok');
ok.textContent = `Local outfits v${chrome.runtime.getManifest().version}`;

function showUpdate(u) {
  if (!u) { banner.hidden = true; return; }
  const a = document.createElement('a');
  a.href = u.repo;
  a.target = '_blank';
  a.textContent = 'open the repo';
  banner.textContent = `Update ${u.version} available: `;
  banner.append(a, ' (download dat, unzip dat, then load dat extension 👀👀)');
  banner.hidden = false;
}
chrome.storage.local.get('update').then(r => showUpdate(r.update));
chrome.runtime.sendMessage('check-update').then(showUpdate).catch(() => {});

// ---- save to site: the confirmation opens on the Character page (same popup as everywhere else) ----

const msg = document.getElementById('msg');
document.getElementById('save').addEventListener('click', async () => {
  msg.textContent = '';
  try {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    const r = await chrome.tabs.sendMessage(t.id, { ox: 'confirm' }).catch(() => {
      throw new Error('open your Character page first (My > Character), then try again');
    });
    if (!r || !r.ok) throw new Error((r && r.error) || 'no answer from the page');
    window.close();
  } catch (e) {
    msg.textContent = e.message;
  }
});
