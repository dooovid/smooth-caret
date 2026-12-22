// Opt-in only. Use public pages in the disposable browser profile. Never type,
// submit, log in or interact with a consent / challenge page.
export const sites = {
  google: ['https://www.google.com/', 'textarea[name=q],input[name=q]'],
  'google-images': ['https://www.google.com/search?q=mountains&udm=2', 'textarea[name=q],input[name=q]', 900],
  wikipedia: ['https://www.wikipedia.org/', '#searchInput'],
  youtube: ['https://www.youtube.com/', 'input[name=search_query]'],
};

// Called in the isolated world so the site never gets the PNGs or test globals.
export async function focusPublicField(selector, scroll = 0) {
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  // Search results can render after the load event or reset scroll on hydration.
  for (let i = 0; i < 20; i++) {
    if (location.pathname.startsWith('/sorry/')) return 'Google challenge page';
    if (document.querySelector(selector) && document.documentElement.scrollHeight >= innerHeight + scroll) {
      if (!scroll) break;
      window.scrollTo(0, scroll);
      await wait(500);
      if (scrollY >= scroll / 2) break;
    }
    await wait(200);
  }
  if (scrollY < scroll / 2) return 'Could not scroll to the raised header';
  const el = [...document.querySelectorAll(selector)].find(input => {
    const r = input.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.width > 40 && r.height > 10 && hit === input;
  });
  if (!el) return 'No uncovered search field. Check for a consent prompt, challenge or layout change.';
  globalThis.field = el;
  el.style.caretColor = 'red';
  el.style.caretAnimation = 'manual';
  el.focus({ preventScroll: true });
  el.setSelectionRange(el.value.length, el.value.length);
  await wait(300);
}
