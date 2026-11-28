import { HtmlServer } from "@effect/ui/html";

export const STYLES = `
:root {
  color-scheme: light dark;
  --bg: #faf9f6;
  --surface: #ffffff;
  --surface-subtle: #f5f3ee;
  --border: #e7e5e0;
  --border-strong: #d6d3cb;
  --text: #1c1917;
  --text-muted: #57534e;
  --accent: #d97706;
  --accent-hover: #b45309;
  --accent-soft: #fef3c7;
  --accent-text: #92400e;
  --danger: #dc2626;
  --danger-hover: #b91c1c;
  --danger-soft: #fef2f2;
  --danger-border: #fecaca;
  --success-soft: #ecfdf5;
  --success-border: #a7f3d0;
  --success-text: #065f46;
  --shadow: 0 1px 2px rgba(28, 25, 23, 0.04), 0 4px 12px rgba(28, 25, 23, 0.04);
  --radius: 12px;
  --radius-sm: 8px;
  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #121110;
    --surface: #1b1917;
    --surface-subtle: #24211e;
    --border: #2e2a26;
    --border-strong: #443e38;
    --text: #f5f5f4;
    --text-muted: #a8a29e;
    --accent: #f59e0b;
    --accent-hover: #fbbf24;
    --accent-soft: rgba(245, 158, 11, 0.14);
    --accent-text: #fcd34d;
    --danger: #ef4444;
    --danger-hover: #f87171;
    --danger-soft: rgba(239, 68, 68, 0.12);
    --danger-border: rgba(239, 68, 68, 0.35);
    --success-soft: rgba(16, 185, 129, 0.12);
    --success-border: rgba(16, 185, 129, 0.35);
    --success-text: #6ee7b7;
    --shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 6px 18px rgba(0, 0, 0, 0.25);
  }
}

*, *::before, *::after {
  box-sizing: border-box;
}

html {
  -webkit-text-size-adjust: 100%;
}

body {
  margin: 0;
  min-height: 100vh;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 16px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}

.page-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

a {
  color: var(--accent);
  text-decoration: none;
}

a:hover {
  text-decoration: underline;
}

.container {
  width: 100%;
  max-width: 820px;
  margin: 0 auto;
  padding: 0 20px;
}

.site-header {
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}

.site-header-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 0;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  color: var(--text);
  font-weight: 700;
  font-size: 1.125rem;
  letter-spacing: -0.02em;
}

.brand:hover {
  text-decoration: none;
}

.brand-mark {
  display: block;
  flex-shrink: 0;
}

.header-tagline {
  font-size: 0.875rem;
  color: var(--text-muted);
}

main {
  flex: 1;
  padding: 40px 0 64px;
}

.hero {
  margin-bottom: 32px;
}

.hero h1 {
  margin: 0 0 12px;
  font-size: clamp(1.85rem, 4vw, 2.5rem);
  line-height: 1.15;
  letter-spacing: -0.03em;
}

.hero p {
  margin: 0;
  font-size: 1.075rem;
  color: var(--text-muted);
  max-width: 60ch;
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 24px;
  box-shadow: var(--shadow);
}

.card + .card,
.section + .section {
  margin-top: 24px;
}

.section {
  margin-top: 32px;
}

.section-title {
  margin: 0 0 14px;
  font-size: 1.125rem;
  font-weight: 650;
  letter-spacing: -0.015em;
}

.alert {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-radius: var(--radius-sm);
  margin-bottom: 24px;
  font-size: 0.9375rem;
  transition: opacity 0.25s ease, transform 0.25s ease;
}

.alert-flash {
  background: var(--success-soft);
  border: 1px solid var(--success-border);
  color: var(--success-text);
}

.alert-error {
  background: var(--danger-soft);
  border: 1px solid var(--danger-border);
  color: var(--danger);
}

.alert-dismiss {
  background: transparent;
  border: none;
  color: inherit;
  cursor: pointer;
  font-size: 1.1rem;
  line-height: 1;
  padding: 2px 6px;
  opacity: 0.75;
}

.alert-dismiss:hover {
  opacity: 1;
}

.alert.is-dismissing {
  opacity: 0;
  transform: translateY(-4px);
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 16px;
}

.field-group:last-child {
  margin-bottom: 0;
}

label {
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--text);
}

.field-hint {
  font-size: 0.825rem;
  color: var(--text-muted);
  margin: 0;
}

input[type="text"],
input[type="url"] {
  width: 100%;
  padding: 11px 14px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 0.975rem;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

input[type="text"]:focus,
input[type="url"]:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.inline-form {
  display: flex;
  gap: 10px;
  align-items: stretch;
}

.inline-form input {
  flex: 1;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 10px 18px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  font-family: var(--font-sans);
  font-size: 0.9375rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-primary {
  background: var(--accent);
  color: #fffbeb;
}

.btn-primary:hover:not(:disabled) {
  background: var(--accent-hover);
  text-decoration: none;
}

.btn-secondary {
  background: var(--surface-subtle);
  border-color: var(--border-strong);
  color: var(--text);
}

.btn-secondary:hover:not(:disabled) {
  border-color: var(--accent);
  text-decoration: none;
}

.btn-danger {
  background: var(--danger);
  color: #ffffff;
}

.btn-danger:hover:not(:disabled) {
  background: var(--danger-hover);
}

.steps-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.step-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 20px;
}

.step-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: 0.85rem;
  font-weight: 700;
  margin-bottom: 12px;
}

.step-card h3 {
  margin: 0 0 6px;
  font-size: 0.975rem;
  font-weight: 650;
}

.step-card p {
  margin: 0;
  font-size: 0.875rem;
  color: var(--text-muted);
}

.faq-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

details.faq-item {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 14px 18px;
}

details.faq-item summary {
  cursor: pointer;
  font-weight: 600;
  font-size: 0.95rem;
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

details.faq-item summary::-webkit-details-marker {
  display: none;
}

details.faq-item summary::after {
  content: "+";
  color: var(--accent);
  font-size: 1.2rem;
  font-weight: 500;
  line-height: 1;
}

details.faq-item[open] summary::after {
  content: "−";
}

details.faq-item .faq-body {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  font-size: 0.9rem;
  color: var(--text-muted);
}

details.faq-item .faq-body p {
  margin: 0 0 8px;
}

details.faq-item .faq-body p:last-child {
  margin-bottom: 0;
}

pre, code {
  font-family: var(--font-mono);
}

code {
  font-size: 0.875em;
  background: var(--surface-subtle);
  padding: 2px 6px;
  border-radius: 5px;
}

pre {
  margin: 10px 0 0;
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  overflow-x: auto;
  font-size: 0.825rem;
  line-height: 1.5;
  color: var(--text);
}

pre code {
  background: transparent;
  padding: 0;
}

.feed-header {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 24px;
}

.feed-icon {
  width: 52px;
  height: 52px;
  border-radius: 12px;
  object-fit: cover;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  flex-shrink: 0;
}

.feed-header h1 {
  margin: 0;
  font-size: clamp(1.45rem, 3.2vw, 1.95rem);
  line-height: 1.2;
  letter-spacing: -0.025em;
  word-break: break-word;
}

.feed-meta {
  margin: 4px 0 0;
  font-size: 0.85rem;
  color: var(--text-muted);
}

.copy-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 16px;
}

.copy-card-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.copy-card-label h2 {
  margin: 0;
  font-size: 0.95rem;
  font-weight: 650;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  background: var(--accent-soft);
  color: var(--accent-text);
}

.copy-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.copy-value {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 0.875rem;
  padding: 10px 12px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow-x: auto;
  white-space: nowrap;
}

.copy-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.copy-note {
  margin: 10px 0 0;
  font-size: 0.84rem;
  color: var(--text-muted);
}

.entries-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.entry-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}

.entry-main {
  min-width: 0;
}

.entry-title {
  display: inline-block;
  font-weight: 600;
  color: var(--text);
  word-break: break-word;
}

.entry-title:hover {
  color: var(--accent);
}

.entry-meta {
  margin: 4px 0 0;
  font-size: 0.825rem;
  color: var(--text-muted);
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.empty-state {
  padding: 20px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text-muted);
  font-size: 0.925rem;
}

.empty-state p {
  margin: 0 0 8px;
}

.empty-state p:last-child {
  margin-bottom: 0;
}

.danger-card {
  border-color: var(--danger-border);
  background: var(--danger-soft);
}

.danger-card h2 {
  margin: 0 0 8px;
  font-size: 1.05rem;
  color: var(--danger);
}

.danger-card p {
  margin: 0 0 16px;
  font-size: 0.9rem;
  color: var(--text-muted);
}

.validation-msg {
  margin: 6px 0 0;
  font-size: 0.825rem;
  color: var(--danger);
  min-height: 1.2em;
}

.status-page {
  text-align: center;
  padding: 40px 24px;
}

.status-code {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 0.875rem;
  font-weight: 700;
  padding: 4px 12px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  margin-bottom: 14px;
}

.status-page h1 {
  margin: 0 0 10px;
  font-size: 1.75rem;
  letter-spacing: -0.025em;
}

.status-page p {
  margin: 0 auto 24px;
  max-width: 48ch;
  color: var(--text-muted);
}

.site-footer {
  border-top: 1px solid var(--border);
  padding: 20px 0;
  font-size: 0.84rem;
  color: var(--text-muted);
}

.site-footer-inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

@media (max-width: 680px) {
  .site-header-inner {
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
  }

  .steps-grid {
    grid-template-columns: 1fr;
  }

  .inline-form,
  .copy-row {
    flex-direction: column;
    align-items: stretch;
  }

  .copy-actions {
    justify-content: flex-start;
  }

  .entry-item {
    flex-direction: column;
  }
}
`;

