(() => {
  const form = document.getElementById('kc-form-login');
  const restartUrl = form?.dataset.loginEntry;
  const recovery = document.getElementById('platform-login-recovery');

  // The identity provider and the application can have different origins. Only
  // the authenticator supplies the return address for this tab's login attempt.
  try {
    const action = new URL(form?.action || location.href);
    const tab = action.searchParams.get('tab_id');
    const path = action.pathname.match(/^(.*\/login-actions)\/(?:authenticate|restart)$/)?.[1];
    if (tab && path && action.searchParams.get('client_id') === 'cyber-range') {
      const key = 'platform-browser-login-recovery';
      const flow = `${path}/${tab}`;
      if (restartUrl) {
        sessionStorage.setItem(key, JSON.stringify({ flow, entry: restartUrl }));
      } else if (recovery) {
        const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (saved?.flow === flow) {
          const entry = new URL(saved.entry);
          if (['http:', 'https:'].includes(entry.protocol) && entry.pathname === '/admin/login' && entry.hash.startsWith('#restart=')) {
            recovery.querySelector('a').href = entry.href;
            recovery.hidden = false;
          }
        }
      }
    }
  } catch {
    // Storage can be unavailable. The credential form still works.
  }
  if (!form) return;

  const username = document.getElementById('username');
  const submit = document.getElementById('kc-login');
  const choice = document.getElementById('platform-class');
  const error = document.getElementById('platform-login-error');
  const dialog = document.getElementById('platform-class-dialog');
  const selector = document.getElementById('platform-class-form');

  let phase = 'ready';
  let needsFreshLogin = false;
  function setPhase(next) {
    phase = next;
    submit.disabled = next !== 'ready';
  }
  function showError(message) {
    error.textContent = message;
    error.hidden = false;
  }
  function offerFreshLogin(message) {
    needsFreshLogin = true;
    form.elements.namedItem('password').value = '';
    if (dialog?.open) dialog.close();
    setPhase('ready');
    showError(message);
    submit.textContent = '重新登录';
    submit.formNoValidate = true;
    submit.focus();
  }
  function postCredentials() {
    setPhase('submitting');
    try {
      HTMLFormElement.prototype.submit.call(form);
    } catch {
      setPhase('ready');
      showError('登录暂不可用，请重试。');
    }
  }
  window.addEventListener('pageshow', event => {
    if (event.persisted && phase !== 'ready' && restartUrl) offerFreshLogin('请重新登录以继续。');
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (phase !== 'ready' || dialog?.open) return;
    if (needsFreshLogin) {
      setPhase('submitting');
      window.location.replace(restartUrl);
      return;
    }
    if (!username || !dialog?.showModal) {
      postCredentials();
      return;
    }
    setPhase('lookup');
    error.hidden = true;
    choice.value = '';
    const submittedUsername = username.value;
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        body: new URLSearchParams({ platformLookup: '1', username: submittedUsername }),
        cache: 'no-store',
        redirect: 'manual',
      });
      const mediaType = (response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      if (restartUrl && (response.type === 'opaqueredirect' ||
          (mediaType === 'text/html' && [200, 400, 401, 403, 410].includes(response.status)))) {
        offerFreshLogin('此登录页已过期，请重新登录。');
        return;
      }
      if (needsFreshLogin) return;
      if (restartUrl && response.status === 500 && mediaType === 'text/html') {
        offerFreshLogin('登录未完成，请重新登录。');
        return;
      }
      if (!response.ok) {
        showError(response.status === 429 ? '尝试过于频繁，请稍后再试。' : '登录暂不可用，请重试。');
        return;
      }
      const { options, action } = await response.json();
      if (needsFreshLogin) return;
      const next = new URL(action, window.location.href);
      const current = new URL(form.action);
      if (!Array.isArray(options) || next.origin !== current.origin || next.pathname !== current.pathname) throw new Error();
      form.action = next.href;
      if (username.value !== submittedUsername) return;
      if (!options.length) {
        postCredentials();
        return;
      }
      const fields = selector.querySelector('fieldset');
      fields.replaceChildren(...options.map(option => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'class';
        input.value = option.id;
        input.required = true;
        label.append(input, option.code ? `${option.name} · ${option.code}` : option.name);
        return label;
      }));
      dialog.showModal();
    } catch {
      if (!needsFreshLogin) showError('登录暂不可用，请重试。');
    } finally {
      if (phase === 'lookup') setPhase('ready');
    }
  });

  selector?.addEventListener('submit', event => {
    event.preventDefault();
    if (phase !== 'ready' || !dialog.open) return;
    const selected = new FormData(selector).get('class');
    if (!selected) return;
    choice.value = selected;
    dialog.close();
    postCredentials();
  });
  document.getElementById('platform-class-cancel')?.addEventListener('click', () => dialog.close());
})();
