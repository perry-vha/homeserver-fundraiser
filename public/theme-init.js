(function () {
  try {
    var saved = localStorage.getItem('hs-theme');
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.dataset.theme =
      saved === 'dark' || saved === 'light' ? saved : prefersDark ? 'dark' : 'light';
    if (window.location.pathname === '/embed') {
      document.documentElement.dataset.embed = '1';
    }
  } catch {
    document.documentElement.dataset.theme = 'light';
  }
})();