export const CLIENT_SCRIPT = `
(() => {
  const copyButtons = document.querySelectorAll('[data-copy]');
  copyButtons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = btn.getAttribute('data-copy') || '';
      const original = btn.textContent;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const area = document.createElement('textarea');
          area.value = text;
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          document.execCommand('copy');
          document.body.removeChild(area);
        }
        btn.textContent = 'Copied!';
        btn.setAttribute('data-copied', 'true');
        window.setTimeout(() => {
          btn.textContent = original;
          btn.removeAttribute('data-copied');
        }, 1800);
      } catch {
        btn.textContent = 'Copy failed';
        window.setTimeout(() => {
          btn.textContent = original;
        }, 1800);
      }
    });
  });

  const alerts = document.querySelectorAll('[data-auto-dismiss]');
  alerts.forEach((el) => {
    const dismiss = () => {
      el.classList.add('is-dismissing');
      window.setTimeout(() => el.remove(), 250);
    };
    const closeBtn = el.querySelector('[data-dismiss-alert]');
    if (closeBtn) closeBtn.addEventListener('click', dismiss);
    window.setTimeout(dismiss, 6000);
  });

  const deleteForm = document.querySelector('[data-delete-form]');
  if (deleteForm) {
    const expected = deleteForm.getAttribute('data-expected-title') || '';
    const input = deleteForm.querySelector('[data-delete-input]');
    const submit = deleteForm.querySelector('[data-delete-submit]');
    const msg = deleteForm.querySelector('[data-delete-validation]');
    const sync = () => {
      if (!input || !submit) return;
      const matches = input.value === expected;
      submit.disabled = !matches;
      if (msg) {
        msg.textContent =
          input.value.length > 0 && !matches
            ? 'Title does not match exactly.'
            : '';
      }
    };
    if (input) {
      input.addEventListener('input', sync);
      sync();
    }
    deleteForm.addEventListener('submit', (e) => {
      if (input && input.value !== expected) {
        e.preventDefault();
        if (msg) msg.textContent = 'Please type the exact feed title to confirm deletion.';
      }
    });
  }
})();
`;

export const renderDocument = <Model>(
  rendered: HtmlServer.Rendered<Model>,
): string => {
  const htmlOpen =
    rendered.htmlAttributes !== ""
      ? `<html ${rendered.htmlAttributes}>`
      : "<html>";
  const bodyOpen =
    rendered.bodyAttributes !== ""
      ? `<body ${rendered.bodyAttributes}>`
      : "<body>";
  const serializedState = HtmlServer.serializeState(rendered.state);

  return `<!doctype html>
${htmlOpen}
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${rendered.head}
  <style>${STYLES}</style>
</head>
${bodyOpen}
  <div id="app">${rendered.html}</div>
  <script type="application/json" id="state">${serializedState}</script>
  <script>${CLIENT_SCRIPT}</script>
</body>
</html>
`;
};
