// Color theme of this device: 'system' (default, follows the device setting), 'light' or 'dark'.
// A classic script loaded in <head>, so the theme is applied before the first paint.

window.capsaTheme = {
  key: 'capsa-theme',

  get() {
    try {
      const theme = localStorage.getItem(this.key);
      return theme === 'light' || theme === 'dark' ? theme : 'system';
    } catch {
      return 'system';
    }
  },

  set(theme) {
    try {
      if (theme === 'light' || theme === 'dark') localStorage.setItem(this.key, theme);
      else localStorage.removeItem(this.key);
    } catch {
      // Storage not available: applies to this page only.
    }
    this.apply(theme);
  },

  // data-theme on <html> forces the color scheme (see css/app.css); without it the system decides.
  apply(theme) {
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
  },
};

window.capsaTheme.apply(window.capsaTheme.get());
