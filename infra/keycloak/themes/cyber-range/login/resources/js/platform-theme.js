try {
  const requested = new URLSearchParams(location.search).get('platform_theme');
  if (requested === 'cel' || requested === 'data-dense') {
    document.documentElement.dataset.platformTheme = requested;
    localStorage.setItem('range-platform-theme', requested);
  } else if (localStorage.getItem('range-platform-theme') === 'data-dense') {
    document.documentElement.dataset.platformTheme = 'data-dense';
  }
} catch {}
