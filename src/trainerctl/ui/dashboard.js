(() => {
  const pages = Array.from(document.querySelectorAll('[data-page]'));
  const links = Array.from(document.querySelectorAll('[data-nav]'));
  const title = document.getElementById('page-title');

  document.querySelector('.skip').addEventListener('click', event => {
    event.preventDefault();
    const main = document.getElementById('main');
    main.focus();
    main.scrollIntoView({block: 'start'});
  });

  function navigate(moveFocus = false) {
    const id = location.hash.slice(1);
    const page = pages.find(item => item.id === id) || pages[0];
    pages.forEach(item => { item.hidden = item !== page; });
    links.forEach(link => {
      if (link.hash === '#' + page.id) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    title.textContent = page.dataset.title;
    document.title = page.dataset.title + ' — Tweakloom';
    if (moveFocus) title.focus({preventScroll: true});
    window.scrollTo(0, 0);
  }

  window.addEventListener('hashchange', () => navigate(true));
  // The browser's own fragment scroll runs after this script and would hide the page header.
  window.addEventListener('load', () => setTimeout(() => window.scrollTo(0, 0)), {once: true});
  navigate();
})();
