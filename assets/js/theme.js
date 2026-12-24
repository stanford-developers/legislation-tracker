// The light and dark switch in the header. The page starts in the reader's
// saved choice, or their system's if they have never chosen (see the script
// in the <head> of _layouts/default.html). Clicking the switch saves the
// other theme and switches to it at once.
(function () {
  var root = document.documentElement;
  var button = document.querySelector(".theme-switch");
  if (!button) return;

  var system = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function saved() {
    try { return localStorage.getItem("theme"); } catch (e) { return null; }
  }

  function label(theme) {
    var next = theme === "dark" ? "light" : "dark";
    button.setAttribute("aria-label", "Switch to " + next + " theme");
    button.setAttribute("title", "Switch to " + next + " theme");
  }

  function apply(theme) {
    root.setAttribute("data-theme", theme);
    label(theme);
  }

  label(root.getAttribute("data-theme"));

  // Until the reader picks a theme, follow the system when it changes.
  if (system && system.addEventListener) {
    system.addEventListener("change", function (e) {
      if (!saved()) apply(e.matches ? "dark" : "light");
    });
  }

  button.addEventListener("click", function () {
    var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    try { localStorage.setItem("theme", next); } catch (e) {}

    apply(next);
  });
})();
