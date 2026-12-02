// Populate the system status panel from the readiness endpoint.
const LABELS = { ok: 'Operational', fail: 'Unavailable', pending_migrations: 'Migrations pending' };

function set(check, value) {
  const el = document.querySelector(`[data-check="${check}"]`);
  if (!el) return;
  el.textContent = LABELS[value] ?? value;
  el.dataset.state = value === 'ok' ? 'ok' : 'bad';
}

async function load() {
  try {
    const res = await fetch('/health/ready', { headers: { accept: 'application/json' } });
    const body = await res.json();
    set('api', 'ok');
    for (const [name, value] of Object.entries(body.data?.checks ?? {})) set(name, value);
  } catch {
    for (const name of ['api', 'database', 'schema']) set(name, 'fail');
  }
}

document.addEventListener('DOMContentLoaded', load);
