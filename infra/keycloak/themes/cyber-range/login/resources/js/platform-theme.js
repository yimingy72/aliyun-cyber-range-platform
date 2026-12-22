try {
  const supported = ['kontur-paper', 'data-dense', 'cel'];
  const requested = new URLSearchParams(location.search).get('platform_theme');
  const saved = localStorage.getItem('range-platform-theme');
  if (supported.includes(requested)) {
    document.documentElement.dataset.platformTheme = requested;
    if (requested !== 'kontur-paper' || saved !== null) {
      localStorage.setItem('range-platform-theme', requested);
    }
  } else {
    document.documentElement.dataset.platformTheme = supported.includes(saved) ? saved : 'kontur-paper';
  }
} catch {}
