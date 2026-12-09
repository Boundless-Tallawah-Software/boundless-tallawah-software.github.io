document.querySelectorAll('[data-mobile-navigation]').forEach((mobileNavigation) => {
  const list = mobileNavigation.querySelector('[data-mobile-nav-list]');
  const links = Array.from(mobileNavigation.querySelectorAll('[data-mobile-nav-link]'));
  const overflow = mobileNavigation.querySelector('[data-mobile-overflow]');
  const button = mobileNavigation.querySelector('[data-mobile-overflow-button]');
  const panel = mobileNavigation.querySelector('[data-mobile-overflow-panel]');
  const desktop = window.matchMedia('(min-width: 1280px)');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const previewStorageKey = 'mobile-navigation-preview-seen';
  let closeAnimation;
  let previewTimer;
  let previewCloseTimer;
  let previewSeen = false;

  try {
    previewSeen = sessionStorage.getItem(previewStorageKey) === 'true';
  } catch (error) {
    // The preview can still run when browser storage is unavailable.
  }

  const openOverflow = () => {
    if (closeAnimation) {
      closeAnimation.cancel();
      closeAnimation = undefined;
    }

    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');

    if (!reducedMotion.matches && panel.animate) {
      panel.animate(
        [
          { opacity: 0, transform: 'translateY(-8px)' },
          { opacity: 1, transform: 'translateY(0)' }
        ],
        { duration: 180, easing: 'ease-out' }
      );
    }
  };

  const closeOverflow = (animate = false) => {
    window.clearTimeout(previewCloseTimer);
    button.setAttribute('aria-expanded', 'false');

    if (closeAnimation) {
      closeAnimation.cancel();
      closeAnimation = undefined;
    }

    if (animate && !panel.hidden && !reducedMotion.matches && panel.animate) {
      closeAnimation = panel.animate(
        [
          { opacity: 1, transform: 'translateY(0)' },
          { opacity: 0, transform: 'translateY(-8px)' }
        ],
        { duration: 140, easing: 'ease-in' }
      );
      closeAnimation.addEventListener('finish', () => {
        panel.hidden = true;
        closeAnimation = undefined;
      }, { once: true });
    } else {
      panel.hidden = true;
    }
  };

  const previewOverflow = () => {
    if (previewSeen || reducedMotion.matches || desktop.matches || overflow.hidden || !panel.hasChildNodes()) return;

    previewSeen = true;
    try {
      sessionStorage.setItem(previewStorageKey, 'true');
    } catch (error) {
      // Storage is optional; the menu remains fully functional without it.
    }

    previewTimer = window.setTimeout(() => {
      if (desktop.matches || overflow.hidden || button.getAttribute('aria-expanded') === 'true') return;
      openOverflow();
      previewCloseTimer = window.setTimeout(() => closeOverflow(true), 1400);
    }, 350);
  };

  const updateOverflow = () => {
    if (desktop.matches) {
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
    window.clearTimeout(previewTimer);
    const opening = button.getAttribute('aria-expanded') === 'false';
    if (opening) openOverflow();
    else closeOverflow(true);
  });

  document.addEventListener('click', (event) => {
    window.clearTimeout(previewTimer);
    if (!overflow.contains(event.target)) closeOverflow(true);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && button.getAttribute('aria-expanded') === 'true') {
      window.clearTimeout(previewTimer);
      closeOverflow(true);
      button.focus();
    }
  });

  panel.addEventListener('click', (event) => {
    if (event.target.closest('a')) closeOverflow(true);
  });

  window.addEventListener('resize', updateOverflow);
  updateOverflow();
  if (document.fonts) {
    document.fonts.ready.then(() => {
      updateOverflow();
      previewOverflow();
    });
  } else {
    previewOverflow();
  }
});
