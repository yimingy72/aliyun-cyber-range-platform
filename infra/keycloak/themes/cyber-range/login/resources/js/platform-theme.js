try {
  const supported = ['kontur-paper', 'data-dense', 'cel'];
  const requested = new URLSearchParams(location.search).get('platform_theme');
  if (supported.includes(requested)) {
    document.documentElement.dataset.platformTheme = requested;
    localStorage.setItem('range-platform-theme', requested);
  } else {
    const saved = localStorage.getItem('range-platform-theme');
    document.documentElement.dataset.platformTheme = supported.includes(saved) ? saved : 'kontur-paper';
  }
} catch {}
