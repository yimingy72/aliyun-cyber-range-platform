try {
  const supported = ['data-dense', 'cel', 'kontur-paper'];
  const requested = new URLSearchParams(location.search).get('platform_theme');
  if (supported.includes(requested)) {
    document.documentElement.dataset.platformTheme = requested;
    localStorage.setItem('range-platform-theme', requested);
  } else {
    const saved = localStorage.getItem('range-platform-theme');
    document.documentElement.dataset.platformTheme = supported.includes(saved) ? saved : 'data-dense';
  }
} catch {}
