// Smooth Caret: draws a gliding caret over whichever text field has focus.
//
// Where the caret is:
// - contenteditable: the Selection API hands back the caret's rect in viewport
//   coordinates (range.getClientRects()), with every wrapper, padding,
//   transform and scroll offset on the page already applied by the browser.
// - <input>/<textarea>: their text lives in a closed UA shadow tree that ranges
//   can't reach. We copy the field's text-layout styles onto a hidden "mirror"
//   div with the same content width, let the browser lay the same text out
//   there, and read the rect of the character at the caret. That gives the
//   caret's offset inside the field's padding box, and the field's own
//   getBoundingClientRect() puts it on the page. Wrappers and ancestor padding
//   never enter the math.
//
// The caret animates in the field's unscrolled content space, so scrolling the
// page or the field moves it rigidly with the text; only real caret movement
// (typing, clicking, arrow keys) glides.
(() => {
  'use strict';
  if (globalThis.__smoothCaretLoaded) return;
  globalThis.__smoothCaretLoaded = true;

  const DEFAULTS = {
    enabled: true,
    disabledSites: [],
    colorMode: 'auto', // 'auto' uses the field's own caret color
    color: '#00a6ff', // any CSS color, alpha included
    duration: 150, // ms the caret takes to arrive; 0 jumps
    easing: 'ease-out', // see step()
    width: 2,
    blink: true,
    rainbow: false, // cycle the hue of `color`, see rainbowColor(); paused under 'auto'
    rainbowSpeed: 3, // 1 is a 10s lap round the hue wheel, 10 is 1s
  };
  const TEST = !!globalThis.__SMOOTHCARET_TEST__;
  // The extension's chrome.*, or the stand-in dev/inject/build.mjs passes in when
  // this runs pasted into a page.
  const ext = typeof chrome !== 'undefined' ? chrome : undefined;
  const SELECTED = { selected: true };
  const site = topHostname();
  let settings = { ...DEFAULTS };

  // Text-layout properties the mirror copies from the field. Anything that can
  // change where a glyph lands or where a line wraps.
  const MIRROR_PROPS = [
    'direction', 'unicode-bidi', 'writing-mode',
    'font-family', 'font-size', 'font-style', 'font-weight', 'font-stretch',
    'font-variant', 'font-variant-caps', 'font-variant-ligatures', 'font-variant-numeric',
    'font-variant-east-asian', 'font-variant-alternates', 'font-feature-settings',
    'font-variation-settings', 'font-kerning', 'font-optical-sizing', 'font-size-adjust',
    'font-synthesis', 'line-height', 'letter-spacing', 'word-spacing', 'text-transform',
    'text-indent', 'text-align', 'text-align-last', 'text-justify', 'text-rendering',
    'tab-size', 'word-break', 'overflow-wrap', 'line-break', 'hyphens',
    'white-space-collapse', 'text-wrap-mode', 'text-wrap-style', 'text-autospace',
    'text-spacing-trim', '-webkit-text-security', 'text-box-trim', 'text-box-edge',
    // The language, from lang attributes. It picks the font for Chinese and
    // Japanese, where words are hyphenated, and how letters are uppercased.
    '-webkit-locale',
  ];
  // The host is a 0x0 box CSS-anchored to the top-left of whatever element has
  // focus (see the :focus rule in ensureBuilt). Chrome keeps anchored boxes
  // glued to their anchor as pages and scroll containers scroll, on its own
  // scrolling thread, so the caret moves with the text before this script's
  // next frame runs. Where anchoring isn't available the host sits at 0,0 and
  // the frame loop places everything, as before.
  const HOST_CSS = [
    'all:initial', 'display:block', 'position:fixed', 'left:0', 'top:0', 'right:auto', 'bottom:auto',
    // The default anchor (position-anchor), not a name inside anchor(): Chrome
    // only applies its scroll tracking to the default anchor.
    'position-anchor:--smooth-caret', 'left:anchor(left, 0px)', 'top:anchor(top, 0px)',
    'position-visibility:always', 'width:0', 'height:0',
    'max-width:none', 'max-height:none', 'margin:0', 'padding:0', 'border:0',
    'background:transparent', 'overflow:visible', 'pointer-events:none',
    'z-index:0', 'visibility:visible', 'opacity:1', 'transform:none',
    'filter:none', 'clip-path:none', 'contain:none',
  ].map((d) => d + '!important').join(';');
  // When the host is promoted to a popover (for fields inside a modal dialog,
  // open popover or fullscreen element), it gets a ::backdrop, and a page rule
  // written as plain `::backdrop { … }` for its dialogs would paint it over the
  // whole page. Inline styles can't reach a pseudo-element; an !important rule
  // from inside the shadow tree can, and it beats the page's.
  const SHADOW_CSS = `
    :host::backdrop { display: none !important; }
    @media print { :host { display: none !important; } }
    .clip { position: absolute; left: 0; top: 0; width: 0; height: 0; overflow: hidden;
            opacity: 0; transition: opacity .12s ease; }
    .clip.on { opacity: 1; }
    .clip.occluded { visibility: hidden; }
    .caret { position: absolute; left: 0; top: 0; width: 2px; height: 0;
             border-radius: 1px; will-change: transform; }
    .unit { position: absolute; left: 0; top: 0; width: 100px; height: 100px; visibility: hidden; }
  `;
  // The second rule reaches inside the field: a caret-color set on an element
  // in it beats the one it would inherit, and claude.ai sets one on the line
  // with the caret (see isClaudeComposer). Only the field itself is the
  // anchor. The third hides claude.ai's drawn caret while ours is drawn.
  // Opacity rather than display, so it keeps the box their script measures and
  // scrolls into view.
  const HIDE_CSS = ':focus{caret-color:transparent!important;anchor-name:--smooth-caret}'
    + ':focus *{caret-color:transparent!important}'
    + '[data-text-editor-root]:focus-within>[data-text-editor-layer]>[data-caret]{opacity:0!important}';
  const BLINK = [
    { opacity: 1 }, { opacity: 1, offset: 0.5 }, { opacity: 0, offset: 0.6 },
    { opacity: 0, offset: 0.9 }, { opacity: 1 },
  ];

  let host, clipEl, caretEl, mirrorEl, mirrorText, barEl, unitEl, hideStyle, hideSheet, blinkAnim;
  let hostAt = null; // the host's rect on the last frame, see pinHost()
  let pinned = false;
  let anchored = true; // see syncAnchor()
  let unit = { x: 1, y: 1 }; // see readUnit()
  let rebuilds = 0; // see keepAttached()
  let hostTopLayer = false;
  let hostZ = 0;
  let active = null;
  let rafId = 0;
  let shown = false;
  let occluded = false;
  let lastClip = '';
  let lastCaret = '';
  let lastMirrorCss = '';
  let nativeBar = { key: '', w: 0 }; // the browser's own scrollbar thickness, see scrollbarWidth()
  const bars = new WeakMap(); // field -> its scrollbar's thickness, as last worked out
  let keepNative = false;
  let paused = false; // test hook only
  let rainbowBase = null;
  let parseCtx = null;
  let graphemes = null;
  let editableBidi = {};
  const probe = document.createRange();

  // ---------- overlay ----------

  // One fixed host with a closed shadow root. Normally it stays out of the top
  // layer at the focused field's root stacking-context z-index, so tooltips,
  // hover cards, popovers and modals painted above the field naturally cover
  // the caret too. When the field itself lives inside a top-layer element
  // (modal <dialog>, open [popover], fullscreen), the host is promoted to a
  // manual popover so it can paint above that top-layer container.
  function ensureBuilt() {
    if (!host) {
      host = document.createElement('smooth-caret-overlay');
      host.style.cssText = HOST_CSS;
      const shadow = host.attachShadow({ mode: 'closed' });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(SHADOW_CSS);
      shadow.adoptedStyleSheets = [sheet];
      clipEl = document.createElement('div');
      clipEl.className = 'clip';
      caretEl = document.createElement('div');
      caretEl.className = 'caret';
      clipEl.append(caretEl);
      mirrorEl = document.createElement('div');
      mirrorText = document.createTextNode('');
      mirrorEl.append(mirrorText);
      barEl = document.createElement('div');
      unitEl = document.createElement('div');
      unitEl.className = 'unit';
      // For text-transform: capitalize, Chrome looks at the text laid out before
      // to tell whether a word starts here, and finds the page's last text. An
      // empty block in between makes the mirror's text start afresh.
      const fence = document.createElement('div');
      shadow.append(clipEl, fence, mirrorEl, barEl, unitEl);
      blinkAnim = caretEl.animate(BLINK, { duration: 1100, iterations: Infinity, easing: 'ease-in-out' });
      applyBlink();

      // While enabled, this hides the native caret of whatever has focus and
      // everything inside it, and makes it the overlay's anchor. Shadow hosts
      // match :focus too, and caret-color inherits into their shadow trees.
      hideStyle = document.createElement('style');
      hideStyle.textContent = HIDE_CSS;
    }
    const root = document.documentElement;
    if (!host.isConnected) root.append(host);
    if (!hideStyle.isConnected && !hideSheet?.constructed) {
      root.append(hideStyle);
      hideSheet = hideStyle.sheet;
      // A page whose CSP forbids inline styles (one this was pasted into, not
      // an extension's isolated world) leaves the <style> empty. A constructed
      // sheet isn't inline, so it still applies.
      if (!hideSheet?.cssRules.length) {
        hideStyle.remove();
        hideSheet = new CSSStyleSheet();
        hideSheet.replaceSync(HIDE_CSS);
        hideSheet.constructed = true;
      }
      hideSheet.disabled = true;
    }
    if (hideSheet.constructed && !document.adoptedStyleSheets.includes(hideSheet)) {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, hideSheet];
    }
  }

  function matchesSafe(el, sel) {
    try {
      return el.matches(sel);
    } catch {
      return false;
    }
  }

  function inTopLayer(el) {
    for (let n = el; n; n = flatParent(n)) {
      if (matchesSafe(n, ':modal') || matchesSafe(n, ':popover-open') || matchesSafe(n, ':fullscreen')) return true;
    }
    return false;
  }

  function createsStackingContext(cs) {
    if (cs.position === 'fixed' || cs.position === 'sticky') return true;
    if (cs.isolation === 'isolate' || num(cs.opacity) < 1 || cs.mixBlendMode !== 'normal') return true;
    if (cs.transform !== 'none' || cs.filter !== 'none' || cs.perspective !== 'none' || cs.clipPath !== 'none') return true;
    if (cs.scale && cs.scale !== 'none') return true;
    if (cs.rotate && cs.rotate !== 'none') return true;
    if (cs.translate && cs.translate !== 'none') return true;
    if (cs.backdropFilter && cs.backdropFilter !== 'none') return true;
    if (cs.maskImage && cs.maskImage !== 'none') return true;
    if (cs.webkitMaskImage && cs.webkitMaskImage !== 'none') return true;
    if (cs.offsetPath && cs.offsetPath !== 'none') return true;
    if (cs.viewTransitionName && cs.viewTransitionName !== 'none') return true;
    if (/\b(layout|paint|strict|content)\b/.test(cs.contain)) return true;
    if (cs.contentVisibility === 'auto' || cs.contentVisibility === 'hidden') return true;
    if (cs.willChange !== 'auto'
      && /\b(opacity|transform|scale|rotate|translate|filter|backdrop-filter|perspective|clip-path|mask|mask-image|mix-blend-mode|isolation|contain|offset-path)\b/.test(cs.willChange)) {
      return true;
    }
    return false;
  }

  function isFlexOrGridParent(n) {
    for (let p = flatParent(n); p; p = flatParent(p)) {
      const d = getComputedStyle(p).display;
      if (d === 'contents') continue;
      return d === 'flex' || d === 'inline-flex' || d === 'grid' || d === 'inline-grid';
    }
    return false;
  }

  // The z-index of el's outermost stacking context inside the root stacking
  // context (<html>), or 0 if el paints at level 0. Placing host at this
  // z-index (after <body>) keeps it above el while letting any higher root
  // stacking context (portaled tooltips, popovers, sticky headers, modals)
  // paint over it naturally.
  function rootZIndex(el) {
    const chain = [];
    const root = document.documentElement;
    for (let n = el; n && n !== root; n = flatParent(n)) chain.push(n);
    for (let i = chain.length - 1; i >= 0; i--) {
      const n = chain[i];
      const cs = getComputedStyle(n);
      if (cs.display === 'contents') continue;
      if (cs.zIndex !== 'auto' && (cs.position !== 'static' || isFlexOrGridParent(n))) {
        const z = parseInt(cs.zIndex, 10);
        if (!Number.isNaN(z)) return z;
      }
      if (createsStackingContext(cs)) return 0;
    }
    return 0;
  }

  function documentNodeOf(el) {
    let cur = el;
    for (;;) {
      const root = cur.getRootNode();
      if (!root.host) return cur;
      cur = root.host;
    }
  }

  // Top-layer order is "most recently shown wins", so re-show on activation
  // when the field is inside a top-layer element, and leave the top layer
  // whenever the field is in the normal document layer.
  function bumpTopLayer() {
    if (typeof host.showPopover !== 'function') return false;
    try {
      if (!host.hasAttribute('popover')) host.setAttribute('popover', 'manual');
      if (host.matches(':popover-open')) host.hidePopover();
      host.showPopover();
      return true;
    } catch {
      // Not supported here, or the host was detached. Plain z-index still works.
      return false;
    }
  }

  function syncLayer(el, forceBump) {
    const top = inTopLayer(el);
    if (top) {
      if (!hostTopLayer || forceBump) hostTopLayer = bumpTopLayer();
      if (hostZ !== 2147483647) {
        hostZ = 2147483647;
        host.style.setProperty('z-index', '2147483647', 'important');
      }
      return;
    }
    if (hostTopLayer || host.hasAttribute('popover')) {
      try {
        if (host.matches(':popover-open')) host.hidePopover();
      } catch {
        // Ignore if detached or unsupported.
      }
      host.removeAttribute('popover');
      hostTopLayer = false;
    }
    const z = rootZIndex(el);
    if (z !== hostZ) {
      hostZ = z;
      host.style.setProperty('z-index', String(z), 'important');
    }
    // Keep host after el in document order so equal z-index still paints above el.
    const docEl = documentNodeOf(el);
    if (docEl.getRootNode() === document && (host.compareDocumentPosition(docEl) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      document.documentElement.append(host);
    }
  }

  function setHide(on) {
    if (hideSheet) hideSheet.disabled = !on || keepNative;
  }

  // The page may anchor something of its own to the field, a suggestion list
  // say. Our rule would take that anchor-name away, so it lists the page's
  // names too. Read while our rule is off. For a field in a shadow root the
  // rule applies to the outermost host.
  function shareAnchor(el) {
    const own = getComputedStyle(documentNodeOf(el)).getPropertyValue('anchor-name');
    const names = own && own !== 'none' ? own + ', --smooth-caret' : '--smooth-caret';
    const rule = hideSheet.cssRules[0];
    if (rule && rule.style.getPropertyValue('anchor-name') !== names) rule.style.setProperty('anchor-name', names);
    return names;
  }

  // A page can drop the overlay while a field has focus: a framework that takes
  // over the whole document removes what it doesn't know. The native caret is
  // hidden, so there'd be none at all. This puts it back, unless the page keeps
  // at it. Then the field goes back to Chrome.
  function keepAttached(st) {
    if (host.isConnected && (hideStyle.isConnected || hideSheet.constructed)) return true;
    if (++rebuilds > 50) {
      deactivate();
      return false;
    }
    ensureBuilt();
    shareAnchor(st.el);
    setHide(true);
    syncLayer(st.el, true);
    return true;
  }

  // How big one CSS pixel of the overlay is on screen. More or less than 1 when
  // the page zooms or scales <html>, which holds the overlay too.
  function readUnit() {
    const r = unitEl.getBoundingClientRect();
    const x = r.width / 100 || 1;
    const y = r.height / 100 || 1;
    if (Math.abs(x - unit.x) > 0.0005 || Math.abs(y - unit.y) > 0.0005) unit = { x, y };
  }

  // The caret fades out after focus leaves, but by then the :focus anchor has
  // moved to whatever took focus (the tab button you clicked) or gone with the
  // hiding rule, and the host would drop to 0,0. The fading caret would flash
  // in the page's top-left corner. So the host holds the spot it had on the
  // last frame until the next field takes it.
  function pinHost() {
    if (!hostAt) return;
    host.style.setProperty('left', hostAt.left + 'px', 'important');
    host.style.setProperty('top', hostAt.top + 'px', 'important');
    hostAt = null;
    pinned = true;
  }

  function unpinHost() {
    hostAt = null;
    if (!pinned) return;
    pinned = false;
    host.style.cssText = HOST_CSS;
    anchored = true;
    hostZ = 0;
  }

  // Chrome paints an anchored box in the wrong place when the anchor is in a
  // position: sticky element that's shifted inside a scroller with nothing to
  // scroll, like the message bar of an empty chat: it leaves the shift out.
  // Scrolling on any axis the element sticks on is enough to get it right.
  // getBoundingClientRect() still gives the right place, so it can't be
  // noticed from here or corrected for. In that case the host sits at 0,0 and
  // the frame loop places the caret by itself. Everywhere else the anchor
  // stays, since it's what keeps the caret with the text while scrolling. The
  // scroll range is read every frame because it changes under a focused field:
  // the first messages in that chat fill it up.
  function syncAnchor(st) {
    const on = !st.stickies.some(losesShift);
    if (on === anchored) return;
    anchored = on;
    host.style.setProperty('left', on ? 'anchor(left, 0px)' : '0', 'important');
    host.style.setProperty('top', on ? 'anchor(top, 0px)' : '0', 'important');
  }

  function losesShift({ scroller: s, x, y, scrollsX, scrollsY }) {
    return !s || !((x && scrollsX && s.scrollWidth > s.clientWidth)
      || (y && scrollsY && s.scrollHeight > s.clientHeight));
  }

  function setShown(on) {
    if (on === shown || !clipEl) return;
    shown = on;
    clipEl.classList.toggle('on', on);
  }

  function setOccluded(on) {
    if (on === occluded || !clipEl) return;
    occluded = on;
    clipEl.classList.toggle('occluded', on);
  }

  function place(l, t, w, h, x, y, cw, ch) {
    const clipKey = `${l},${t},${w},${h}`;
    if (clipKey !== lastClip) {
      lastClip = clipKey;
      const s = clipEl.style;
      s.left = l + 'px';
      s.top = t + 'px';
      s.width = w + 'px';
      s.height = h + 'px';
    }
    const caretKey = `${x},${y},${cw},${ch}`;
    if (caretKey !== lastCaret) {
      lastCaret = caretKey;
      const s = caretEl.style;
      s.transform = `translate(${x}px,${y}px)`;
      s.width = cw + 'px';
      s.height = ch + 'px';
    }
  }

  function restartBlink() {
    if (blinkAnim && settings.blink) blinkAnim.currentTime = 0;
  }

  function applyBlink() {
    if (!blinkAnim) return;
    if (settings.blink) {
      blinkAnim.play();
    } else {
      blinkAnim.pause();
      blinkAnim.currentTime = 0;
    }
  }

  // ---------- which element, and is it ours to draw ----------

  function shadowOf(el) {
    try {
      if (ext && ext.dom && ext.dom.openOrClosedShadowRoot) return ext.dom.openOrClosedShadowRoot(el);
    } catch {
      // Fall through to the open root.
    }
    return el.shadowRoot;
  }

  function deepActive() {
    let el = document.activeElement;
    for (;;) {
      const root = el && shadowOf(el);
      const inner = root && root.activeElement;
      if (!inner) return el;
      el = inner;
    }
  }

  // focusin and focusout don't leave a shadow tree when focus only moves
  // inside it: from the document's side the host had focus before and after.
  // So every shadow root on the way to the focused element gets its own
  // listeners, once. Focus coming into a host from outside does reach the
  // window's listeners, so evaluate() gets here before any move inside it.
  // (LinkedIn's chat: Send takes focus from the message box, the page gives
  // it back, and nothing outside the shadow root hears either.)
  const watchedRoots = new WeakSet();
  function watchShadowFocus() {
    let el = document.activeElement;
    for (;;) {
      const root = el && shadowOf(el);
      if (!root) return;
      if (!watchedRoots.has(root)) {
        watchedRoots.add(root);
        root.addEventListener('focusin', () => evaluate(), true);
        root.addEventListener('focusout', () => queueMicrotask(evaluate), true);
      }
      el = root.activeElement;
    }
  }

  function kindOf(el) {
    if (!el) return null;
    const tag = el.localName;
    if (tag === 'textarea') return el.readOnly || el.disabled ? null : 'field';
    // number and friends report selectionStart === null, so we can't know
    // where their caret is; those keep the native one. Email fields report it
    // too, but they're plain text fields while they have focus (see "email
    // fields" below), so by the time we get here they pass.
    if (tag === 'input') {
      return typeof el.selectionStart === 'number' && !el.readOnly && !el.disabled ? 'field' : null;
    }
    return el.isContentEditable ? 'editable' : null;
  }

  // claude.ai's message box hides the browser's caret (caret-color:
  // transparent) and has its own: a [data-caret] in a layer next to the text,
  // moved by its script. On the line with the caret it can also bring the
  // browser's back, with a zero-length animation that sets caret-color: auto
  // on that line. Unlike CodeMirror's, its text and selection are the
  // browser's own, so the caret is ours to draw like any contenteditable's, in
  // the text's color, and HIDE_CSS hides both of theirs. If claude.ai renames
  // these attributes, nothing matches and its own caret carries on.
  function isClaudeComposer(el) {
    const root = el.parentElement;
    return el.hasAttribute('data-text-editor') && !!root && root.hasAttribute('data-text-editor-root')
      && !!root.querySelector(':scope>[data-text-editor-layer]>[data-caret]');
  }

  function caretColorOf(cs) {
    const c = cs.caretColor;
    return !c || c === 'auto' || c === 'currentcolor' ? cs.color : c;
  }

  function alphaOf(color) {
    if (!color || color === 'transparent') return 0;
    const m = /\(([^)]*)\)/.exec(color);
    if (!m) return 1;
    const body = m[1];
    let a;
    if (body.includes('/')) a = body.split('/')[1];
    else if (body.split(',').length === 4) a = body.split(',')[3];
    else return 1;
    a = a.trim();
    const v = parseFloat(a) / (a.endsWith('%') ? 100 : 1);
    return Number.isNaN(v) ? 1 : v;
  }

  function num(v) {
    return parseFloat(v) || 0;
  }

  function isOn() {
    return settings.enabled && !(settings.disabledSites || []).includes(site);
  }

  function evaluate() {
    watchShadowFocus();
    const focused = deepActive();
    // Focus has left the email field, or we've been switched off. Losing
    // window focus doesn't count: the field still has focus inside the page.
    if (email && (!isOn() || focused !== email.el)) stopEmail();
    if (emailPaused && focused !== emailPaused) emailPaused = null;
    const el = isOn() && (TEST || document.hasFocus()) ? focused : null;
    // Here rather than on focusin alone, for a field that had focus before we
    // were looking: one the page focused as it loaded, before this script ran.
    if (el) startEmail(el);
    if (active && active.el === el) {
      loop();
      return;
    }
    deactivate();
    // Turned down (the page draws its own caret, say), so it may as well be an
    // email field again.
    if (!activate(el) && email && email.el === el) stopEmail();
  }

  // Takes over el's caret if it's a field we can draw one for.
  function activate(el) {
    const kind = kindOf(el);
    if (!kind || rebuilds > 50) return false;
    ensureBuilt();

    // Read the page's own caret color with our hiding rule off. A transparent
    // caret means the page hides it on purpose and draws its own (CodeMirror,
    // Monaco, Ace, Google Docs), so we stay out of the way, except in
    // claude.ai's message box. So do tiny or invisible proxy fields that
    // editors use to capture keystrokes.
    setHide(false);
    const cs = getComputedStyle(el);
    const color = kind === 'editable' && isClaudeComposer(el) ? cs.color : caretColorOf(cs);
    const rect = el.getBoundingClientRect();
    if (alphaOf(color) === 0 || rect.width < 4 || rect.height < 4 || num(cs.opacity) < 0.05) return false;
    if (!isUpright(el, cs)) return false;
    shareAnchor(el);

    active = {
      el,
      kind,
      cs,
      color,
      textColor: cs.color,
      n: 0,
      clippers: clippers(el),
      stickies: stickies(el),
      chain: rootChain(el),
      clipSelf: kind === 'field' || cs.overflowX !== 'visible' || cs.overflowY !== 'visible',
      pos: null,
      tgt: null,
    };
    unpinHost();
    setOccluded(false);
    setHide(true);
    // Component styles inside a shadow tree can beat the document rule. Fall
    // back to an inline style, put back on blur.
    if (!keepNative && alphaOf(caretColorOf(cs)) !== 0) {
      active.inline = [el.style.getPropertyValue('caret-color'), el.style.getPropertyPriority('caret-color')];
      el.style.setProperty('caret-color', 'transparent', 'important');
    }
    // The press that's giving the field focus is also placing its caret.
    if (pressPath && isIn(pressPath, el)) aim(pressY);
    caretEl.style.background = colorFor(active);
    lastClip = lastCaret = '';
    syncLayer(el, true);
    loop();
    return true;
  }

  // Whether el was in the path of an event. A closed shadow root leaves its
  // insides out of the path; its host stands in for them.
  function isIn(path, el) {
    for (let n = el; n; n = n.getRootNode().host) if (path.includes(n)) return true;
    return false;
  }

  // Whether the field's text runs horizontally on screen, the right way up.
  // The caret is drawn as an upright bar, so vertical text and fields that are
  // rotated, skewed or mirrored keep the browser's own. Every ancestor's
  // transform counts together: chat lists that are flipped upside down flip
  // their messages back.
  function isUpright(el, cs) {
    if (!cs.writingMode.startsWith('horizontal')) return false;
    let m = null;
    for (let n = el; n; n = flatParent(n)) {
      const s = n === el ? cs : getComputedStyle(n);
      for (const [name, value] of [['', s.transform], ['scale', s.scale], ['rotate', s.rotate]]) {
        if (!value || value === 'none') continue;
        try {
          const parts = value.split(' ');
          const own = new DOMMatrix(!name ? value : name === 'scale' ? `scale3d(${parts[0]},${parts[1] ?? parts[0]},1)`
            : parts.length === 4 ? `rotate3d(${parts.join(',')})`
              : parts.length === 2 ? `rotate${parts[0].toUpperCase()}(${parts[1]})` : `rotate(${value})`);
          m = m ? own.multiply(m) : own;
        } catch {
          // A form this doesn't know. Taken as upright.
        }
      }
    }
    if (!m) return true;
    const flat = (v) => Math.abs(v) < 0.01;
    return m.m11 > 0 && m.m22 > 0 && [m.m12, m.m13, m.m14, m.m21, m.m23, m.m24].every(flat);
  }

  // The field's text color can change under a focused caret (a dark mode
  // switch), and the caret's with it.
  function followColor(st) {
    if (st.cs.color === st.textColor) return;
    if (st.color === st.textColor) st.color = st.cs.color;
    else {
      const was = st.el.style.getPropertyValue('caret-color');
      if (st.inline) st.el.style.setProperty('caret-color', ...st.inline);
      setHide(false);
      const now = caretColorOf(st.cs);
      if (alphaOf(now) > 0) st.color = now;
      setHide(true);
      if (st.inline) st.el.style.setProperty('caret-color', was, 'important');
    }
    st.textColor = st.cs.color;
    if (settings.colorMode !== 'custom') caretEl.style.background = st.color;
  }

  function deactivate() {
    if (!active) return;
    if (active.inline) active.el.style.setProperty('caret-color', ...active.inline);
    active = null;
    pinHost();
    setHide(false);
    setShown(false);
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function colorFor(st) {
    if (settings.colorMode !== 'custom') return st.color;
    return settings.rainbow ? rainbowColor() : settings.color;
  }

  // Keeps the saved color's saturation, brightness and opacity and turns its
  // hue with the wall clock. The popup uses the same formula, so the popup and
  // every tab show the same color at the same moment.
  function rainbowColor() {
    if (!rainbowBase) rainbowBase = toHsva(settings.color);
    const { h, s, v, a } = rainbowBase;
    const hue = (((h + (Date.now() / 1000) * (settings.rainbowSpeed / 10)) % 1) + 1) % 1;
    const f = (n) => {
      const k = (n + hue * 6) % 6;
      return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
    };
    return `rgba(${f(5)}, ${f(3)}, ${f(1)}, ${a})`;
  }

  function toHsva(css) {
    // Canvas normalizes any CSS color to #rrggbb or rgba(r, g, b, a). One
    // context, reused: settings can change every few frames during a drag.
    parseCtx ||= document.createElement('canvas').getContext('2d');
    parseCtx.fillStyle = '#000';
    parseCtx.fillStyle = css;
    const c = parseCtx.fillStyle;
    const [r, g, b, a = 1] = c[0] === '#'
      ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
      : c.match(/[\d.]+/g).map((n, i) => (i < 3 ? n / 255 : +n));
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    let h = 0;
    if (d) h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { h: h / 6, s: max ? d / max : 0, v: max, a };
  }

  // ---------- geometry ----------

  // The field's padding box: where it starts inside the border box, and its
  // size. For an <input>, newer Chrome answers clientLeft and clientWidth for
  // the inner editor (the part that scrolls sideways), so the left padding is
  // inside clientLeft and missing from clientWidth. Borders give the same box
  // on every version. Other elements keep client*, which leaves scrollbars out.
  function paddingBox(el, cs) {
    if (el.localName !== 'input') {
      return { cl: el.clientLeft, ct: el.clientTop, cw: el.clientWidth, ch: el.clientHeight };
    }
    const cl = num(cs.borderLeftWidth);
    const ct = num(cs.borderTopWidth);
    return {
      cl,
      ct,
      cw: Math.max(0, el.offsetWidth - cl - num(cs.borderRightWidth)),
      ch: Math.max(0, el.offsetHeight - ct - num(cs.borderBottomWidth)),
    };
  }

  // CSS transforms on any ancestor scale the field; the ratio of its on-screen
  // size to its layout size recovers that scale. The layout size only comes in
  // whole pixels, so half a pixel between the two is rounding and not a
  // scale: a field 590.4px wide isn't one of 590px scaled up, which put the
  // caret up to half a pixel out towards the field's far edge.
  function scaleOf(shown, laidOut) {
    return laidOut && Math.abs(shown - laidOut) > 0.5 ? shown / laidOut : 1;
  }

  function readBox(el, cs) {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      sx: scaleOf(r.width, el.offsetWidth),
      sy: scaleOf(r.height, el.offsetHeight),
      ...paddingBox(el, cs),
      sl: el.scrollLeft,
      st: el.scrollTop,
    };
  }

  function flatParent(n) {
    if (n.assignedSlot) return n.assignedSlot;
    const p = n.parentNode;
    if (!p) return null;
    if (p.nodeType === Node.DOCUMENT_FRAGMENT_NODE) return p.host || null;
    return p.nodeType === Node.ELEMENT_NODE ? p : null;
  }

  // Whether an ancestor with style cs is on the containing block chain of a box
  // with this position. Absolute and fixed boxes skip the ancestors below their
  // containing block.
  function holds(cs, pos) {
    if (pos !== 'fixed' && pos !== 'absolute') return true;
    if (pos === 'absolute' && cs.position !== 'static') return true;
    return cs.transform !== 'none' || cs.filter !== 'none' || cs.perspective !== 'none'
      || /paint|layout|strict|content/.test(cs.contain) || /transform|perspective|filter/.test(cs.willChange);
  }

  // The sticky boxes that move the field (itself included), each with the
  // scroller it sticks to and the axes it sticks on. No scroller means one in a
  // fixed box, which nothing scrolls. See syncAnchor().
  function stickies(el) {
    const list = [];
    let open = []; // still looking for their scroller
    const root = document.documentElement;
    const settle = (scroller, scrollsX, scrollsY) => {
      for (const s of open) Object.assign(s, { scroller, scrollsX, scrollsY });
      open = [];
    };
    let pos = 'static';
    for (let n = el; n && n !== root; n = flatParent(n)) {
      const cs = getComputedStyle(n);
      if (cs.display === 'contents' || !holds(cs, pos)) continue;
      pos = cs.position;
      // <body>'s overflow is the viewport's, unless <html> has its own.
      const viewport = n === document.body && getComputedStyle(root).overflowX === 'visible';
      if (open.length && !viewport && /auto|scroll|hidden/.test(cs.overflowX + cs.overflowY)) {
        settle(n, cs.overflowX !== 'hidden', cs.overflowY !== 'hidden');
      }
      if (pos === 'sticky') {
        const s = { x: cs.left !== 'auto' || cs.right !== 'auto', y: cs.top !== 'auto' || cs.bottom !== 'auto' };
        if (s.x || s.y) {
          list.push(s);
          open.push(s);
        }
      } else if (pos === 'fixed') {
        settle(null);
      }
    }
    settle(document.scrollingElement || root, true, true);
    return list;
  }

  // Ancestors whose overflow clips the field: scroll containers, overflow:hidden
  // wrappers.
  function clippers(el) {
    const list = [];
    let pos = getComputedStyle(el).position;
    const root = document.documentElement;
    for (let n = flatParent(el); n && n !== root && n !== document.body; n = flatParent(n)) {
      const cs = getComputedStyle(n);
      const isBlock = holds(cs, pos);
      const clips = cs.overflowX !== 'visible' || cs.overflowY !== 'visible' || /paint|strict|content/.test(cs.contain);
      if (isBlock && clips && cs.display !== 'contents' && cs.display !== 'inline') list.push(n);
      if (isBlock) pos = cs.position;
    }
    return list;
  }

  function clipBox(st, box) {
    // No viewport bound: the overlay scrolls with the page now, so a viewport
    // edge would go stale mid-scroll, and off-screen pixels don't show anyway.
    let l = -Infinity;
    let t = -Infinity;
    let r = Infinity;
    let b = Infinity;
    // A little horizontal slack so a caret sitting on a zero-padding edge isn't
    // sliced in half.
    const ex = settings.width + 1;
    const cut = (L, T, R, B) => {
      l = Math.max(l, L - ex);
      t = Math.max(t, T - 1);
      r = Math.min(r, R + ex);
      b = Math.min(b, B + 1);
    };
    if (st.clipSelf) {
      const x = box.left + box.cl * box.sx;
      const y = box.top + box.ct * box.sy;
      cut(x, y, x + box.cw * box.sx, y + box.ch * box.sy);
    }
    for (const a of st.clippers) {
      const ar = a.getBoundingClientRect();
      const sx = scaleOf(ar.width, a.offsetWidth);
      const sy = scaleOf(ar.height, a.offsetHeight);
      const x = ar.left + a.clientLeft * sx;
      const y = ar.top + a.clientTop * sy;
      cut(x, y, x + a.clientWidth * sx, y + a.clientHeight * sy);
    }
    // An editable that overflows freely has nothing clipping it; cap the box.
    const far = 4096;
    l = Math.max(l, box.left - far);
    t = Math.max(t, box.top - far);
    r = Math.min(r, box.left + box.cw * box.sx + far);
    b = Math.min(b, box.top + box.ch * box.sy + far);
    return r > l && b > t ? { l, t, r, b } : null;
  }

  const REPLACED_OCCLUDERS = new Set(['img', 'svg', 'canvas', 'video', 'iframe', 'embed', 'object']);

  function rootChain(el) {
    const chain = [];
    for (let cur = el; cur;) {
      const root = cur.getRootNode();
      chain.push([root, cur]);
      cur = root.host || null;
    }
    chain.reverse();
    return chain;
  }

  function isPaintOccluder(el) {
    const cs = getComputedStyle(el);
    const paints = alphaOf(cs.backgroundColor) >= 0.05
      || cs.backgroundImage !== 'none'
      || (cs.backdropFilter && cs.backdropFilter !== 'none')
      || REPLACED_OCCLUDERS.has(el.localName)
      || el.namespaceURI === 'http://www.w3.org/2000/svg';
    if (!paints) return false;
    let op = 1;
    for (let n = el; n; n = flatParent(n)) {
      const ncs = n === el ? cs : getComputedStyle(n);
      if (ncs.visibility !== 'visible') return false;
      op *= num(ncs.opacity);
      if (op < 0.05) return false;
    }
    return true;
  }

  function visibleYOf(el) {
    const r = el.getBoundingClientRect();
    let t = r.top;
    let b = r.bottom;
    for (const a of clippers(el)) {
      const ar = a.getBoundingClientRect();
      t = Math.max(t, ar.top);
      b = Math.min(b, ar.bottom);
    }
    return b > t ? { t, b } : null;
  }

  // Finds visible occluders painted in front of the field at viewport point
  // (x, y) that our host's own stacking layer can't sit behind (same stacking
  // context, same z-index, sticky headers, overlays inside the same modal).
  // Overlays already above host via Layer 1 (higher root z-index or top layer)
  // are skipped so the browser composites them natively (preserving rounded
  // corners, shadows and backdrop-filter blur).
  function occluderAt(chain, x, y) {
    let top = Infinity;
    let bot = -Infinity;
    for (const [root, target] of chain) {
      if (typeof root.elementsFromPoint !== 'function') return null;
      // Nearly always the field itself is on top. The single-element hit test
      // stops at the first hit, so check that before listing everything here.
      const first = root.elementFromPoint(x, y);
      if (!first) break;
      if (first === target || target.contains(first) || first.contains(target)) continue;
      const hits = root.elementsFromPoint(x, y);
      let reached = false;
      for (const hit of hits) {
        if (hit === target || target.contains(hit) || hit.contains(target)) {
          reached = true;
          break;
        }
        if (hit.getRootNode() !== root) break;
        if (!hostTopLayer && (inTopLayer(hit) || rootZIndex(hit) > hostZ)) continue;
        if (!isPaintOccluder(hit)) continue;
        const yr = visibleYOf(hit);
        if (yr) {
          top = Math.min(top, yr.t);
          bot = Math.max(bot, yr.b);
        }
      }
      if (top < bot) return { t: top, b: bot };
      if (!reached) break;
    }
    return null;
  }

  // Clips the caret vertically against same-layer occluders at its position, or
  // returns null if the entire caret is covered.
  function clipOcclusion(st, box, clip, vx, vy, w, ch) {
    const cx = vx + w / 2;
    const top = Math.max(vy, clip.t);
    const bot = Math.min(vy + ch, clip.b);
    if (bot <= top || vx + w <= clip.l || vx >= clip.r) return clip;
    // Clamp the probe horizontally inside the field when the caret sits on a
    // zero-padding edge (clipBox allows `ex` px of horizontal slack).
    let px = cx;
    const ex = settings.width + 1;
    if (px < box.left + 0.5 && px >= box.left - ex) px = Math.min(box.left + 0.5, box.right - 0.5);
    else if (px > box.right - 0.5 && px <= box.right + ex) px = Math.max(box.right - 0.5, box.left + 0.5);
    if (px < 0 || px >= innerWidth) return clip;
    const vTop = Math.max(top, 0);
    const vBot = Math.min(bot, innerHeight);
    if (vBot - vTop < 1) return clip;

    const yTop = Math.min(vTop + 1, (vTop + vBot) / 2);
    const yBot = Math.max(vBot - 1, (vTop + vBot) / 2);
    const topOcc = occluderAt(st.chain, px, yTop);
    const botOcc = yBot > yTop ? occluderAt(st.chain, px, yBot) : topOcc;
    if (!topOcc && !botOcc) return clip;

    let t = clip.t;
    let b = clip.b;
    if (topOcc && botOcc) {
      if (topOcc.b >= botOcc.t) return null;
      t = Math.max(t, topOcc.b);
      b = Math.min(b, botOcc.t);
      if (b - t < 1 || occluderAt(st.chain, px, (t + b) / 2)) return null;
    } else if (topOcc) {
      t = Math.max(t, topOcc.b);
    } else {
      b = Math.min(b, botOcc.t);
    }
    return b > t ? { l: clip.l, t, r: clip.r, b } : null;
  }

  function firstRect(rects) {
    for (const r of rects) if (r.height > 0) return r;
    return null;
  }

  function lastRect(rects) {
    for (let i = rects.length - 1; i >= 0; i--) if (rects[i].height > 0) return rects[i];
    return null;
  }

  // ---------- right-to-left text ----------
  //
  // In plain left-to-right text a caret offset has one place: between the
  // character before it and the one after. Where right-to-left text (Hebrew,
  // Arabic...) meets left-to-right text, those two characters aren't next to
  // each other on screen, so one offset has two places: after the character
  // before it, or before the character after it, each in its own direction.
  // Chrome picks one by the bidi levels of the text around it, mostly the
  // side that runs in the line's own direction. Hebrew typed into a plain
  // search box is the common case: the field is left-to-right, so at offset 0
  // the caret sits at the left end of the line, while the first letter is at
  // the right end of the Hebrew. Reading the character after the caret, as
  // left-to-right text can, puts it a whole line of text away.
  //
  // So the caret needs bidi levels, which Chrome works out but doesn't share.
  // bidiLevels() resolves them per the Unicode Bidirectional Algorithm (UAX #9),
  // explicit embeddings and isolates included (typed as control characters, or
  // set with CSS direction and unicode-bidi), and bidiCaretX() picks the side
  // the way Chrome does. Text without a single
  // right-to-left character, in a left-to-right field, never comes here.

  // Right-to-left letters, and the controls that can turn left-to-right
  // letters around (RLE, RLO, RLI, FSI).
  const RTL_CHARS = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u200f\u061c\u202b\u202e\u2067\u2068]|[\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;
  const BIDI_TESTS = [
    ['B', /[\n\r\x1c-\x1e\x85\u2029]/],
    ['S', /[\t\x0b\x1f]/],
    ['WS', /[ \f\u1680\u2000-\u200a\u2028\u205f\u3000]/],
    ['LRE', /\u202a/], ['RLE', /\u202b/], ['PDF', /\u202c/], ['LRO', /\u202d/], ['RLO', /\u202e/],
    ['LRI', /\u2066/], ['RLI', /\u2067/], ['FSI', /\u2068/], ['PDI', /\u2069/],
    ['EN', /[0-9\xb2\xb3\xb9\u06f0-\u06f9\u2070\u2074-\u2079\u2080-\u2089\u2488-\u249b\uff10-\uff19]|[\u{1d7ce}-\u{1d7ff}]/u],
    ['AN', /[\u0600-\u0605\u0660-\u0669\u066b\u066c\u06dd\u0890\u0891\u08e2]|[\u{10e60}-\u{10e7e}]/u],
    ['ES', /[+\-\u207a\u207b\u208a\u208b\u2212\ufb29\ufe62\ufe63\uff0b\uff0d]/],
    ['CS', /[,./:\xa0\u060c\u202f\u2044\ufe50\ufe52\ufe55\uff0c\uff0e\uff0f\uff1a]/],
    ['ET', /[#$%\xa2-\xa5\xb0\xb1\u058f\u0609\u060a\u066a\u09f2\u09f3\u0e3f\u17db\u2030-\u2034\u20a0-\u20cf\u212e\u2213\ufe5f\ufe69\ufe6a\uff03-\uff05\uffe0\uffe1\uffe5\uffe6]/],
    ['NSM', /[\p{Mn}\p{Me}]/u],
    ['BN', /[\x00-\x08\x0e-\x1b\x7f-\x84\x86-\x9f\xad\u180e\u200b-\u200d\u2060-\u2064\u206a-\u206f\ufeff]/],
    // Left-to-right marks, and symbols that are left-to-right though they
    // aren't letters: circled letters and the regional indicators flags are
    // made of.
    ['L', /[\u200e\u24b6-\u24e9]|[\u{1f1e6}-\u{1f1ff}]/u],
    ['AL', /[\u0600-\u07bf\u0860-\u08ff\ufb50-\ufdff\ufe70-\ufefc\u061c]|[\u{10d00}-\u{10d3f}\u{10f30}-\u{10f6f}\u{1ec70}-\u{1ecbf}\u{1ed00}-\u{1ed4f}\u{1ee00}-\u{1eeff}]/u],
    ['R', /[\u0590-\u05ff\u07c0-\u085f\ufb1d-\ufb4f\u200f]|[\u{10800}-\u{10cff}\u{10d40}-\u{10f2f}\u{10f70}-\u{10fff}\u{1e800}-\u{1ec6f}\u{1ecc0}-\u{1ecff}\u{1ed50}-\u{1edff}\u{1ef00}-\u{1efff}]/u],
    ['L', /[\p{L}\p{Mc}\p{Nd}\p{Nl}\p{Co}]/u],
  ];

  // Paired brackets (Bidi_Paired_Bracket), opening then closing. Both forms
  // of the angle brackets count as one pair, as Unicode says.
  const BRACKETS = new Map();
  '()[]{}\u0f3a\u0f3b\u0f3c\u0f3d\u169b\u169c\u2045\u2046\u207d\u207e\u208d\u208e\u2308\u2309\u230a\u230b'
    .concat('\u2329\u232a\u2768\u2769\u276a\u276b\u276c\u276d\u276e\u276f\u2770\u2771\u2772\u2773\u2774\u2775')
    .concat('\u27c5\u27c6\u27e6\u27e7\u27e8\u27e9\u27ea\u27eb\u27ec\u27ed\u27ee\u27ef\u2983\u2984\u2985\u2986')
    .concat('\u2987\u2988\u2989\u298a\u298b\u298c\u298d\u2990\u298f\u298e\u2991\u2992\u2993\u2994\u2995\u2996')
    .concat('\u2997\u2998\u29d8\u29d9\u29da\u29db\u29fc\u29fd\u2e22\u2e23\u2e24\u2e25\u2e26\u2e27\u2e28\u2e29')
    .concat('\u2e55\u2e56\u2e57\u2e58\u2e59\u2e5a\u2e5b\u2e5c\u3008\u3009\u300a\u300b\u300c\u300d\u300e\u300f')
    .concat('\u3010\u3011\u3014\u3015\u3016\u3017\u3018\u3019\u301a\u301b\ufe59\ufe5a\ufe5b\ufe5c\ufe5d\ufe5e')
    .concat('\uff08\uff09\uff3b\uff3d\uff5b\uff5d\uff5f\uff60\uff62\uff63')
    .replace(/[^]{2}/g, (pair) => {
      const id = pair === '\u2329\u232a' ? '\u3008' : pair[0];
      BRACKETS.set(pair[0], { id, open: true });
      BRACKETS.set(pair[1], { id, open: false });
      return '';
    });
  BRACKETS.get('\u3008').id = BRACKETS.get('\u3009').id = '\u3008';

  // Bidi classes seen so far, by code. The tests are slow on a long text.
  const seenClasses = [];

  function bidiClass(ch) {
    const code = ch.length === 1 ? ch.charCodeAt(0) : -1;
    if (seenClasses[code]) return seenClasses[code];
    let found = 'ON';
    for (const [cls, re] of BIDI_TESTS) {
      if (!re.test(ch)) continue;
      found = cls;
      break;
    }
    if (code >= 0) seenClasses[code] = found;
    return found;
  }

  // Whether text needs the bidi path at all. Left-to-right text without a
  // single right-to-left character lays out in logical order, as it always did.
  function needsBidi(text, rtl) {
    return rtl || RTL_CHARS.test(text);
  }

  // How a field or block sets the direction of its text, from its computed
  // style: rtl, plaintext (each paragraph takes its direction from its first
  // strong character, as unicode-bidi: plaintext does), and override ('L' or
  // 'R' when unicode-bidi: bidi-override or isolate-override turns every
  // character the block's way).
  function paraStyle(cs) {
    const rtl = cs.direction === 'rtl';
    const ub = cs.getPropertyValue('unicode-bidi');
    return { rtl, plaintext: /plaintext/.test(ub), override: /override/.test(ub) ? (rtl ? 'R' : 'L') : null };
  }

  // Bidi level of every UTF-16 unit in the paragraph of text holding offset
  // k, laid out as `para` says (the rest of the array is left at 0).
  function bidiLevels(text, k, para) {
    const levels = new Uint8Array(text.length);
    const start = text.lastIndexOf('\n', k - 1) + 1;
    let end = text.indexOf('\n', k);
    if (end < 0) end = text.length;
    paragraphLevels(text, start, end, para, levels);
    return levels;
  }

  const ISOLATES = { LRI: 1, RLI: 1, FSI: 1 };

  const EMBEDS = { LRE: 1, RLE: 1, LRO: 1, RLO: 1 };

  // The paragraph's characters (code points): where each starts in the text,
  // its bidi class, and for each isolate initiator the matching PDI (BD9).
  function paragraphChars(text, from, to) {
    const at = [];
    const types = [];
    for (let i = from; i < to;) {
      const cp = text.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      at.push(i);
      types.push(bidiClass(ch));
      i += ch.length;
    }
    const pdi = new Int32Array(types.length).fill(-1);
    const open = [];
    types.forEach((t, i) => {
      if (ISOLATES[t]) open.push(i);
      else if (t === 'PDI' && open.length) pdi[open.pop()] = i;
    });
    return { at, types, pdi };
  }

  // P2, P3: the direction of the first strong character from i to end,
  // skipping isolates; 0 (left to right), 1, or null if there's none.
  function firstStrong(types, pdi, i, end) {
    for (; i < end; i++) {
      const t = types[i];
      if (t === 'L') return 0;
      if (t === 'R' || t === 'AL') return 1;
      if (ISOLATES[t]) {
        if (pdi[i] < 0) return null;
        i = pdi[i];
      }
    }
    return null;
  }

  // The Unicode Bidirectional Algorithm (UAX #9) for one paragraph, from
  // explicit embeddings, overrides and isolates (X1-X10) to the levels (I1,
  // I2, L1). Chrome runs ICU's, which this matches for what reaches a text
  // field or an editable.
  function paragraphLevels(text, from, to, para, levels) {
    const { at, types, pdi } = paragraphChars(text, from, to);
    const n = types.length;
    let base = para.rtl ? 1 : 0;
    if (para.plaintext) base = firstStrong(types, pdi, 0, n) ?? base;

    // X1-X9: explicit levels. Embedding and override controls, and boundary
    // neutrals (zero-width spaces, joiners...), are then left out of the rules.
    const t = types.slice();
    const lev = new Uint8Array(n);
    const removed = new Uint8Array(n);
    const stack = [{ level: base, override: para.override, isolate: false }];
    let overflowIsolates = 0;
    let overflowEmbeds = 0;
    let validIsolates = 0;
    const deeper = (level, rtl) => (rtl ? (level + 1) | 1 : (level + 2) & ~1);
    for (let i = 0; i < n; i++) {
      const ty = types[i];
      const top = stack[stack.length - 1];
      lev[i] = top.level;
      if (EMBEDS[ty]) {
        removed[i] = 1;
        const level = deeper(top.level, ty[0] === 'R');
        if (level <= 125 && !overflowIsolates && !overflowEmbeds) {
          stack.push({ level, override: ty[2] === 'O' ? ty[0] : null, isolate: false });
        } else if (!overflowIsolates) overflowEmbeds++;
      } else if (ISOLATES[ty]) {
        if (top.override) t[i] = top.override;
        const rtl = ty === 'FSI' ? firstStrong(types, pdi, i + 1, pdi[i] < 0 ? n : pdi[i]) === 1 : ty === 'RLI';
        const level = deeper(top.level, rtl);
        if (level <= 125 && !overflowIsolates && !overflowEmbeds) {
          validIsolates++;
          stack.push({ level, override: null, isolate: true });
        } else overflowIsolates++;
      } else if (ty === 'PDI') {
        if (overflowIsolates) overflowIsolates--;
        else if (validIsolates) {
          overflowEmbeds = 0;
          while (!stack[stack.length - 1].isolate) stack.pop();
          stack.pop();
          validIsolates--;
        }
        const now = stack[stack.length - 1];
        lev[i] = now.level;
        if (now.override) t[i] = now.override;
      } else if (ty === 'PDF') {
        removed[i] = 1;
        if (overflowIsolates) {
          // nothing
        } else if (overflowEmbeds) overflowEmbeds--;
        else if (!top.isolate && stack.length > 1) stack.pop();
      } else if (ty === 'BN') removed[i] = 1;
      else if (top.override) t[i] = top.override;
    }

    // X10: runs of one level, chained across isolates into isolating run
    // sequences, each resolved on its own.
    const runs = [];
    for (let i = 0, run = null; i < n; i++) {
      if (removed[i]) continue;
      if (run && lev[i] === lev[run[run.length - 1]]) run.push(i);
      else runs.push((run = [i]));
    }
    const runAt = new Map(runs.map((r) => [r[0], r]));
    const matched = new Set();
    for (let i = 0; i < n; i++) if (ISOLATES[types[i]] && pdi[i] >= 0) matched.add(pdi[i]);
    const prevLevel = (i) => {
      for (let j = i - 1; j >= 0; j--) if (!removed[j]) return lev[j];
      return base;
    };
    const nextLevel = (i) => {
      for (let j = i + 1; j < n; j++) if (!removed[j]) return lev[j];
      return base;
    };
    for (const run of runs) {
      if (types[run[0]] === 'PDI' && matched.has(run[0])) continue;
      const s = run.slice();
      for (let last = s[s.length - 1]; ISOLATES[types[last]] && pdi[last] >= 0 && runAt.has(pdi[last]); last = s[s.length - 1]) {
        s.push(...runAt.get(pdi[last]));
      }
      const level = lev[s[0]];
      const last = s[s.length - 1];
      const sos = Math.max(level, prevLevel(s[0])) & 1 ? 'R' : 'L';
      const eos = Math.max(level, ISOLATES[types[last]] ? base : nextLevel(last)) & 1 ? 'R' : 'L';
      resolveSequence(text, at, types, t, s, level, sos, eos);
    }

    // I1, I2: the levels.
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      if (removed[i]) continue;
      const x = t[i];
      out[i] = lev[i] & 1 ? lev[i] + (x === 'L' || x === 'EN' || x === 'AN' ? 1 : 0)
        : lev[i] + (x === 'R' ? 1 : x === 'EN' || x === 'AN' ? 2 : 0);
    }
    // L1: tabs, and spaces (with isolate controls and removed characters)
    // before a tab or the paragraph's end, go back to the paragraph's level.
    for (let i = n - 1, trailing = true; i >= 0; i--) {
      const o = types[i];
      if (o === 'S') {
        out[i] = base;
        trailing = true;
      } else if (trailing && (o === 'WS' || ISOLATES[o] || o === 'PDI' || removed[i])) out[i] = base;
      else trailing = false;
    }
    // Removed characters take the level of the one after them, as in ICU.
    for (let i = n - 1; i >= 0; i--) if (out[i] === undefined) out[i] = i + 1 < n ? out[i + 1] : base;
    for (let i = 0; i < n; i++) {
      levels[at[i]] = out[i];
      if (i + 1 < n ? at[i + 1] - at[i] === 2 : to - at[i] === 2) levels[at[i] + 1] = out[i];
    }
  }

  // W1-W7, N0-N2 on one isolating run sequence: s holds its characters'
  // indexes, t their types, which this resolves in place.
  function resolveSequence(text, at, types, t, s, level, sos, eos) {
    const m = s.length;
    const T = (j) => t[s[j]];
    const set = (j, v) => { t[s[j]] = v; };
    // W1: a nonspacing mark takes the type of the character before it.
    for (let j = 0; j < m; j++) {
      if (T(j) !== 'NSM') continue;
      const p = j ? T(j - 1) : sos;
      set(j, j && (ISOLATES[p] || p === 'PDI') ? 'ON' : p);
    }
    // W2: European digits after Arabic letters are Arabic digits.
    // W3: Arabic letters count as right-to-left letters.
    let strong = sos;
    for (let j = 0; j < m; j++) {
      const x = T(j);
      if (x === 'L' || x === 'R' || x === 'AL') strong = x;
      else if (x === 'EN' && strong === 'AL') set(j, 'AN');
    }
    for (let j = 0; j < m; j++) if (T(j) === 'AL') set(j, 'R');
    // W4: one separator between two numbers of the same kind joins them.
    for (let j = 1; j < m - 1; j++) {
      const x = T(j);
      const a = T(j - 1);
      const b = T(j + 1);
      if (x === 'ES' && a === 'EN' && b === 'EN') set(j, 'EN');
      else if (x === 'CS' && (a === 'EN' || a === 'AN') && b === a) set(j, a);
    }
    // W5: terminators ($, %, °...) next to European digits go with them.
    for (let j = 0; j < m; j++) {
      if (T(j) !== 'ET') continue;
      let e = j;
      while (e < m && T(e) === 'ET') e++;
      if ((j > 0 && T(j - 1) === 'EN') || (e < m && T(e) === 'EN')) for (let q = j; q < e; q++) set(q, 'EN');
      j = e - 1;
    }
    // W6: the separators and terminators left over are neutral.
    for (let j = 0; j < m; j++) if (T(j) === 'ES' || T(j) === 'ET' || T(j) === 'CS') set(j, 'ON');
    // W7: European digits after left-to-right letters are left-to-right.
    strong = sos;
    for (let j = 0; j < m; j++) {
      const x = T(j);
      if (x === 'L' || x === 'R') strong = x;
      else if (x === 'EN' && strong === 'L') set(j, 'L');
    }
    // N0: a pair of brackets takes the direction of the text inside it: the
    // embedding's direction if any of it goes that way, else the other
    // direction if the text before the pair goes that way too.
    const e = level & 1 ? 'R' : 'L';
    const dirOf = (x) => (x === 'L' ? 'L' : x === 'R' || x === 'EN' || x === 'AN' ? 'R' : null);
    const pairs = [];
    const open = [];
    for (let j = 0; j < m; j++) {
      if (T(j) !== 'ON') continue;
      const br = BRACKETS.get(text[at[s[j]]]);
      if (!br) continue;
      if (br.open) {
        if (open.length === 63) break;
        open.push({ j, id: br.id });
      } else {
        for (let q = open.length - 1; q >= 0; q--) {
          if (open[q].id !== br.id) continue;
          pairs.push([open[q].j, j]);
          open.length = q;
          break;
        }
      }
    }
    pairs.sort((a, b) => a[0] - b[0]);
    for (const [o, c] of pairs) {
      let inside = null;
      for (let j = o + 1; j < c; j++) {
        const d = dirOf(T(j));
        if (d === e) {
          inside = e;
          break;
        }
        if (d) inside = d;
      }
      if (!inside) continue;
      let dir = e;
      if (inside !== e) {
        let before = sos;
        for (let j = o - 1; j >= 0; j--) {
          const d = dirOf(T(j));
          if (d) {
            before = d;
            break;
          }
        }
        if (before === inside) dir = inside;
      }
      for (const j of [o, c]) {
        set(j, dir);
        for (let q = j + 1; q < m && types[s[q]] === 'NSM'; q++) set(q, dir);
      }
    }
    // N1, N2: a run of neutrals between two characters of the same direction
    // (numbers count as right-to-left) takes that direction, otherwise the
    // embedding's.
    for (let j = 0; j < m; j++) {
      if (dirOf(T(j))) continue;
      let q = j;
      while (q < m && !dirOf(T(q))) q++;
      const before = j ? dirOf(T(j - 1)) : sos;
      const after = q < m ? dirOf(T(q)) : eos;
      for (let x = j; x < q; x++) set(x, before === after ? before : e);
      j = q - 1;
    }
  }

  // Where Chrome draws the caret at offset k of src.text, on the line through
  // the rect `at`, or null if that line has no text to go by. `upstream` is
  // the caret at the end of the line above a soft wrap. The x is in the
  // coordinates of src.rects(i, j), which gives the rects of the text from i
  // to j (in one text node).
  //
  // Chrome lays a line out as boxes, one per run of one bidi level, puts the
  // caret on a side of one of them, then moves it per Blink's
  // BidiAdjustment::AdjustForInlineCaretPositionResolution
  // (third_party/blink/renderer/core/editing/bidi_adjustment.cc), which this
  // follows step for step.
  function bidiCaretX(src, k, at, upstream) {
    const { text, levels } = src;
    const mid = at.top + at.height / 2;
    // The rect of the characters from i to j on this line: a rect, null if
    // they have none (nothing drawn), false if they're on another line.
    const rectOn = (i, j) => {
      let any = false;
      for (const q of src.rects(i, j)) {
        if (q.height <= 0) continue;
        any = true;
        if (q.top <= mid && q.bottom >= mid) return q;
      }
      return any ? false : null;
    };
    const next = (i) => i + (isHigh(text.charCodeAt(i)) && i + 1 < text.length ? 2 : 1);
    const prev = (i) => i - (i > 1 && isLow(text.charCodeAt(i - 1)) ? 2 : 1);

    // The paragraph, and the part of it on this line.
    const paraStart = text.lastIndexOf('\n', k - 1) + 1;
    let paraEnd = text.indexOf('\n', k);
    if (paraEnd < 0) paraEnd = text.length;
    const base = src.base(k);
    let ls = k;
    let le = k;
    if (src.oneLine) {
      ls = paraStart;
      le = paraEnd;
    } else {
      while (ls > paraStart && rectOn(prev(ls), ls) !== false) ls = prev(ls);
      while (le < paraEnd && rectOn(le, next(le)) !== false) le = next(le);
    }
    // Where spaces collapse (a contenteditable with white-space: normal), the
    // one at a soft wrap isn't drawn, though it has an empty rect on both lines.
    if (src.collapse) while (ls < k && ls < le && isSpace(text, ls)) ls = next(ls);
    if (ls === le) return null;

    // Boxes: runs of one level, split where src.splits says (text node
    // boundaries). Spaces before a soft wrap hang at the line's end, in a box
    // of their own that keeps their level, unless they collapse.
    let contentEnd = le;
    // With break-spaces they take up room like any character, and don't hang.
    if (le < paraEnd && !src.solidSpaces) while (contentEnd > ls && isSpace(text, contentEnd - 1)) contentEnd--;
    // Spaces that collapse at the paragraph's end aren't drawn at all.
    else if (src.collapse) while (contentEnd > ls && isSpace(text, contentEnd - 1) && !rectOn(contentEnd - 1, contentEnd)) contentEnd--;
    // A caret after a collapsed one, still on the upper line, is at the end of
    // the text before it.
    if (src.collapse && k > contentEnd && contentEnd > ls) k = contentEnd;
    const boxes = [];
    for (let i = ls; i < contentEnd;) {
      if (src.virtual && src.virtual.has(i)) {
        i++;
        continue;
      }
      let j = next(i);
      while (j < contentEnd && levels[j] === levels[i] && !(src.splits && src.splits.has(j))) j = next(j);
      boxes.push({ start: i, end: j, level: levels[i] });
      i = j;
    }
    // Unicode's rule L2 puts the runs in visual order, left to right.
    if (boxes.length > 1) {
      let max = 0;
      let min = Infinity;
      for (const bx of boxes) {
        max = Math.max(max, bx.level);
        min = Math.min(min, bx.level);
      }
      for (let lv = max; lv >= (min | 1); lv--) {
        for (let i = 0; i < boxes.length; i++) {
          if (boxes[i].level < lv) continue;
          let j = i;
          while (j < boxes.length && boxes[j].level >= lv) j++;
          boxes.splice(i, j - i, ...boxes.slice(i, j).reverse());
          i = j;
        }
      }
    }
    const tail = [];
    const hang = contentEnd < le && !src.collapse ? { start: contentEnd, end: le, level: levels[contentEnd] } : null;
    if (hang) tail.push(hang);
    if (le === paraEnd && paraEnd < text.length) tail.push({ start: le, end: le + 1, level: base, isBreak: true });
    const line = base & 1 ? [...tail.reverse(), ...boxes] : [...boxes, ...tail];
    let lineLeft = Infinity;
    let lineRight = -Infinity;
    for (const bx of line) {
      if (bx.isBreak) continue;
      let left = Infinity;
      let right = -Infinity;
      for (const q of src.rects(bx.start, bx.end)) {
        if (q.height <= 0 || q.top > mid || q.bottom < mid) continue;
        left = Math.min(left, q.left);
        right = Math.max(right, q.right);
      }
      if (left > right) left = right = at.left;
      bx.left = left;
      bx.right = right;
      lineLeft = Math.min(lineLeft, left);
      lineRight = Math.max(lineRight, right);
    }
    for (const bx of line) if (bx.isBreak) bx.left = bx.right = base & 1 ? lineLeft : lineRight;

    // The box and side the caret starts on. Inside a box there's nothing to
    // adjust; at a boundary it takes the box after it, the one before it at a
    // line's end or above a soft wrap. The spaces hanging at a wrap don't take
    // the caret.
    const ltr = (bx) => !(bx.level & 1);
    const inside = line.find((bx) => !bx.isBreak && bx.start < k && k < bx.end);
    if (inside) {
      const q = rectOn(k, next(k));
      // A space collapsed into the one before it has no place of its own.
      const p = q && !q.width && src.collapse && isSpace(text, k) && rectOn(prev(k), k);
      if (p) return ltr(inside) ? p.right : p.left;
      if (q) return ltr(inside) ? q.left : q.right;
    }
    const after = line.find((bx) => !bx.isBreak && bx !== hang && bx.start === k);
    const before = line.find((bx) => !bx.isBreak && bx.end === k);
    const box = upstream ? before || after : after || before;
    if (!box) return null;
    // In a right-to-left paragraph, where a left-to-right run carries on over
    // a soft wrap, Chrome leaves the caret at the run's own end.
    if (hang && box === before && k === hang.start && base & 1 && ltr(box) && hang.level === box.level
      && !(src.splits && src.splits.has(k))) return box.right;
    const atLeft = (box === after) === ltr(box);

    // BidiAdjustment, with the line as an array: d is the direction the
    // adjustment traverses in (+1 rightwards from a left side, -1 leftwards
    // from a right side).
    const d = atLeft ? 1 : -1;
    const lv = (i) => line[i].level;
    const valid = (i) => (i >= 0 && i < line.length ? i : -1);
    const step = (i, dir, skipBreaks) => {
      let j = valid(i + dir);
      while (skipBreaks && j >= 0 && line[j].isBreak) j = valid(j + dir);
      return j;
    };
    // FindBoundaryOfEntireBidiRun: the last box from start on, going dir,
    // with a level of at least `level`.
    const entireRun = (start, level, dir, skipBreaks) => {
      let last = start;
      for (let j = step(start, dir, skipBreaks); j >= 0; j = step(j, dir, skipBreaks)) {
        if (lv(j) < level) return last;
        last = j;
      }
      return last;
    };
    const idx = line.indexOf(box);
    const forwardSide = d > 0 ? 'right' : 'left';
    const backwardSide = d > 0 ? 'left' : 'right';
    let res = { i: idx, side: backwardSide };
    if (ltr(box) === !(base & 1)) {
      // AdjustForPrimaryDirectionAlgorithm
      const b = step(idx, -d, false);
      const startsOther = b < 0 || (d > 0
        ? ltr(line[b]) === ltr(box) || lv(b) > box.level
        : lv(b) >= box.level);
      if (!startsOther) {
        const level = lv(b);
        let f = step(idx, d, false);
        while (f >= 0 && lv(f) > level) f = step(f, d, false);
        if (!(f >= 0 && lv(f) === level)) res = { i: entireRun(idx, level, -d, false), side: backwardSide };
      }
    } else {
      const b = step(idx, -d, true);
      if (b < 0 || lv(b) < box.level) {
        // The backward side of a secondary run goes to the forward side of the whole run.
        res = { i: entireRun(idx, box.level, d, true), side: forwardSide };
      } else if (lv(b) > box.level) {
        // The forward side of a "tertiary" run goes to its backward side.
        let last = idx;
        for (let j = step(idx, -d, true); j >= 0 && lv(j) > box.level; j = step(j, -d, true)) last = j;
        res = { i: last, side: backwardSide };
      }
    }
    return line[res.i][res.side];
  }

  function isHigh(c) {
    return c >= 0xd800 && c <= 0xdbff;
  }

  function isLow(c) {
    return c >= 0xdc00 && c <= 0xdfff;
  }

  function isSpace(text, i) {
    if (i < 0 || i >= text.length) return false;
    const cls = bidiClass(text[i]);
    return cls === 'WS' || cls === 'S';
  }

  // The level of the paragraph holding offset k. With unicode-bidi: plaintext
  // each paragraph takes it from its first strong character.
  function paragraphBase(text, k, para) {
    if (!para.plaintext) return para.rtl ? 1 : 0;
    const start = text.lastIndexOf('\n', k - 1) + 1;
    let end = text.indexOf('\n', k);
    if (end < 0) end = text.length;
    const { types, pdi } = paragraphChars(text, start, end);
    return firstStrong(types, pdi, 0, types.length) ?? (para.rtl ? 1 : 0);
  }

  // ---------- input / textarea ----------

  function styleSig(cs) {
    let s = cs.paddingLeft + cs.paddingRight + cs.paddingTop + cs.paddingBottom;
    for (const p of MIRROR_PROPS) s += '|' + cs.getPropertyValue(p);
    return s;
  }

  function fieldTarget(st, box) {
    const el = st.el;
    const k = el.selectionStart;
    if (k == null) return null;
    if (k !== el.selectionEnd) return SELECTED;
    const value = fieldText(el, st.cs);
    const tw = textWidth(el, st.cs, box);
    const ch = box.ch;
    if (st.n % 30 === 0) {
      const sig = styleSig(st.cs);
      if (sig !== st.sig) {
        st.sig = sig;
        st.cache = null;
      }
    }
    checkHint(st, el, k);
    const typed = st.hint === 'typed';
    if (!st.cache || value !== st.value || k !== st.k || tw !== st.tw || ch !== st.ch || typed !== st.typed || unit !== st.unit) {
      st.typed = typed;
      st.unit = unit;
      st.value = value;
      st.k = k;
      st.tw = tw;
      st.ch = ch;
      st.cache = layoutField(st.el, st.cs, value, k, box, tw, typed);
    }
    const t = st.cache;
    return t && t.up && prefersUpper(st.hint, t.up, t) ? t.up : t;
  }

  // ---------- soft wraps ----------
  //
  // At a soft wrap the end of one line and the start of the next are the same
  // offset. Chrome knows which one it's on and doesn't say, so follow what the
  // user just did. st.hint is one of:
  // - 'end': End or Cmd+Right (Cmd+Left in right-to-left text), which stay on
  //   the upper line.
  // - { y }: a press at that height. The nearest line.
  // - { dir, from, h }: Up or Down from a caret of height h with its middle at
  //   `from`. The next line that way, whatever the line spacing.
  // - 'typed': text went in or out. The lower line (and see bidiCaretX).
  // - null: the caret was put there some other way. The lower line.
  // Heights are in the field's unscrolled content, so scrolling doesn't change
  // the answer.

  function setHint(hint) {
    active.hint = hint;
    active.hintNode = undefined;
  }

  // A hint is about one caret position: the one it's first seen with. Once the
  // caret has moved on for another reason (the page moved it), it's void.
  function checkHint(st, node, offset) {
    if (!st.hint) return;
    if (st.hintNode === undefined) {
      st.hintNode = node;
      st.hintOffset = offset;
    } else if (st.hintNode !== node || st.hintOffset !== offset) st.hint = null;
  }

  function aim(clientY) {
    const box = readBox(active.el, active.cs);
    setHint({ y: (clientY - box.top) / box.sy - box.ct + box.st });
  }

  // Whether the caret belongs at the end of the upper line, `up`, rather than
  // at the start of the lower one, `down`. Both as { y, h } like the hint's.
  function prefersUpper(hint, up, down) {
    if (!hint || hint === 'typed') return false;
    if (hint === 'end') return true;
    const upMid = up.y + up.h / 2;
    const downMid = down.y + down.h / 2;
    if (hint.dir < 0) return downMid > hint.from - hint.h / 4;
    if (hint.dir > 0) return upMid > hint.from + hint.h / 4;
    return Math.abs(hint.y - upMid) < Math.abs(hint.y - downMid);
  }

  // Where the caret is headed: { x, y, h } in the field's content, SELECTED,
  // or null.
  function measure(st, box) {
    return st.kind === 'field' ? fieldTarget(st, box) : editableTarget(st, box);
  }

  // Password fields draw every character as the same dot, so the mirror gets
  // placeholders instead: the password is never copied into it or kept here.
  function fieldText(el, cs) {
    const v = rawValue(el);
    return cs.getPropertyValue('-webkit-text-security') === 'none' ? v : maskedText(v);
  }

  // Chrome draws one dot per grapheme (an emoji or a letter with accents is
  // one dot), so each grapheme becomes an 'x' padded with combining marks to
  // the same UTF-16 length. It draws the same dots and wraps the same way, and
  // every offset lands where it did. Newlines stay.
  function maskedText(value) {
    graphemes ||= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    let out = '';
    for (const { segment } of graphemes.segment(value)) {
      out += segment === '\n' ? '\n' : 'x' + '́'.repeat(segment.length - 1);
    }
    return out;
  }

  // Chrome keeps every space and newline in a textarea whatever its
  // white-space says (Google's search box switches to pre-line once it has
  // text); only whether it wraps carries over. The mirror is a plain div, so
  // it gets the preserving value with the same wrapping.
  function textareaWhiteSpace(cs) {
    const ws = cs.getPropertyValue('white-space');
    const wrap = cs.getPropertyValue('text-wrap-mode') || (ws === 'nowrap' || ws === 'pre' ? 'nowrap' : 'wrap');
    if (wrap === 'nowrap') return 'pre';
    return ws === 'break-spaces' || cs.getPropertyValue('white-space-collapse') === 'break-spaces' ? 'break-spaces' : 'pre-wrap';
  }

  // The width the field's text wraps at, to a fraction of a pixel.
  //
  // clientWidth only comes in whole pixels, and a field is often a fraction
  // off that: on a display scaled to 125% or 150% (most Windows laptops), at
  // any browser zoom but 100%, in a column sized in percent. Google Forms'
  // paragraph field is 590.4px wide at 125%. A mirror 0.4px narrower wraps a
  // line one word sooner now and then, and from that line to the end of the
  // text the caret sat a word or a whole line away from where Chrome's is.
  //
  // The computed width has the fraction. It's the content box with any
  // scrollbar already off it, or with box-sizing: border-box the border box,
  // and then borders, padding and scrollbar come off here. Chrome lays out in
  // 64ths of a device pixel and cuts every length down to one, so each part
  // is put on that grid the way Chrome does it. If the answer isn't within a
  // pixel of clientWidth's, something here doesn't hold on this field, and it
  // gets the whole pixels it always did.
  function textWidth(el, cs, box) {
    const padL = num(cs.paddingLeft);
    const padR = num(cs.paddingRight);
    const rough = Math.max(0, box.cw - padL - padR);
    const step = 1 / (64 * (devicePixelRatio || 1));
    const cut = (v) => Math.floor(v / step + 0.02) * step;
    let w = Math.round(num(cs.width) / step) * step;
    if (cs.boxSizing === 'border-box') {
      const edges = num(cs.borderLeftWidth) + num(cs.borderRightWidth);
      w -= edges + cut(padL) + cut(padR) + (el.localName === 'input' ? 0 : scrollbarWidth(el, cs, edges));
    }
    // A quarter step over, so the mirror's width is cut down to this step and
    // not the one below it.
    return Math.abs(w - rough) < 1 ? Math.max(0, w + step / 4) : rough;
  }

  // How thick the field's vertical scrollbar is, to a fraction of a pixel:
  // 17px is 16.8px on a display scaled to 125%. offsetWidth - clientWidth has
  // it to within a pixel, which is enough to tell which exact answer is the
  // right one: the width the page gave ::-webkit-scrollbar, or the browser's
  // own scrollbar, measured on a box of ours that always scrolls. NaN when
  // it's neither.
  function scrollbarWidth(el, cs, edges) {
    const gap = el.offsetWidth - el.clientWidth - edges;
    if (gap < 2) return 0; // no scrollbar, or one that floats over the text
    const dpr = devicePixelRatio || 1;
    const kind = cs.getPropertyValue('scrollbar-width') || 'auto';
    const key = `${gap}|${kind}|${dpr}`;
    const known = bars.get(el);
    if (known && known.key === key) return known.w;
    // A styled scrollbar is cut down to whole device pixels.
    const styled = Math.floor(num(getComputedStyle(el, '::-webkit-scrollbar').width) * dpr + 0.02) / dpr;
    if (nativeBar.key !== kind + dpr) {
      barEl.style.cssText = 'all:initial;display:block;position:absolute;left:0;top:0;visibility:hidden;'
        + `pointer-events:none;box-sizing:content-box;width:100px;height:10px;overflow-y:scroll;scrollbar-width:${kind};`;
      nativeBar = { key: kind + dpr, w: 100 - num(getComputedStyle(barEl).width) };
    }
    // scrollbar-width set on the field switches its ::-webkit-scrollbar styling off.
    const w = (kind === 'auto' ? [styled, nativeBar.w] : [nativeBar.w]).find((v) => Math.abs(v - gap) < 1) ?? NaN;
    bars.set(el, { key, w });
    return w;
  }

  // Lays the field's text out in the mirror, `width` wide, and returns the
  // caret at offset k as {x, y, h} relative to the field's padding box,
  // ignoring scroll. At a soft wrap, `up` is the same caret drawn at the end
  // of the upper line.
  function layoutField(el, cs, value, k, box, width, typed) {
    const isInput = el.localName === 'input';
    const padL = num(cs.paddingLeft);
    const padT = num(cs.paddingTop);
    const padB = num(cs.paddingBottom);
    let css = 'all:initial;display:block;position:absolute;left:0;top:0;visibility:hidden;'
      + 'pointer-events:none;box-sizing:content-box;margin:0;padding:0;border:0;height:auto;';
    for (const p of MIRROR_PROPS) {
      const v = cs.getPropertyValue(p);
      if (v) css += `${p}:${v};`;
    }
    css += `white-space:${isInput ? 'pre' : textareaWhiteSpace(cs)};`;
    css += `width:${width}px;`;
    if (css !== lastMirrorCss) {
      lastMirrorCss = css;
      mirrorEl.style.cssText = css;
    }

    // At the end of the text or right before a hard line break there's no
    // character to measure, so a zero-width space stands in. It sits next to a
    // newline or at the very end, where it can't change how anything wraps.
    let text = value;
    const standIn = k >= text.length || text.charCodeAt(k) === 10;
    if (standIn) text = text.slice(0, k) + '​' + text.slice(k);
    const shift = text.length - value.length;
    // A textarea has a line after a final newline; the mirror only with
    // something on it. It counts when the text is centered in the field.
    const place = isInput ? '' : /center|space|end/.exec(cs.getPropertyValue('align-content'))?.[0] || '';
    if (place && value.endsWith('\n') && k < value.length) text += '​';
    if (mirrorText.data !== text) mirrorText.data = text;

    const c = text.charCodeAt(k);
    const n = c >= 0xd800 && c <= 0xdbff && k + 1 < text.length ? 2 : 1;
    probe.setStart(mirrorText, k);
    probe.setEnd(mirrorText, k + n);
    let r = firstRect(probe.getClientRects());
    if (!r) return null;
    const m = mirrorEl.getBoundingClientRect();
    const rtl = cs.direction === 'rtl';
    // Inputs center their single line vertically in the content box.
    // A textarea with align-content set does the same with its lines, as long
    // as they fit.
    const free = box.ch - padT - padB - m.height / unit.y;
    const dy = padT + (isInput ? free / 2 : place ? Math.max(0, free) * (place === 'end' ? 1 : 0.5) : 0);
    // The mirror is in the overlay, so its rects are in the overlay's pixels.
    const at = (x, q) => ({ x: padL + (x - m.left) / unit.x, y: (q.top - m.top) / unit.y + dy, h: q.height / unit.y });
    let caret = at(rtl ? r.right : r.left, r);

    // The character before the caret, which may be the end of the line above.
    let u = null;
    if (k > 0 && text.charCodeAt(k - 1) !== 10) {
      const p = text.charCodeAt(k - 1);
      probe.setStart(mirrorText, k - (p >= 0xdc00 && p <= 0xdfff && k > 1 ? 2 : 1));
      probe.setEnd(mirrorText, k);
      u = lastRect(probe.getClientRects());
    }
    let wrapped = !isInput && u && u.top + u.height / 2 < r.top;
    if (wrapped && standIn && textareaWhiteSpace(cs) !== 'break-spaces') {
      // Only the stand-in went to the next line (letter-spacing gives it some
      // width). There's no text there, so Chrome's caret stays.
      caret = at(rtl ? u.left : u.right, u);
      wrapped = false;
      r = u;
    } else if (wrapped) caret.up = at(rtl ? u.left : u.right, u);

    if (needsBidi(value, rtl)) {
      // The mirror holds the stand-in zero-width space at k; the bidi math is
      // done on the real text. A password's dots are neutral, unlike the
      // letters standing in for them.
      const para = paraStyle(cs);
      const bidiText = cs.getPropertyValue('-webkit-text-security') === 'none' ? value : value.replace(/x/g, '\u2022');
      const src = {
        text: bidiText,
        levels: bidiLevels(bidiText, k, para),
        base: (i) => paragraphBase(bidiText, i, para),
        oneLine: isInput,
        solidSpaces: !isInput && textareaWhiteSpace(cs) === 'break-spaces',
        rects(i, j) {
          probe.setStart(mirrorText, i < k ? i : i + shift);
          probe.setEnd(mirrorText, j <= k ? j : j + shift);
          return probe.getClientRects();
        },
      };
      const x = bidiCaretX(src, k, r, typed);
      if (x != null) caret.x = padL + (x - m.left) / unit.x;
      if (wrapped) {
        const ux = bidiCaretX(src, k, u, true);
        if (ux != null) caret.up.x = padL + (ux - m.left) / unit.x;
      }
    }
    // Spaces at the end of a wrapped line hang past its edge, and so do
    // spaces before a line break, but Chrome keeps the caret in the line box,
    // against that edge (blink's caret_rect.cc).
    if (!isInput && textareaWhiteSpace(cs) === 'pre-wrap' && (isSpace(value, k - 1) || isSpace(value, k))) {
      const inside = (c) => {
        c.x = padL + Math.max(0, Math.min(width - 1, c.x - padL));
      };
      inside(caret);
      if (caret.up) inside(caret.up);
    }
    if (isInput && value && (el.type === 'search' || el.hasAttribute('list'))) {
      caret.x += buttonShift(el, cs, box, caret, (i) => {
        probe.setStart(mirrorText, i < k ? i : i + shift);
        probe.collapse(true);
        const q = firstRect(probe.getClientRects());
        return q && padL + (q.left - m.left) / unit.x;
      });
    }
    return caret;
  }

  // Search fields keep room for a clear button inside, and fields with a
  // <datalist> for an arrow, so text that's centered or at the far side sits
  // further in than in the mirror. Pages restyle and hide those buttons and
  // don't get to read their size. But Chrome does tell where its caret would
  // be for a point in a field, so ask at the caret and see how far off the
  // mirror is there. xAt(i) is the mirror's x for offset i.
  const buttonShifts = new WeakMap();
  function buttonShift(el, cs, box, caret, xAt) {
    const align = cs.textAlign;
    const rtl = cs.direction === 'rtl';
    if (align === 'start' || align === 'justify' || align === (rtl ? 'right' : 'left')) return 0;
    const known = buttonShifts.get(el) || 0;
    if (typeof document.caretPositionFromPoint !== 'function') return known;
    const root = el.getRootNode();
    const x = box.left + box.sx * (box.cl + caret.x + known - box.sl);
    const pos = document.caretPositionFromPoint(
      Math.max(box.left + 1, Math.min(box.right - 1, x)),
      (box.top + box.bottom) / 2,
      root === document ? undefined : { shadowRoots: [root] },
    );
    const q = pos && pos.offsetNode === el && pos.getClientRect && pos.getClientRect();
    if (!q || !q.height) return known;
    const mirror = xAt(pos.offset);
    if (mirror == null) return known;
    const shift = (q.left - box.left) / box.sx - box.cl + box.sl - mirror;
    // More than the buttons take is something else: the point hit other text.
    if (Math.abs(shift) > box.cw / 2) return known;
    buttonShifts.set(el, shift);
    return shift;
  }

  // ---------- email fields ----------

  // Chrome won't say where the caret is in <input type="email">
  // (selectionStart is null), because the text you edit and the field's value
  // can differ: Unicode domains are stored as punycode, and spaces get
  // trimmed. So while an email field has focus it gets a made-up type, which
  // Chrome treats as plain text, and it's type="email" again once focus
  // leaves. The page shouldn't notice:
  // - Styles: every rule that targets [type=email] also targets the tag the
  //   field wears meanwhile. The rule is edited in place, so :focus, :invalid,
  //   the cascade order and :not([type=email]) all behave as before. The type
  //   is made up rather than "text" so the page's [type=text] rules don't
  //   start applying.
  // - Validation: a hidden email input checks the value on every edit, and its
  //   verdict, with Chrome's own message, becomes the field's custom validity.
  //   So :invalid, checkValidity() and the bubble when Enter submits a bad
  //   address work as before.
  // - Scripts: page.js, in the page's own world, makes the tagged field's
  //   `type` property say "email" and trims spaces from `value` the way Chrome
  //   does. A formdata listener trims the submitted value too.
  // - Value: printable ASCII (spaces included) stays swapped. Unicode domains
  //   and punycode (xn--…) need Chrome's conversion, so when anything outside
  //   printable ASCII is on its way in, the field goes back to Chrome first.
  // The field also goes back to Chrome, its own caret included, when the swap
  // can't be kept out of sight: the field's look changed with it (a rule in a
  // stylesheet we can't read stopped applying), or the page put the
  // attributes back.
  // Turning into a text field puts the caret at the start, so it's put back
  // where Chrome would have: everything selected after Tab, otherwise where it
  // was the last time the field had focus, or at the end if the page changed
  // the value since. A mouse press places the caret itself.
  const EMAIL_TAG = 'data-smooth-caret-email';
  const EMAIL_TYPE = 'smooth-caret-email';
  const EMAIL_SELECTOR = /\[\s*type\s*=\s*(["']?)email\1(?:\s+[is])?\s*\]/gi;
  const rawValueGet = globalThis[Symbol.for('smoothCaret.rawValue')];
  let email = null; // the field we've swapped, and what to put back
  let emailCheck = null;
  let emailPaused = null; // a field left to Chrome until focus leaves it
  const emailNative = new WeakSet(); // fields left to Chrome for good
  let tabbing = false; // a Tab press is moving focus right now
  let pressPath = null; // what a mouse press that's happening right now is on
  let pressY = 0;
  const emailCarets = new WeakMap(); // field -> value and selection when focus left

  function rawValue(el) {
    return rawValueGet && el.localName === 'input' ? rawValueGet.call(el) : el.value;
  }

  function trimEmail(v, multiple) {
    const clean = v.replace(/[\r\n]/g, '');
    const trimEdge = (s) => s.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
    return multiple ? clean.split(',').map(trimEdge).join(',') : trimEdge(clean);
  }

  // Printable ASCII (spaces included) without punycode. Chrome shows a
  // punycode domain (xn--…) as Unicode, which a text field wouldn't.
  function plainEmail(text) {
    return /^[\x20-\x7e]*$/.test(text) && !/xn--/i.test(text);
  }

  // A text field checks `pattern` against what's typed, spaces and all, and
  // against the whole list when there are commas. An email field checks each
  // trimmed address. So while the field is swapped its pattern allows spaces
  // around each address. It's never stricter than the email field's check;
  // where it's looser, syncEmailValidity() reports the email field's verdict.
  function loosePattern(pattern, multiple) {
    const valid = (p) => {
      try {
        new RegExp(`^(?:${p})$`, 'v');
        return true;
      } catch {
        return false;
      }
    };
    // Chrome ignores a pattern that doesn't compile, on either type.
    if (!valid(pattern)) return pattern;
    const one = `\\s*(?:${pattern})\\s*`;
    const loose = multiple ? `${one}(?:,${one})*` : one;
    // Repeating a pattern with named groups doesn't compile. Allow anything
    // then, and leave the verdict to the email check.
    return valid(loose) ? loose : '[\\s\\S]*';
  }

  // Puts the loose pattern on the field, again if the page has changed it.
  function swapPattern() {
    const { el } = email;
    const now = el.getAttribute('pattern');
    if (now !== null && now === email.loose && el.multiple === email.looseMultiple) return;
    if (now !== email.loose) email.pattern = now;
    email.loose = email.pattern === null ? null : loosePattern(email.pattern, el.multiple);
    email.looseMultiple = el.multiple;
    if (email.loose !== null && email.loose !== now) el.setAttribute('pattern', email.loose);
  }

  // Every computed style of el, as one string.
  function lookOf(el) {
    const cs = getComputedStyle(el);
    let look = '';
    for (let i = 0; i < cs.length; i++) look += cs.getPropertyValue(cs[i]) + ';';
    return look;
  }

  function startEmail(el) {
    if (email && email.el !== el) stopEmail();
    if (email || !el || el.localName !== 'input' || el.type !== 'email') return;
    if (el.readOnly || el.disabled || !isOn()) return;
    if (emailNative.has(el) || emailPaused === el || !plainEmail(rawValue(el))) return;
    patchEmailRules(el);
    // Reading the styles also starts the transitions that :focus sets off, so
    // any that start after the swap are the swap's doing.
    const look = lookOf(el);
    const running = new Set(el.getAnimations());
    email = {
      el,
      type: el.getAttribute('type'),
      inputMode: el.getAttribute('inputmode'),
      // The page already sets its own message on this field; leave validity to it.
      pageValidity: el.validity.customError,
      msg: '',
      checked: null,
      pattern: el.getAttribute('pattern'), // the page's own
      loose: null, // what's on the field in its place
      looseMultiple: false,
      // A form in a shadow root fires formdata where window can't hear it.
      root: el.getRootNode(),
    };
    if (email.root !== document) email.root.addEventListener('formdata', trimFormData, true);
    el.setAttribute(EMAIL_TAG, '');
    // Phones keep showing the keyboard with @ on it.
    if (email.inputMode === null) el.setAttribute('inputmode', 'email');
    el.setAttribute('type', EMAIL_TYPE);
    // First, so a wrong address is still :invalid when the looks are compared.
    if (!syncEmailValidity() || lookOf(el) !== look || el.getAnimations().some((a) => !running.has(a))) {
      // A rule we couldn't read or rewrite (one in a stylesheet from another
      // origin) has stopped applying, or native constraint validation disagrees.
      releaseEmail(true);
      if (tabbing) el.select();
      return;
    }
    const val = rawValue(el);
    const saved = emailCarets.get(el);
    const end = val.length;
    // A mouse press on the field is about to place the caret. Putting an old
    // selection back first would make the press land on selected text, and
    // Chrome keeps a selection that's pressed on.
    if (!(pressPath && pressPath.includes(el))) {
      if (tabbing) el.select();
      else if (saved && saved.value === val) el.setSelectionRange(...saved.sel);
      else if (saved || val !== el.defaultValue) el.setSelectionRange(end, end);
    }
  }

  function stopEmail() {
    const { el, type, inputMode, msg, pageValidity, pattern, loose, root } = email;
    email = null;
    if (root !== document) root.removeEventListener('formdata', trimFormData, true);
    // Unless the page changed it itself meanwhile.
    if (loose !== null && el.getAttribute('pattern') === loose) el.setAttribute('pattern', pattern);
    if (typeof el.selectionStart === 'number') {
      emailCarets.set(el, { value: rawValue(el), sel: [el.selectionStart, el.selectionEnd, el.selectionDirection] });
    }
    // Only our own message: the page may have set one of its own since.
    if (!pageValidity && msg && el.validationMessage === msg) el.setCustomValidity('');
    // Unless the page changed the type itself meanwhile.
    if (el.getAttribute('type') === EMAIL_TYPE) el.setAttribute('type', type);
    el.removeAttribute(EMAIL_TAG);
    if (inputMode === null) el.removeAttribute('inputmode');
  }

  // Hands the swapped field back to Chrome while it still has focus, its own
  // caret included: for the rest of the page's life, or until focus leaves.
  // Going from text to email leaves the caret where it is.
  function releaseEmail(forGood) {
    const { el } = email;
    if (forGood) emailNative.add(el);
    else emailPaused = el;
    stopEmail();
    if (active && active.el === el) deactivate();
  }

  // Whether the swap still stands. If the page has undone it, or put text in
  // the field that Chrome converts (non-ASCII / punycode), the field goes back
  // to Chrome.
  function emailHolds() {
    const { el } = email;
    // Libraries that morph the DOM (Phoenix LiveView, Livewire) put a field's
    // attributes back on every update, so there's no keeping the swap up.
    if (el.getAttribute('type') !== EMAIL_TYPE || !el.hasAttribute(EMAIL_TAG)) {
      releaseEmail(true);
      return false;
    }
    if (!plainEmail(rawValue(el))) {
      releaseEmail(false);
      return false;
    }
    if (!syncEmailValidity()) {
      releaseEmail(false);
      return false;
    }
    return true;
  }

  // Asks a hidden real email input whether the value is a valid address. It
  // copies `multiple`, `required` and the page's `pattern`, so comma-separated
  // lists and whitespace-only values validate as they would. Returns false if
  // the field reports a pattern mismatch the email field wouldn't, which a
  // custom message can't clear (swapPattern() keeps that from happening).
  function syncEmailValidity() {
    if (!email) return true;
    swapPattern();
    if (email.pageValidity) return true;
    const { el } = email;
    const raw = rawValue(el);
    const pat = email.pattern;
    const key = `${el.multiple ? 1 : 0}${el.required ? 1 : 0}:${pat ?? ''}:${raw}`;
    if (key === email.checked) return true;
    email.checked = key;
    if (!emailCheck) {
      emailCheck = document.createElement('input');
      emailCheck.type = 'email';
    }
    emailCheck.multiple = el.multiple;
    emailCheck.required = el.required;
    if (pat !== null) emailCheck.setAttribute('pattern', pat);
    else emailCheck.removeAttribute('pattern');
    emailCheck.value = raw;
    if (pat !== null && el.validity.patternMismatch && !emailCheck.validity.patternMismatch) return false;
    const need = emailCheck.validity.typeMismatch
      || (emailCheck.validity.valueMissing && !el.validity.valueMissing)
      || (emailCheck.validity.patternMismatch && !el.validity.patternMismatch);
    const msg = need ? emailCheck.validationMessage : '';
    if (msg !== email.msg) {
      email.msg = msg;
      el.setCustomValidity(msg);
    }
    return true;
  }

  // The document's stylesheets, and the field's shadow root's if it's in one.
  // Rules already edited are skipped, so running this on every focus is cheap.
  function patchEmailRules(el) {
    for (const root of new Set([document, el.getRootNode()])) {
      if (!root.styleSheets) continue;
      for (const sheet of [...root.styleSheets, ...(root.adoptedStyleSheets || [])]) patchRules(sheet);
    }
  }

  function patchRules(sheetOrRule) {
    let rules;
    try {
      rules = sheetOrRule.cssRules;
    } catch {
      return; // A stylesheet from another origin can't be read.
    }
    for (const rule of rules) {
      const sel = rule.selectorText;
      if (sel && !sel.includes(EMAIL_TAG)) {
        const next = sel.replace(EMAIL_SELECTOR, (m) => `:is(${m}, [${EMAIL_TAG}])`);
        if (next !== sel) rule.selectorText = next;
      }
      if (rule.cssRules) patchRules(rule); // @media, @supports, @layer, nesting
      if (rule.styleSheet) patchRules(rule.styleSheet); // @import
    }
  }

  // ---------- contenteditable ----------

  function editableTarget(st, box) {
    const el = st.el;
    const root = el.getRootNode();
    const sel = typeof root.getSelection === 'function' ? root.getSelection() : document.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!range.collapsed) return SELECTED;
    const node = range.startContainer;
    if (!el.contains(node)) return null;
    // Inside a part that can't be edited (a mention chip) there's no caret.
    const holder = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (holder && !holder.isContentEditable) return null;
    checkHint(st, node, range.startOffset);
    const toField = (r) => ({
      x: (r.x - box.left) / box.sx - box.cl + box.sl,
      y: (r.y - box.top) / box.sy - box.ct + box.st,
      h: r.h / box.sy,
    });
    const r = rangeCaret(range, st, toField);
    return r && toField(r);
  }

  // Caret rect for a collapsed range, in viewport coordinates. Chrome returns
  // nothing for ranges between elements (empty lines, next to <br> or images),
  // so those fall back to the neighbouring character or inline box. The page's
  // DOM is never touched; editors watch it closely.
  function rangeCaret(range, st, toField) {
    const node = range.startContainer;
    const off = range.startOffset;
    if (node.nodeType !== Node.TEXT_NODE) return elementCaret(node, off);
    const block = blockOf(node);
    let r = firstRect(range.getClientRects());
    // What's drawn right before and after the caret, in this block. At a soft
    // wrap they're on different lines, and the range's own rect is on either
    // one, or missing when the caret is next to spaces that aren't drawn.
    const before = drawnNear(node, off, -1, block);
    let after = drawnNear(node, off, 1, block);
    // A line wraps after its space. Before that space, the caret is still on
    // the upper line.
    if (before && after && after.gap && !before.gap) after = null;
    if (before && after && isWrap(before, after, getComputedStyle(block).direction === 'rtl')) {
      const up = edgeRect(before, 'right');
      const down = edgeRect(after, 'left');
      const asTarget = (q) => toField({ x: q.left, y: q.top, h: q.height });
      r = prefersUpper(st.hint, asTarget(up), asTarget(down)) ? up : down;
    } else if (before && after && r && before.node === after.node && before.height !== after.height) {
      // A big first letter (::first-letter) and the text after it.
      r = edgeRect(after, 'left');
    } else if (before && !before.box && (!r || (off === 0 && before.node !== node))) {
      // At the start of an inline element Chrome draws the caret at the end of
      // the text before it, in that text's size and outside any padding
      // (inline code, say). Unless there's right-to-left text, see below.
      const q = edgeRect(before, 'right');
      if (!r) r = q;
      else if (editableBidiX(range, r, st.hint === 'typed') == null) return { x: q.left, y: q.top, h: q.height };
    }
    if (r) {
      let x = editableBidiX(range, r, st.hint === 'typed') ?? r.left;
      const hangs = hangingBlock(range, block);
      if (hangs) {
        const b = hangs.getBoundingClientRect();
        x = Math.max(b.left, Math.min(b.right - 1, x));
      }
      return { x, y: r.top, h: r.height };
    }
    const edge = charEdge(node, off);
    if (edge) return edge;
    if (after) return boxCaret(after.node, after, false);
    if (before) return boxCaret(before.node, before, true);
    // Blank text between two blocks belongs to the next one.
    const next = node.nextElementSibling;
    const first = next && document.createTreeWalker(next, NodeFilter.SHOW_TEXT).nextNode();
    return (first && charEdge(first, 0)) || blockStart(node);
  }

  // The same for a caret between an element's children.
  function elementCaret(node, off) {
    const kids = node.childNodes;
    const direct = edgeOf(kids[off], false) || edgeOf(kids[off - 1], true);
    if (direct) return direct;
    // Past children that aren't drawn, like spaces at either end of a line.
    const block = blockOf(node);
    const after = kids[off] && drawnNear(kids[off], 0, 1, block);
    if (after) return boxCaret(after.node, after, false);
    const last = kids[off - 1];
    const before = last && drawnNear(last, last.length || 0, -1, block);
    return before ? boxCaret(before.node, before, true) : blockStart(node);
  }

  // The nearest block around a node, whose lines the node's text is on.
  function blockOf(node) {
    let block = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    while (block && block.parentElement && /^(inline|contents)$/.test(getComputedStyle(block).display)) block = block.parentElement;
    return block;
  }

  // The rect of the nearest drawn character before (dir -1) or after (dir 1)
  // offset off of a text node, in the same block and with no line break in
  // between: { left, right, top, bottom, height, node, box, gap }. `box` says
  // it isn't a character but an image, a chip or the like, and `gap` that
  // there's a space on the way, or it is one. null if there's none.
  function drawnNear(node, off, dir, block) {
    let gap = false;
    const found = (r, n, box) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height, node: n, box, gap });
    let n = node;
    let i = off;
    for (let left = 200; left > 0; left--) {
      if (n.nodeType === Node.TEXT_NODE) {
        while (dir < 0 ? i > 0 : i < n.length) {
          if (!left--) return null;
          const at = dir < 0 ? i - (isLow(n.data.charCodeAt(i - 1)) && i > 1 ? 2 : 1) : i;
          const end = dir < 0 ? i : i + (isHigh(n.data.charCodeAt(i)) && i + 1 < n.length ? 2 : 1);
          if (n.data[at] === '\n' && breaksLines(n)) return null;
          probe.setStart(n, at);
          probe.setEnd(n, end);
          const r = firstRect(probe.getClientRects());
          const space = isSpace(n.data, at) || n.data[at] === '\n';
          // A space that collapses at a soft wrap has an empty rect on either
          // line or both, or none. Before the caret it stands for the upper
          // line. After it, the text that follows says where the lower one is.
          if (space && (dir < 0 || !r || !r.width)) gap = true;
          if (r && (dir < 0 || r.width || !space)) return found(r, n, false);
          i = dir < 0 ? at : end;
        }
      } else if (n.localName === 'br') return null;
      else if (n !== node && isAtomic(n)) {
        const r = n.getBoundingClientRect();
        return r.height && getComputedStyle(n).display.startsWith('inline') ? found(r, n, true) : null;
      }
      // On to the next node in the block, in document order.
      let next = n.nodeType === Node.ELEMENT_NODE && !isAtomic(n) ? (dir < 0 ? n.lastChild : n.firstChild) : null;
      while (!next && n && n !== block) {
        next = dir < 0 ? n.previousSibling : n.nextSibling;
        if (!next) n = n.parentNode;
      }
      if (!next || n === block) return null;
      if (next.nodeType === Node.ELEMENT_NODE && !isAtomic(next) && next.localName !== 'br'
        && !/^(inline|contents)$/.test(getComputedStyle(next).display)) return null;
      if (next.nodeType !== Node.ELEMENT_NODE && next.nodeType !== Node.TEXT_NODE) {
        // A comment. Step over it.
        n = next;
        i = 0;
        continue;
      }
      n = next;
      i = dir < 0 && n.nodeType === Node.TEXT_NODE ? n.length : 0;
    }
    return null;
  }

  // Elements the caret goes around, not into.
  function isAtomic(el) {
    return REPLACED_OCCLUDERS.has(el.localName) || /^(input|textarea|select|button|math)$/.test(el.localName)
      || el.contentEditable === 'false' || (!el.isContentEditable && el.localName !== 'br')
      || /^inline-/.test(getComputedStyle(el).display);
  }

  // Whether newlines in a text node break the line.
  function breaksLines(node) {
    const cs = getComputedStyle(node.parentElement);
    const wsc = cs.getPropertyValue('white-space-collapse');
    return wsc ? wsc !== 'collapse' : cs.whiteSpace !== 'normal' && cs.whiteSpace !== 'nowrap';
  }

  // Whether `after` is on the line below `before`: lower, and not further
  // along (as a subscript after a superscript would be). Further along is to
  // the left in right-to-left text.
  function isWrap(before, after, rtl) {
    if (before.top + before.height / 2 >= after.top) return false;
    const mid = (before.left + before.right) / 2;
    return after.top >= before.bottom || (rtl
      ? after.right > Math.min(mid, before.left + before.height)
      : after.left < Math.max(mid, before.right - before.height));
  }

  // A zero-width rect at one side of a rect.
  function edgeRect(r, side) {
    const x = r[side];
    return { left: x, right: x, top: r.top, bottom: r.bottom, width: 0, height: r.height };
  }

  // The caret before or after what's drawn at r, a character or a box. Next to
  // a box in a line of text (a mention chip), Chrome's is as tall as the line,
  // or an image as the image. A block-level box gets one the height of the
  // text, at its top corner.
  function boxCaret(n, r, atEnd) {
    const holder = n.parentElement;
    const rtl = !!holder && getComputedStyle(holder).direction === 'rtl';
    const x = atEnd !== rtl ? r.right : r.left;
    if (n.nodeType !== Node.ELEMENT_NODE) return { x, y: r.top, h: r.height };
    const cs = getComputedStyle(n);
    if (!cs.display.startsWith('inline')) return { x, y: r.top, h: num(cs.fontSize) * 1.15 };
    const line = holder && cs.display === 'inline' && !REPLACED_OCCLUDERS.has(n.localName)
      ? num(getComputedStyle(holder).lineHeight) * scaleOf(r.height, n.offsetHeight) : 0;
    return line ? { x, y: r.top + (r.height - line) / 2, h: line } : { x, y: r.top, h: r.height };
  }

  // Spaces that wrap but aren't collapsed (pre-wrap) hang past the end of
  // their line, and a range's rect with them, but Chrome keeps the caret
  // inside the block's box (blink's caret_rect.cc). The block, when the caret
  // is next to such a space; null otherwise.
  function hangingBlock(range, block) {
    const node = range.startContainer;
    const off = range.startOffset;
    if (!block || (!isSpace(node.data, off - 1) && !isSpace(node.data, off))) return null;
    const cs = getComputedStyle(block);
    const hangs = /pre-wrap/.test(cs.whiteSpace)
      || (cs.getPropertyValue('white-space-collapse') === 'preserve' && cs.getPropertyValue('text-wrap-mode') === 'wrap');
    return hangs ? block : null;
  }

  // Where right-to-left text meets left-to-right text, a collapsed range has a
  // rect on each side, and Chrome draws the caret at one of them by the bidi
  // rules (see bidiCaretX). The text is that of the block holding the caret,
  // where a paragraph's bidi levels come from. null when there's no
  // right-to-left text, and the range's own rect is right.
  function editableBidiX(range, r, typed) {
    const node = range.startContainer;
    if (node.nodeType !== Node.TEXT_NODE) return null;
    let block = node.parentElement;
    while (block && block.parentElement && getComputedStyle(block).display.startsWith('inline')) block = block.parentElement;
    if (!block) return null;
    const cs = getComputedStyle(block);
    const rtl = cs.direction === 'rtl';
    // This runs every frame, so the answer is kept, as an offset from the
    // range's rect, until the text, the caret or the layout changes. Reading
    // the block's text is slow when all of a long document is in one block, so
    // while nothing about the caret changes that's only done now and then.
    const b = block.getBoundingClientRect();
    const spot = `${Math.round(r.left - b.left)}|${Math.round(r.top - b.top)}`;
    const quick = `${range.startOffset}|${typed}|${rtl}|${spot}|${r.width}|${r.height}|${block.clientWidth}|${node.length}`;
    const kept = editableBidi;
    const answer = () => (editableBidi.dx == null ? null : r.left + editableBidi.dx);
    const same = kept.node === node && kept.quick === quick;
    if (same && kept.uses++ < 30) return answer();
    const all = block.textContent;
    if (same && kept.all === all) {
      kept.uses = 0;
      return answer();
    }
    const plain = !needsBidi(all, rtl) && !bidiMarkup(block, node);
    const x = plain ? null : editableBidiLayout(range, r, node, block, cs, typed);
    editableBidi = { node, quick, all, uses: 0, dx: x == null ? null : x - r.left };
    return x;
  }

  // Whether elements in the block can turn text around although it has no
  // right-to-left characters: an element around the caret that's
  // right-to-left or sets unicode-bidi, or one in the block that likely does.
  function bidiMarkup(block, node) {
    for (let e = node.parentElement; e && e !== block; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.direction === 'rtl' || s.unicodeBidi !== 'normal') return true;
    }
    return !!block.querySelector('[dir], bdi, bdo, [style*="direction"], [style*="unicode-bidi"]');
  }

  // The bidi controls an inline element's direction and unicode-bidi amount
  // to (CSS Writing Modes, 2.4.2), as Chrome adds them to the text it lays out.
  function bidiControls(cs) {
    const r = cs.direction === 'rtl';
    switch (cs.unicodeBidi) {
      case 'embed': return [r ? '\u202b' : '\u202a', '\u202c'];
      case 'isolate': return [r ? '\u2067' : '\u2066', '\u2069'];
      case 'bidi-override': return [r ? '\u202e' : '\u202d', '\u202c'];
      case 'isolate-override': return [r ? '\u2067\u202e' : '\u2066\u202d', '\u202c\u2069'];
      case 'plaintext': return ['\u2068', '\u2069'];
      default: return ['', ''];
    }
  }

  function editableBidiLayout(range, r, node, block, cs, typed) {
    // The block's text, nested blocks left out, with <br> as a newline and
    // the bidi controls inline elements amount to. Those aren't in any text
    // node, so they take no room and no caret stops at them.
    const keepBreaks = /pre/.test(cs.whiteSpace) || /preserve|break/.test(cs.getPropertyValue('white-space-collapse'));
    const nodes = [];
    const starts = [];
    const splits = new Set();
    const virtual = new Set();
    let text = '';
    let k = -1;
    const add = (controls) => {
      for (const c of controls) {
        splits.add(text.length);
        virtual.add(text.length);
        text += c;
        splits.add(text.length);
      }
    };
    const walk = (parent) => {
      for (let n = parent.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === Node.TEXT_NODE) {
          if (n === node) k = text.length + range.startOffset;
          nodes.push(n);
          starts.push(text.length);
          splits.add(text.length);
          text += keepBreaks ? n.data : n.data.replace(/[\n\r]/g, ' ');
        } else if (n.nodeType === Node.ELEMENT_NODE) {
          if (n.localName === 'br') {
            text += '\n';
            continue;
          }
          const ecs = getComputedStyle(n);
          if (ecs.display === 'contents') walk(n);
          else if (/^inline-/.test(ecs.display) || (ecs.display === 'inline' && REPLACED_OCCLUDERS.has(n.localName))) {
            // An image (emoji, often) or a box like a mention chip counts as
            // one neutral character, U+FFFC.
            splits.add(text.length);
            nodes.push(n);
            starts.push(text.length);
            text += '\ufffc';
            splits.add(text.length);
          } else if (ecs.display.startsWith('inline')) {
            const [open, close] = bidiControls(ecs);
            add(open);
            walk(n);
            add(close);
          }
        }
      }
    };
    walk(block);
    if (k < 0) return null;
    const para = paraStyle(cs);
    const wsc = cs.getPropertyValue('white-space-collapse');
    const src = {
      text,
      levels: bidiLevels(text, k, para),
      base: (i) => paragraphBase(text, i, para),
      splits,
      virtual,
      solidSpaces: wsc === 'break-spaces' || cs.whiteSpace === 'break-spaces',
      collapse: wsc ? /^collapse|preserve-breaks/.test(wsc) : !/pre(-wrap)?$|break-spaces/.test(cs.whiteSpace),
      rects(i, j) {
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (starts[mid] <= i) lo = mid;
          else hi = mid - 1;
        }
        const n = nodes[lo];
        if (!n) return [];
        if (n.nodeType === Node.ELEMENT_NODE) return i === starts[lo] ? [n.getBoundingClientRect()] : [];
        if (i < starts[lo] || i - starts[lo] >= n.length) return [];
        probe.setStart(n, i - starts[lo]);
        probe.setEnd(n, Math.min(j - starts[lo], n.length));
        return probe.getClientRects();
      },
    };
    return bidiCaretX(src, k, r, typed);
  }

  function charEdge(text, off) {
    if (off < text.length) {
      probe.setStart(text, off);
      probe.setEnd(text, off + 1);
      const r = firstRect(probe.getClientRects());
      if (r) return { x: r.left, y: r.top, h: r.height };
    }
    if (off > 0) {
      probe.setStart(text, off - 1);
      probe.setEnd(text, off);
      const r = lastRect(probe.getClientRects());
      if (r) return { x: r.right, y: r.top, h: r.height };
    }
    return null;
  }

  function edgeOf(n, atEnd) {
    if (!n) return null;
    if (n.nodeType === Node.TEXT_NODE) return n.length ? charEdge(n, atEnd ? n.length : 0) : null;
    if (n.nodeType !== Node.ELEMENT_NODE) return null;
    // Only inline boxes: a block's rect is the whole block, not a line.
    // Except an image, which Tailwind and others make a block.
    if (REPLACED_OCCLUDERS.has(n.localName)) {
      const r = n.getBoundingClientRect();
      return r.height ? boxCaret(n, r, atEnd) : null;
    }
    if (n.localName !== 'br' && !getComputedStyle(n).display.startsWith('inline')) return null;
    const rects = n.getClientRects();
    const r = atEnd ? lastRect(rects) : firstRect(rects);
    return r ? { x: atEnd ? r.right : r.left, y: r.top, h: r.height } : null;
  }

  // Last resort: the start of the first line of the block holding the caret.
  function blockStart(node) {
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!el) return null;
    const b = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const fs = num(cs.fontSize);
    const lh = cs.lineHeight === 'normal' ? fs * 1.2 : num(cs.lineHeight);
    const h = fs * 1.15;
    const left = b.left + num(cs.borderLeftWidth) + num(cs.paddingLeft);
    const right = b.right - num(cs.borderRightWidth) - num(cs.paddingRight);
    const align = cs.textAlign;
    const rtl = cs.direction === 'rtl';
    const indent = num(cs.textIndent);
    let x = left + indent;
    if (align === 'center') x = (left + indent + right) / 2;
    else if (align === 'right' || align === '-webkit-right' || (rtl ? align === 'start' || align === 'justify' : align === 'end')) x = right - indent;
    return { x, y: b.top + num(cs.borderTopWidth) + num(cs.paddingTop) + (lh - h) / 2, h };
  }

  // ---------- frame loop ----------

  function loop() {
    if (!rafId && active && !paused) rafId = requestAnimationFrame(frame);
  }

  function frame(now) {
    rafId = 0;
    const st = active;
    if (!st) return;
    try {
      if (!st.el.isConnected || deepActive() !== st.el) {
        evaluate();
        return;
      }
      if (!TEST && !document.hasFocus()) {
        // The window lost focus; its 'focus' event brings us back.
        setShown(false);
        return;
      }
      // The page can undo the email swap, or set the field's value, from script,
      // with no event to go by.
      if (email && email.el === st.el && !emailHolds()) return;
      // The field no longer says where its caret is (the page changed its type
      // to number, say), so there's nothing to draw. Its own caret comes back.
      if (st.kind === 'field' && st.el.selectionStart == null) {
        deactivate();
        return;
      }
      if (!paused) rafId = requestAnimationFrame(frame);
      const dt = st.t ? Math.min(0.1, (now - st.t) / 1000) : 0;
      st.t = now;
      st.n++;
      if (!keepAttached(st)) return;
      readUnit();
      if (st.n % 30 === 0) {
        if (!isUpright(st.el, st.cs)) {
          deactivate();
          return;
        }
        followColor(st);
        st.clippers = clippers(st.el);
        st.stickies = stickies(st.el);
        st.chain = rootChain(st.el);
        syncLayer(st.el, false);
      }

      const box = readBox(st.el, st.cs);
      const target = measure(st, box);
      const clip = target && target !== SELECTED ? clipBox(st, box) : null;
      if (!clip) {
        setShown(false);
        return;
      }
      step(st, target, dt);

      // Snap to device pixels so the resting caret is crisp, like the native one.
      const dpr = devicePixelRatio || 1;
      const snap = (v) => Math.round(v * dpr) / dpr;
      const w = settings.width;
      const vx = box.left + box.sx * (box.cl + st.pos.x - box.sl) - w / 2;
      const vy = box.top + box.sy * (box.ct + st.pos.y - box.st);
      const ch = st.pos.h * box.sy;
      // Everything is drawn relative to the anchored host. While only the page
      // or a scroll container moves, these numbers stay the same, so nothing
      // gets rewritten and Chrome's scrolling carries the caret by itself.
      syncAnchor(st);
      const hr = host.getBoundingClientRect();
      hostAt = hr;
      const visClip = clipOcclusion(st, box, clip, vx, vy, w, ch);
      if (!visClip) {
        setOccluded(true);
        return;
      }
      setOccluded(false);
      const l = snap(visClip.l);
      const t = snap(visClip.t);
      const { x: ux, y: uy } = unit;
      place((l - hr.left) / ux, (t - hr.top) / uy, (snap(visClip.r) - l) / ux, (snap(visClip.b) - t) / uy,
        (snap(vx) - l) / ux, (snap(vy) - t) / uy, w / ux, snap(ch) / uy);
      if (settings.rainbow && settings.colorMode === 'custom') caretEl.style.background = rainbowColor();
      setShown(true);
    } catch (err) {
      deactivate();
      if (TEST) throw err;
    }
  }

  // Every mode arrives in about `duration` and retargets mid-flight without a
  // kink, since each keystroke moves the target before the caret gets there.
  // - ease-out: exponential approach; starts fast, settles gently.
  // - ease-in-out: critically damped spring; keeps its velocity across
  //   retargets, so it speeds up and slows down smoothly.
  // - spring: underdamped spring that overshoots a little.
  // - linear: constant speed, recomputed from the remaining gap on retarget.
  // The springs use their exact solutions, so they stay stable at any frame rate.
  function step(st, tgt, dt) {
    if (!st.pos) {
      st.pos = { ...tgt };
      st.vel = { x: 0, y: 0, h: 0 };
      st.tgt = tgt;
      restartBlink();
      return;
    }
    const prev = st.tgt;
    const moved = Math.abs(prev.x - tgt.x) > 0.01 || Math.abs(prev.y - tgt.y) > 0.01 || Math.abs(prev.h - tgt.h) > 0.01;
    if (moved) restartBlink();
    st.tgt = tgt;
    const p = st.pos;
    const v = st.vel;
    const dur = settings.duration / 1000;
    // No glide, or a jump of more than a screen (Ctrl+End in a long document):
    // just land.
    if (!(dur > 0) || Math.abs(tgt.y - p.y) > innerHeight) {
      Object.assign(p, tgt);
      v.x = v.y = v.h = 0;
      return;
    }
    if (moved || !st.lin) {
      st.lin = { x: Math.abs(p.x - tgt.x) / dur, y: Math.abs(p.y - tgt.y) / dur, h: Math.abs(p.h - tgt.h) / dur };
    }
    const w = 4.74 / dur; // a critically damped spring is ~95% there at t = 4.74/w
    for (const key of ['x', 'y', 'h']) {
      const x0 = p[key] - tgt[key];
      const v0 = v[key];
      let x1;
      let v1 = 0;
      // The caret's height never bounces.
      const mode = key === 'h' && settings.easing === 'spring' ? 'ease-in-out' : settings.easing;
      if (mode === 'linear') {
        x1 = x0 - Math.sign(x0) * Math.min(Math.abs(x0), st.lin[key] * dt);
      } else if (mode === 'ease-in-out') {
        const e = Math.exp(-w * dt);
        x1 = (x0 + (v0 + w * x0) * dt) * e;
        v1 = (v0 - w * (v0 + w * x0) * dt) * e;
      } else if (mode === 'spring') {
        const z = 0.7; // ~5% overshoot
        const wd = w * Math.sqrt(1 - z * z);
        const e = Math.exp(-z * w * dt);
        const b = (v0 + z * w * x0) / wd;
        const c = Math.cos(wd * dt);
        const sn = Math.sin(wd * dt);
        x1 = e * (x0 * c + b * sn);
        v1 = e * (v0 * c - (x0 * wd + z * w * b) * sn);
      } else {
        x1 = x0 * Math.exp((-3 / dur) * dt); // ~95% there at `duration`
      }
      if (Math.abs(x1) < 0.05 && Math.abs(v1) < 2) {
        x1 = 0;
        v1 = 0;
      }
      p[key] = tgt[key] + x1;
      v[key] = v1;
    }
  }

  // ---------- Google Docs ----------

  // Docs paints the document on a canvas and draws its own cursor
  // (.kix-cursor, whose .kix-cursor-caret is a left border), so evaluate()
  // finds no field to measure and steps aside. Instead, Docs' cursor gets a CSS
  // transition whose timing curve is step()'s, so it glides like it does
  // everywhere else, plus the width, color and blink settings. Only your own
  // cursor: Docs gives it a blink class while the document has focus, and it's
  // tagged so the styles stay while you type. Collaborators' cursors keep
  // their colors. If Docs renames these classes, nothing matches and Docs'
  // cursor just carries on as before.
  const DOCS = (location.hostname === 'docs.google.com' && location.pathname.startsWith('/document/'))
    || (TEST && !!globalThis.__SMOOTHCARET_DOCS__);
  const OWN = '[data-smooth-caret]';
  let docsLook = null; // width, color and blink
  let docsMotion = null; // the transition, off while the document scrolls
  let docsColor = null;
  let docsOwn = null;
  let docsTimer = 0;
  let docsRaf = 0;
  let docsScrolling = 0;

  function updateDocs() {
    const on = isOn();
    if (on && !docsLook) {
      docsLook = new CSSStyleSheet();
      docsMotion = new CSSStyleSheet();
      // Docs scrolls its editor to follow the cursor. A running transition
      // would make the cursor trail the text, so it's switched off (which also
      // lands any glide in flight) until the scrolling stops.
      addEventListener('scroll', () => {
        if (!docsMotion || docsLook.disabled) return;
        docsMotion.disabled = true;
        clearTimeout(docsScrolling);
        docsScrolling = setTimeout(() => {
          docsMotion.disabled = !isOn();
        }, 150);
      }, true);
    }
    if (!docsLook) return;
    docsLook.disabled = docsMotion.disabled = !on;
    clearInterval(docsTimer);
    cancelAnimationFrame(docsRaf);
    docsTimer = docsRaf = 0;
    if (!on) return;

    const { timing, ms } = easingCss();
    const glide = ['left', 'top', 'transform'].map((p) => `${p} ${ms}ms ${timing}`).join(', ');
    docsMotion.replaceSync(ms ? `
      ${OWN} { transition: ${glide} !important; }
      ${OWN} .kix-cursor-caret { transition: height ${ms}ms ${timing} !important; }
    ` : '');
    docsLook.replaceSync(`
      ${OWN} .kix-cursor-caret { border-left-width: ${settings.width}px !important; }
      ${OWN} .kix-cursor-caret {}
      ${settings.blink ? '' : `
        .docs-text-ui-cursor-blink, .docs-text-ui-cursor-blink .kix-cursor-caret { animation: none !important; opacity: 1 !important; }
        .docs-text-ui-cursor-blink .kix-cursor-caret { visibility: visible !important; }
      `}
    `);
    // Set through the CSSOM rather than written into the CSS text, so a color
    // that isn't valid CSS is just ignored.
    docsColor = docsLook.cssRules[1].style;
    if (settings.colorMode === 'custom') {
      const paint = () => {
        docsColor.setProperty('border-color', settings.rainbow ? rainbowColor() : settings.color, 'important');
        if (settings.rainbow) docsRaf = requestAnimationFrame(paint);
      };
      paint();
    }
    docsTimer = setInterval(trackDocsCursor, 250);
    trackDocsCursor();
  }

  // Finds your cursor (the one with the blink class) and tags it, and keeps
  // the two sheets adopted in case Docs replaces the document's list.
  function trackDocsCursor() {
    const sheets = document.adoptedStyleSheets;
    if (!sheets.includes(docsLook)) document.adoptedStyleSheets = [...sheets, docsMotion, docsLook];
    const blink = document.querySelector('.docs-text-ui-cursor-blink');
    const own = blink && (blink.closest('.kix-cursor') || blink);
    if (own && own !== docsOwn) {
      if (docsOwn) docsOwn.removeAttribute('data-smooth-caret');
      docsOwn = own;
      own.setAttribute('data-smooth-caret', '');
    }
  }

  // step()'s path for one jump from rest with the current settings, as a CSS
  // linear() timing function, and how long it takes to settle.
  function easingCss() {
    const dt = 1 / 120;
    const st = { pos: null };
    step(st, { x: 0, y: 0, h: 0 }, 0);
    const xs = [0];
    while (xs.length < 1200 && (xs.length === 1 || st.pos.x !== 20)) {
      step(st, { x: 20, y: 0, h: 0 }, dt);
      xs.push(st.pos.x / 20);
    }
    if (xs.length < 3) return { ms: 0 };
    const n = Math.min(40, xs.length - 1);
    const points = Array.from({ length: n + 1 }, (_, i) => +xs[Math.round((i * (xs.length - 1)) / n)].toFixed(4));
    return { timing: `linear(${points.join(', ')})`, ms: Math.round((xs.length - 1) * dt * 1000) };
  }

  // ---------- settings ----------

  function topHostname() {
    try {
      return window.top.location.hostname;
    } catch {
      // Cross-origin frame: the top origin is still readable here.
      const ao = location.ancestorOrigins;
      if (ao && ao.length) {
        try {
          return new URL(ao[ao.length - 1]).hostname;
        } catch {
          // Opaque origin.
        }
      }
      return location.hostname;
    }
  }

  function applySettings() {
    rainbowBase = null;
    applyBlink();
    if (active && caretEl) caretEl.style.background = colorFor(active);
    lastCaret = '';
    evaluate();
    if (DOCS) updateDocs();
  }

  function loadSettings() {
    try {
      ext.storage.local.get(DEFAULTS, (s) => {
        settings = { ...DEFAULTS, ...s };
        applySettings();
      });
      ext.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        for (const [key, { newValue }] of Object.entries(changes)) settings[key] = newValue ?? DEFAULTS[key];
        applySettings();
      });
    } catch {
      // No extension context (the extension was reloaded under us). Defaults.
      applySettings();
    }
  }

  // ---------- wiring ----------

  // Named, and added again whenever the page replaces its whole document with
  // document.open() (old rich text editors build their iframe that way): that
  // takes every listener off the window. Adding one that's still there does
  // nothing.
  const listeners = [];
  const on = (target, type, fn, capture = true) => listeners.push([target, type, fn, capture]);
  const listen = () => {
    for (const [target, type, fn, capture] of listeners) target.addEventListener(type, fn, capture);
  };
  new MutationObserver(() => {
    listen();
    evaluate();
  }).observe(document, { childList: true });

  // Hints for soft wraps, see prefersUpper().
  const mac = /Mac/.test(navigator.platform);
  on(window, 'keydown', (e) => {
    if (!active) return;
    const { key } = e;
    const lineEnd = active.cs.direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    if (key === 'End' || (mac && e.metaKey && key === lineEnd) || (mac && e.ctrlKey && key === 'e')) {
      setHint('end');
      return;
    }
    const emacs = mac && e.ctrlKey ? { p: -1, n: 1 }[key] : 0;
    const dir = emacs || (e.metaKey || e.altKey || e.shiftKey ? 0 : { ArrowUp: -1, ArrowDown: 1 }[key]);
    if (!dir) {
      // Other keys that move the caret. Not every key: Cmd on its own, or
      // Cmd+C, leaves it at the end of the line it's on.
      if (/^(Arrow|Home|Page)/.test(key)) setHint(null);
      return;
    }
    // Where the caret is now, not where it's drawn: it may still be gliding.
    const t = measure(active, readBox(active.el, active.cs));
    if (t && t !== SELECTED) setHint({ dir, from: t.y + t.h / 2, h: t.h });
  });
  const pointerHint = (e) => {
    if (active && (e.type === 'mousedown' || e.buttons) && isIn(e.composedPath(), active.el)) aim(e.clientY);
  };
  on(window, 'mousedown', pointerHint);
  on(window, 'pointermove', pointerHint);
  // Tab moves focus during this same keydown, so the flag is down again by the
  // time a timer runs. See startEmail().
  on(window, 'keydown', (e) => {
    if (e.key !== 'Tab') return;
    tabbing = true;
    setTimeout(() => {
      tabbing = false;
    });
  });
  // A press focuses the field during this same mousedown, so the path is gone
  // again by the time a timer runs. See startEmail().
  on(window, 'mousedown', (e) => {
    pressPath = e.composedPath();
    pressY = e.clientY;
    setTimeout(() => {
      pressPath = null;
    });
  });
  on(window, 'focusin', () => {
    evaluate();
    lookAgain();
  });
  // A field can turn into one of ours after it got focus: a page takes
  // readonly off on focus (to keep autofill away), a search box grows from
  // nothing, a dialog scales or fades in. While something that isn't ours has
  // focus, these say it may be worth another look, at most once a frame.
  let looking = 0;
  function lookAgain() {
    if (active || looking || !isOn()) return;
    looking = requestAnimationFrame(() => {
      looking = 0;
      if (!active) evaluate();
    });
  }
  for (const type of ['input', 'transitionend', 'animationend', 'keyup', 'mouseup']) on(window, type, lookAgain);
  on(document, 'selectionchange', lookAgain);
  // Text that an email field stores differently is about to be typed, pasted
  // or dropped in. The field goes back to Chrome before it lands.
  on(window, 'beforeinput', (e) => {
    if (email && !e.isComposing && typeof e.data === 'string' && !plainEmail(e.data) && deepActive() === email.el) {
      releaseEmail(false);
    }
  });
  // Runs before the page's own input handlers, so they see the new validity.
  // Text from an input method only counts once it's committed.
  on(window, 'input', (e) => {
    if (email && !e.isComposing) emailHolds();
    // Where typed or deleted text meets text of the other direction, Chrome
    // keeps the caret against the text before it (upstream), where moving
    // the caret or setting it from script puts it against the text after.
    if (active && /^(insert|delete)/.test(e.inputType) && e.inputType !== 'insertParagraph' && e.inputType !== 'insertLineBreak') setHint('typed');
  });
  on(window, 'compositionend', () => {
    if (email) emailHolds();
  });
  // Pages look their email field up by [type="email"] when a form is sent, and
  // Enter sends one with focus still in the field. So it's an email field
  // again while the page handles that, and swapped back right after, before
  // the next frame.
  const unswap = () => {
    if (!email) return;
    stopEmail();
    setTimeout(evaluate);
  };
  on(window, 'keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) unswap();
  });
  on(window, 'submit', unswap);
  // Submitting a form or building FormData while a swapped email field still
  // has focus reads Chrome's raw text value; trim it the way Chrome would.
  on(window, 'formdata', trimFormData);
  function trimFormData(e) {
    if (!email || !email.el.name || email.el.form !== e.target) return;
    const raw = rawValue(email.el);
    const clean = trimEmail(raw, email.el.multiple);
    if (raw === clean) return;
    const name = email.el.name;
    const all = e.formData.getAll(name);
    const idx = all.indexOf(raw);
    if (idx === -1) return;
    if (all.length === 1) {
      e.formData.set(name, clean);
    } else {
      all[idx] = clean;
      e.formData.delete(name);
      for (const v of all) e.formData.append(name, v);
    }
  }
  on(window, 'focusout', () => queueMicrotask(evaluate));
  on(window, 'focus', (e) => e.target === window && evaluate(), false);
  on(window, 'blur', (e) => e.target === window && setShown(false), false);
  listen();
  if (document.fonts) {
    document.fonts.addEventListener('loadingdone', () => {
      if (active) active.cache = null;
    });
  }
  loadSettings();

  // In the extension's own popup, popup.js sends changes straight here so the
  // try-it field previews them without waiting on storage. Only listened for
  // on extension pages, so web pages can't send it.
  if (location.protocol === 'chrome-extension:') {
    addEventListener('smoothcaret:preview', (e) => {
      Object.assign(settings, e.detail);
      applySettings();
    });
  }

  if (TEST) {
    globalThis.__smoothCaretDebug = {
      // Where the caret would sit right now for el, in viewport coordinates.
      target(el) {
        ensureBuilt();
        const cs = getComputedStyle(el);
        const box = readBox(el, cs);
        const t = kindOf(el) === 'field'
          ? layoutField(el, cs, fieldText(el, cs), el.selectionStart, box, textWidth(el, cs, box))
          : editableTarget({ el }, box);
        if (!t || t === SELECTED) return null;
        const toViewport = (c) => ({
          x: box.left + box.sx * (box.cl + c.x - box.sl),
          y: box.top + box.sy * (box.ct + c.y - box.st),
          h: c.h * box.sy,
        });
        return { ...toViewport(t), up: t.up && toViewport(t.up) };
      },
      // Returns what the changed settings were, to put back with another set().
      set(s) {
        const was = Object.fromEntries(Object.keys(s).map((key) => [key, settings[key]]));
        Object.assign(settings, s);
        applySettings();
        return was;
      },
      // Runs one caret jump of `to` px through step() at a fixed frame rate,
      // without the DOM. Returns x after each frame.
      simulate(easing, duration, to, dt = 1 / 60, frames = 60) {
        const saved = { easing: settings.easing, duration: settings.duration };
        Object.assign(settings, { easing, duration });
        const st = { pos: null };
        step(st, { x: 0, y: 0, h: 10 }, 0);
        const xs = [];
        for (let i = 0; i < frames; i++) {
          step(st, { x: to, y: 0, h: 10 }, dt);
          xs.push(st.pos.x);
        }
        Object.assign(settings, saved);
        return xs;
      },
      // Runs one frame of the caret loop now, for tests where rAF is paused.
      tick(now = performance.now()) {
        evaluate();
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
        frame(now);
      },
      // Stops (or restarts) the frame loop, to see what the browser moves alone.
      pause(on) {
        paused = on;
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
        if (!on) loop();
      },
      // The drawn caret's rect in viewport coordinates.
      caretRect() {
        return caretEl && caretEl.getBoundingClientRect();
      },
      // The clip box's rect in viewport coordinates.
      clipRect() {
        return clipEl && clipEl.getBoundingClientRect();
      },
      occluded() {
        return occluded;
      },
      layer() {
        return { topLayer: hostTopLayer, zIndex: hostZ };
      },
      // The drawn caret's color.
      caretColor() {
        return caretEl && getComputedStyle(caretEl).backgroundColor;
      },
      keepNative(on) {
        keepNative = on;
        if (active) setHide(true);
      },
      get active() {
        return active && active.el;
      },
    };
  }
})();
