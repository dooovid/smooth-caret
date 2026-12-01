// Smooth Caret, page side: runs in the page's own JavaScript world. content.js
// runs in the extension's isolated world, where changes to built-in objects
// aren't visible to the page's scripts.
//
// While you type in an email field, content.js gives it a made-up type so
// Chrome hands out its caret position, and tags it data-smooth-caret-email
// (see "email fields" in content.js). The page's scripts should still see an
// email field, so a tagged field's `type` property says "email". Every other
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
})();
