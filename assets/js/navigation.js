document.querySelectorAll('[data-mobile-navigation]').forEach((mobileNavigation) => {
  const list = mobileNavigation.querySelector('[data-mobile-nav-list]');
  const links = Array.from(mobileNavigation.querySelectorAll('[data-mobile-nav-link]'));
  const overflow = mobileNavigation.querySelector('[data-mobile-overflow]');
  const button = mobileNavigation.querySelector('[data-mobile-overflow-button]');
  const panel = mobileNavigation.querySelector('[data-mobile-overflow-panel]');

  const closeOverflow = () => {
    button.setAttribute('aria-expanded', 'false');
    panel.hidden = true;
  };

  const updateOverflow = () => {
    if (window.matchMedia('(min-width: 1280px)').matches) {
      closeOverflow();
      return;
    }

    links.forEach((link) => list.appendChild(link));
    overflow.hidden = true;
    closeOverflow();
    list.classList.remove('overflow-x-auto');
    list.classList.add('overflow-hidden');

    const linkWidths = links.map((link) => link.getBoundingClientRect().width);
    const gap = parseFloat(window.getComputedStyle(list).columnGap) || 0;
    const totalWidth = linkWidths.reduce((total, width) => total + width, 0) + gap * (links.length - 1);

    if (totalWidth <= list.clientWidth) return;

    overflow.hidden = false;
    let usedWidth = 0;
    let visibleCount = 0;
    let overflowing = false;

    links.forEach((link, index) => {
      const itemWidth = linkWidths[index] + (index > 0 ? gap : 0);
      if (!overflowing && usedWidth + itemWidth <= list.clientWidth) {
        usedWidth += itemWidth;
        visibleCount += 1;
      } else {
        overflowing = true;
        panel.appendChild(link);
      }
    });

    button.setAttribute('aria-label', `Show ${links.length - visibleCount} more navigation links`);
  };

  button.addEventListener('click', () => {
    const opening = button.getAttribute('aria-expanded') === 'false';
    button.setAttribute('aria-expanded', String(opening));
    panel.hidden = !opening;
  });

  document.addEventListener('click', (event) => {
    if (!overflow.contains(event.target)) closeOverflow();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && button.getAttribute('aria-expanded') === 'true') {
      closeOverflow();
      button.focus();
    }
  });

  panel.addEventListener('click', (event) => {
    if (event.target.closest('a')) closeOverflow();
  });

  window.addEventListener('resize', updateOverflow);
  if (document.fonts) document.fonts.ready.then(updateOverflow);
  updateOverflow();
});
