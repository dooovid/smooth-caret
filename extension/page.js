// Smooth Caret, page side: runs in the page's own JavaScript world. content.js
// runs in the extension's isolated world, where changes to built-in objects
// aren't visible to the page's scripts.
//
// While you type in an email field, content.js gives it a made-up type so
// Chrome hands out its caret position, and tags it data-smooth-caret-email
// (see "email fields" in content.js). The page's scripts should still see an
// email field, so a tagged field's `type` property says "email", and its
// `value` trims spaces the way Chrome's email sanitization does. Every other
// input gets the browser's own answer.
//
// Setting a tagged field's `type` to "email" is a no-op, as it is on a real
// email field. React 19 writes every input's type on every render, so without
// this the first keystroke made the field a real email field again, its caret
// position went back to null, and the caret vanished until the next focus.
(() => {
  'use strict';
  if (globalThis.__smoothCaretPageLoaded) return;
  globalThis.__smoothCaretPageLoaded = true;

  const proto = HTMLInputElement.prototype;
  const type = Object.getOwnPropertyDescriptor(proto, 'type');
  if (!type || !type.get || !type.set) return;
  const realType = type.get;
  const setType = type.set;
  const hasAttribute = Element.prototype.hasAttribute;
  const TAG = 'data-smooth-caret-email';
  const isTagged = (el) => hasAttribute.call(el, TAG) && realType.call(el) === 'text';

  Object.defineProperty(proto, 'type', {
    ...type,
    get() {
      const t = realType.call(this);
      return t === 'text' && hasAttribute.call(this, TAG) ? 'email' : t;
    },
    set(v) {
      if (typeof v === 'string' && v.toLowerCase() === 'email' && hasAttribute.call(this, TAG)) return;
      setType.call(this, v);
    },
  });

  // Matches HTML's email value sanitization for ASCII whitespace so spaces
  // typed or set on a swapped email field don't leak to the page.
  const trimEdge = (s) => s.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  const trimEmail = (v, multiple) => {
    const clean = v.replace(/[\r\n]/g, '');
    return multiple ? clean.split(',').map(trimEdge).join(',') : trimEdge(clean);
  };

  const value = Object.getOwnPropertyDescriptor(proto, 'value');
  const multiple = Object.getOwnPropertyDescriptor(proto, 'multiple');
  if (!value || !value.get || !value.set || !multiple || !multiple.get) return;
  const realValueGet = value.get;
  const realValueSet = value.set;
  const realMultiple = multiple.get;

  // Exposed via Symbol so content.js can read the untrimmed visual text when
  // both scripts run in the same world (smooth-caret.js and tests).
  globalThis[Symbol.for('smoothCaret.rawValue')] = realValueGet;

  Object.defineProperty(proto, 'value', {
    ...value,
    get() {
      const v = realValueGet.call(this);
      return isTagged(this) ? trimEmail(v, realMultiple.call(this)) : v;
    },
    set(v) {
      if (isTagged(this)) {
        realValueSet.call(this, trimEmail(v === null ? '' : String(v), realMultiple.call(this)));
        return;
      }
      realValueSet.call(this, v);
    },
  });

  // If a framework (like React's _valueTracker) installed an own `value`
  // property on an input before this script ran (pasted smooth-caret.js or a
  // reloaded extension), wrap that descriptor too so it sees trimmed values.
  const wrappedOwn = new WeakSet();
  function wrapOwnValue(el) {
    if (!el || el.localName !== 'input' || wrappedOwn.has(el)) return;
    const own = Object.getOwnPropertyDescriptor(el, 'value');
    if (!own || !own.configurable || !own.get || !own.set) return;
    const ownGet = own.get;
    const ownSet = own.set;
    Object.defineProperty(el, 'value', {
      ...own,
      get() {
        const v = ownGet.call(this);
        return isTagged(this) ? trimEmail(v, realMultiple.call(this)) : v;
      },
      set(v) {
        if (isTagged(this)) v = trimEmail(v === null ? '' : String(v), realMultiple.call(this));
        ownSet.call(this, v);
      },
    });
    wrappedOwn.add(el);
  }
  addEventListener('focusin', (e) => {
    const path = e.composedPath();
    wrapOwnValue(path[0]);
  }, true);
  wrapOwnValue(document.activeElement);
})();
