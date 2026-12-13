/* Theme bootstrap. Loaded synchronously in <head> (CSP: script-src 'self', so it cannot be inline) so the right theme is
   on <html> before first paint: no flash of the wrong theme. Order: saved choice, else the OS preference. */
(function () {
  var KEY = 'vested-theme', root = document.documentElement, mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function saved() { try { var s = localStorage.getItem(KEY); return s === 'dark' || s === 'light' ? s : null; } catch (e) { return null; } }
  function apply(t) {
    root.setAttribute('data-theme', t);
    var m = document.querySelector('meta[name=theme-color]'); if (m) m.setAttribute('content', t === 'dark' ? '#0f1512' : '#f4efe3');
  }
  apply(saved() || (mq && mq.matches ? 'dark' : 'light'));
  window.vestedTheme = {
    get: function () { return root.getAttribute('data-theme'); },
    set: function (t) { try { localStorage.setItem(KEY, t); } catch (e) { /* private mode: still works for this tab */ } apply(t); },
    toggle: function () { this.set(this.get() === 'dark' ? 'light' : 'dark'); return this.get(); }
  };
  // Follow the OS while the user has not made an explicit choice.
  if (mq && mq.addEventListener) mq.addEventListener('change', function (e) { if (!saved()) apply(e.matches ? 'dark' : 'light'); });
})();
