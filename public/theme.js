// Runs before the first paint so the page never flashes the wrong theme.
// A theme picked with the switch wins; without one we follow the OS.
(() => {
  let saved = null;
  try {
    saved = localStorage.getItem('theme');
  } catch {
    // Private mode or a blocked storage: fall back to the system setting.
  }
  const dark = saved ? saved === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
