// Replaces the static GitHub star count (the fallback in the HTML) with the
// live value from the public GitHub API. Unauthenticated requests are limited
// to 60 per hour per visitor IP; on any failure the fallback stays visible.
(function () {
  var targets = document.querySelectorAll('[data-gh-stars]');
  if (!targets.length || !window.fetch) return;
  fetch('https://api.github.com/repos/hydro13/tandem-browser', { headers: { Accept: 'application/vnd.github+json' } })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (repo) {
      if (!repo || typeof repo.stargazers_count !== 'number') return;
      var text = repo.stargazers_count.toLocaleString('en-US');
      targets.forEach(function (el) { el.textContent = text; });
    })
    .catch(function () { /* keep the static fallback */ });
})();
