# Development

- `extension/` is the Chrome extension as it ships. There's no build step: load it unpacked, or zip it for the store.
- `smooth-caret.js` is the same caret plus the popup's settings UI and a menu window, as one script for pages an extension can't reach (Electron apps). It's generated from `extension/` and `dev/inject/`, and the latest build is committed, so nobody has to build anything to use it.
- `dev/inject/` holds the menu window, the settings store and `build.mjs`.
- `dev/test/` holds the test pages.
- `dev/store/` holds the Chrome Web Store listing text and images. `dev/package.sh` makes the store zip.

## Rebuilding smooth-caret.js

After changing `extension/` or `dev/inject/`:

```bash
node dev/inject/build.mjs
```

The build turns the popup's markup into a JSON tree that's put together element by element, and loads the styles as constructed stylesheets. So it works on pages whose security policy blocks inline styles and enforces Trusted Types. `dev/test/inject.html` is such a page.

## Keeping the settings UI quick the first time

Chrome compiles a GPU shader for each kind of thing it draws, the first time it draws it, and keeps it. Until then the frame waits. That's why a UI can stutter right after it's installed or injected, or after a Chrome or Electron update, and then run smoothly. In 1.0.6 the injected menu needed 75 of them. With nothing cached it froze as it opened (0.8s on a Mac's GPU, 1.5s on Chrome's software renderer), then again on the first tab switch and the first dropdown, and the opening animation never showed. There is no way for a page or an extension to build shaders ahead of time, so now they're all built in one go, before anything moves, the first time the UI opens on each browser version:

- While the `opening` class is on, ui.js draws everything the UI will need later at 1% opacity, too faint to see: the hidden tab, the color picker a second time (a redraw needs a shader the first draw doesn't), and boxes blurred at each size the tab switch's blur passes through. It has to really be painted: Chrome skips painting anything at opacity 0 or `visibility: hidden`, which then warms nothing.
- `afterGpuCatchesUp` in ui.js then waits until the GPU has drawn all that. `requestAnimationFrame` runs a few frames ahead of the GPU, so a shader stall shows up a little later as long frames. It waits for 120ms of normal frames after the last long one, and 150ms at least. Time the page spends hidden doesn't count, since nothing is drawn then: the wait starts over when the page is shown.
- Only then does the injected window animate in (`ready` in dev/inject/menu.js). Until then it's drawn in its starting pose at 1% opacity, so its own shaders are built too. Otherwise the pause would land in the middle of the animation and swallow it.

With nothing cached, the wait before the menu shows grew (3.3s on the software renderer, which also has to blur on the CPU). In exchange, the animation plays in full and every first click after it is smooth. Built shaders stay cached until the browser updates, so ui.js remembers the version it last finished warming up on (`smoothCaret.gpuWarm` in localStorage, the full version from `navigator.userAgentData`). The pasted build only has the page's localStorage, so it remembers per site: on a site it hasn't run on before it warms up again, which takes about 150ms when the shaders are already built. On that version it skips the blur boxes and doesn't hold the entrance: the menu opens on the next frame, like 1.0.6 did. To keep it that way:

- Anything new that only shows up later (another tab, a popover) needs warming the same way. Run dev/inject's build, open the menu in a fresh Chrome profile and check its first use builds no shaders: trace `disabled-by-default-skia.shaders` and look for `createGraphicsPipeline`.
- An animated `filter: blur()` needs shaders for each blur size, in three variants that depend on whether what's blurred is solid or see-through. `blurWarmup` in ui.js covers 0.1px to 3px, both kinds. A bigger blur needs bigger sizes in its list.
- Keep stroked SVG paths (`<path>` with a stroke) out of the popup's own layer. One is enough for Chrome to draw the whole layer with 4x multisampling, which needs a second copy of most shaders and costs more on every repaint. Straight segments are fine as `<line>`s. The eyedropper's curves get a layer of their own (`will-change: transform`).
- Don't round the corners of a box whose border is missing on one side, clip to rounded corners that aren't all the same, or scale a rounded box inside a clip. Chrome paints those through polygon clips, which also switches on multisampling. The easing dropdown draws its box with a `::before` inside a plain rectangular clip, and its highlight swells with side shadows rather than `scale`, for this reason.

The caret itself costs nothing here: a page compiles the same shaders with or without the extension.

## How it finds the caret

The old [smoothcaret](https://github.com/dooovid/smoothcaret) library measured text with `canvas.measureText` relative to a wrapper it inserted. That breaks with real-world padding and nesting, and it can't do line wrapping. This version asks the browser for absolute positions instead:

- **contenteditable**: `getSelection().getRangeAt(0).getClientRects()` returns the caret's rect in viewport coordinates. Every wrapper, padding, transform and scroll offset is already applied. Empty lines, where Chrome returns no rect, fall back to the neighbouring character or line box. The page's DOM is never modified, since editors like ProseMirror watch it.
- **input / textarea**: their text sits in a closed shadow tree that ranges can't reach. The extension copies only the field's *own* text-layout styles (font, padding, letter-spacing, tab-size, text-transform, `-webkit-text-security` for passwords…) onto a hidden mirror div of the same content width. The browser lays the text out there, which gives the caret's offset inside the field. The width is the field's own to a fraction of a pixel, taken from its computed width, since `clientWidth` is rounded to whole pixels. On a display scaled to 125% or 150%, or at a browser zoom other than 100%, a field is rarely a whole number of pixels wide (Google Forms' paragraph field is 590.4px at 125%), and a mirror half a pixel off wraps a line one word sooner or later every so often, which leaves the caret a word or a line away from there on. `field.getBoundingClientRect()` then places it on the page. Ancestor padding and nesting never enter the math. Password fields put placeholder characters in the mirror instead of the password: one per grapheme, padded to the same length, since Chrome draws one dot per grapheme. The dots and every offset come out the same, and the password is never copied.
- **Soft wraps**: the end of one wrapped line and the start of the next share one `selectionStart`. The extension shows the start of the next line, as Chrome does, unless you just pressed End/⌘→ or clicked to the right of the upper line.

The caret animates in the field's unscrolled content coordinates. Scrolling the page or the field moves it rigidly with the text; only real caret movement glides. It's drawn in a closed shadow root clipped to the field and any scrolling ancestors. Instead of sitting in the top layer at max `z-index` unconditionally, the overlay matches the field's stacking layer: it stays in the normal layer at the field's root stacking-context `z-index` (so tooltips, hover cards, popovers and modals painted above the field cover the caret natively, even when `pointer-events: none`), and only promotes itself to a manual `popover` when the field itself is inside a top-layer element (`:modal`, `:popover-open`, `:fullscreen`). A popover has a `::backdrop`, and a page rule written as plain `::backdrop { … }` for its dialogs would paint it over the whole page, so a rule inside the shadow root (`:host::backdrop`) hides it. The injected menu does the same. For overlays that share the field's stacking context or `z-index` (sticky headers, dropdowns inside a modal, same-`z-index` hover cards), `elementsFromPoint` trims the caret's clip box vertically or hides it immediately while covered.

The overlay is also CSS-anchored (`position-anchor`) to whatever element has focus, and the caret is drawn relative to it. Chrome scrolls anchored elements together with their anchor, so when the page or a scroll container scrolls, the caret moves in step with the text. It doesn't wait for the script's next frame, which on busy sites made it trail behind and catch up as if eased.

It leaves the native caret alone where it can't, or shouldn't, take over:

- `number` inputs, which don't expose `selectionStart`. A field that turns into one after it has focus gets its native caret back.
- Editors that hide the caret to draw their own (CodeMirror, Monaco, Ace). claude.ai's message box is the exception (see below).
- Read-only fields.

### Right-to-left text

In left-to-right text the caret sits at the left edge of the character after it. Where right-to-left text (Hebrew, Arabic, ...) meets left-to-right text, the characters on either side of an offset aren't next to each other on screen, so that offset has two possible places, and Chrome picks one by the bidi levels of the text around it. The common case is Hebrew typed into a plain search box. The field is left-to-right, so at offset 0 Chrome puts the caret at the left end of the line, while the first letter is at the right end.

Chrome doesn't expose bidi levels, so `content.js` resolves them itself, with the whole Unicode Bidirectional Algorithm (UAX #9): explicit embeddings, overrides and isolates (X1-X10), weak and neutral types, bracket pairs (N0), and the removed controls taking the level of the character after them, as ICU does. CSS `direction` and `unicode-bidi` count too: on the field they set the paragraph (and `bidi-override` turns every character to that direction), and on an inline element in a contenteditable they become the control characters CSS Writing Modes maps them to (`embed` is RLE/LRE...PDF, `isolate` is RLI/LRI...PDI, `plaintext` is FSI...PDI), put around the element's text before levels are resolved. It splits the caret's line into runs the way Chrome's layout does (spaces before a soft wrap hang at the line's end in a run of their own), puts them in visual order, and follows Blink's `BidiAdjustment::AdjustForInlineCaretPositionResolution` step by step to choose the run and side. The x positions still come from the mirror's (or the contenteditable's) own rects. Text with no right-to-left characters, in a left-to-right field, takes the old path untouched.

A few things about where Chrome draws the caret, which hold in left-to-right text too:

- Spaces that run past the edge of a wrapping line (`pre-wrap` textareas and contenteditables) hang there, and Chrome keeps the caret inside the box instead of following them: one pixel in from the content edge of a textarea, and from the border edge of a contenteditable.
- At a soft wrap with no space to hang (a hyphen, between CJK characters, `word-break: break-all`), a collapsed range reports the end of the upper line, but Chrome draws the caret at the start of the next line. In a contenteditable, collapsed spaces at a soft wrap have zero-width rects on both lines and don't count as part of either.
- After typing or deleting, Chrome leans the caret toward the text just typed (upstream) at a bidi boundary, where after an arrow key it leans toward the next character. The `input` event marks the caret as typed for the next draw.
- Up and Down keep the caret on the line they move to, even when they land on the offset where that line wraps. The keydown aims the soft-wrap choice one line above or below the drawn caret.
- Password dots are neutral, whatever letters they stand for.

Known limits: right next to a typed embedding or mark control (LRE, RLE, LRO, RLO, PDF, LRM, RLM, ALM), Chrome sometimes picks the other side of the invisible character, with no rule found that matches all cases (23 of 1,728 positions in a matrix of every control between every pair of letter types). A long run of hanging spaces after Latin text in an rtl textarea is off at the first space. Offsets inside a grapheme (between an Arabic letter and its harakat, or inside an emoji) in a contenteditable aren't reachable with the keyboard and aren't matched.

### Email fields

Chrome doesn't expose the caret position in `<input type="email">` either (`selectionStart` is `null`). The text you edit and the field's value can differ: Unicode domains are stored as punycode, and spaces get trimmed. Switching the field to `text` just to read the caret doesn't work, since changing to a type with a caret position moves the caret to the start.

So while an email field has focus, it gets a made-up type, `smooth-caret-email`, which Chrome treats as plain text. It's `type="email"` again as soon as focus leaves. Switching to another tab or window doesn't count as focus leaving. A field that already had focus when the extension started (a page that focuses its email field as it loads) is swapped then. The page shouldn't notice:

- **Styles**: every stylesheet rule that targets `[type="email"]` is rewritten in place to `:is([type="email"], [data-smooth-caret-email])`, and the field wears that tag while it's swapped. `:focus`, `:invalid`, `:not([type="email"])` and the cascade order all behave as before. The type is made up rather than `text` so the page's `[type="text"]` rules don't start applying. Stylesheets from another origin can't be read, so their email rules can't be rewritten. To catch those, the field's computed styles are compared before and after the swap. If any of them changed, or a transition started, the swap is undone and that field stays an email field, with its native caret, for the rest of the page's life.
- **Validation**: a hidden, real email input checks the value on every edit (with the field's `multiple`, `required` and `pattern`). Its verdict, with Chrome's own message, becomes the field's custom validity, so `:invalid`, `checkValidity()` and the bubble when Enter submits a bad address work as before. If the page already sets its own message on the field, validity is left to the page. A text field checks `pattern` against the raw text (trailing space included) and against a whole `multiple` list at once, where an email field checks each trimmed address. So while it's swapped, the field's `pattern` attribute is loosened to allow spaces around each address, and the page's own pattern goes back when focus leaves. Any address the loose pattern lets through that the real one wouldn't is caught by the hidden input's check.
- **Value**: printable ASCII — spaces included — stays swapped so typing or pasting a space doesn't drop the smooth caret. `extension/page.js` trims spaces from `value` (and a `formdata` listener trims form submissions) the way Chrome's email sanitization does, while `content.js` still measures the untrimmed text so the caret lands after typed spaces. Unicode domains and punycode (`xn--`) need Chrome's conversion, so when non-ASCII text is typed, pasted or dropped, the field goes back to being an email field first (on `beforeinput`), and Chrome converts it as usual with the native caret taking over until focus leaves. The same happens after the fact for text from an input method or a value set from script. A field whose value already has a punycode domain (`xn--`) isn't swapped at all.
- **Scripts**: `extension/page.js` runs in the page's own world (`"world": "MAIN"`, at `document_start`), where it makes a tagged field's `type` property return `"email"` and trims spaces on its `value` property. Setting `type` to `"email"` does nothing, as on a real email field: React 19 sets every input's type on every render, which would otherwise end the swap at the first keystroke. `getAttribute('type')`, `[type="email"]` queries and attribute observers still see the swap while the field has focus. A page that puts the attributes back ends the swap: libraries that morph the DOM (Phoenix LiveView, Livewire) do on every update, so that field is left to Chrome from then on.

The swap moves the caret to the start, so it's put back where Chrome would have put it. Tab selects everything. Otherwise it goes back where it was the last time the field had focus, or to the end if the page changed the value since. A mouse press on the field places the caret itself, so nothing is put back then: an old selection put back first would keep the press from placing it.

### claude.ai

claude.ai's message box hides Chrome's caret (`caret-color: transparent` on `[data-text-editor]`) and draws its own: a `[data-caret]` in a `[data-text-editor-layer]` next to the text, moved by its script. Up to 1.0.5 the extension took that for an editor like CodeMirror and stayed out, so there was no smooth caret on claude.ai or in the Claude app. Unlike CodeMirror, the box is a plain contenteditable whose text and selection are Chrome's own, so the extension draws the caret there like in any contenteditable, in the text's color, and hides claude.ai's caret while it does (opacity, so it keeps the box claude.ai's script measures). If claude.ai renames these attributes, nothing matches and its own caret carries on.

### Google Docs

Docs paints its document on a canvas and draws its own cursor, `.kix-cursor`, whose `.kix-cursor-caret` is a left border. There's no field to measure, so the extension styles Docs' cursor instead. It gets a CSS transition whose `linear()` timing curve is sampled from the same animation code, so every easing mode and glide time behaves the same as elsewhere. Your width, color, rainbow and blink settings apply too. Only your own cursor is touched: Docs gives it the `docs-text-ui-cursor-blink` class while the document has focus, and the extension tags it with `data-smooth-caret` so the styles stay on while you type and that class is gone. Collaborators' cursors keep their colors. Docs scrolls its editor to follow the cursor, so the transition switches off while it scrolls, and the cursor moves with the text instead of trailing it. If Google renames these classes, nothing matches and Docs' own cursor carries on unchanged.

## Tests

Serve the repo's root:

```bash
python3 -m http.server 8765
```

- `dev/test/index.html` is a torture page: weird padding, wrappers with no field padding, right/center alignment, password, horizontal scroll, `transform: scale`, wrapping textareas with tabs and emoji, textareas set to `white-space: pre-line`, `normal` and `nowrap` (Chrome still shows every space in those, as on Google's search box), a textarea inside a scroller, textareas a fraction of a pixel wide (Google Forms' paragraph field among them, with and without scrollbars that take up room), a closed shadow root, a modal dialog, a rich contenteditable and a stand-in for claude.ai's message box. It runs `content.js` as a page script with `chrome.*` stubbed. Run `runChecks()` in the console. For every caret position in every field, it asks the extension where the caret is, then asks Chrome (`document.caretPositionFromPoint(...).getClientRect()`) which offset is at that point and where Chrome would draw it. Positions in spaces that hang past a wrapping textarea's edge are skipped: Chrome keeps its caret inside the box there, which `caretPositionFromPoint` can't see, and `check-rtl.mjs` covers those against Chrome's own caret. Current result: 2,407 positions, 0 mismatches, worst error 0.21px. `runWidthChecks()` steps the fraction-of-a-pixel textareas through 501 widths each, 0.13px apart, and does the same round trip at every word's start. Current result: 87,282 positions (1,173 hanging spaces skipped), 0 mismatches, worst error 0.006px. With the mirror sized from `clientWidth`, as it was up to 1.0.4, 1,183 of those were off, by up to 220px. `runEmailChecks()` checks that a focused email field looks, validates and reports its type and value the same with the extension on as off, that `focus()` puts its caret back, that setting its type to `"email"` while it's focused (as React does) keeps the swap, and that it's a plain email field again after blur. It also checks the cases where the field has to stay with Chrome: spaces or a Unicode domain typed in, a value with spaces set from script, a page that puts the attributes back, and a style rule that doesn't follow the swap. And that a field that already had focus is swapped, and that a mouse press doesn't bring an old selection back. `runPageChecks()` checks that a page's `::backdrop` rule doesn't show the overlay's backdrop, and that a field that turns into a number field after focus gets its native caret back. `await runBlurChecks()` checks that when focus leaves for a button, the caret fades out where it was instead of in the page's top-left corner. `runClaudeChecks()` checks that the extension takes over the caret in claude.ai's message box, in the text's color, hides claude.ai's own caret only while it does, hides the browser's caret that claude.ai brings back on the caret's line (with an animation that sets `caret-color` on that line), and still stays out of other editors that hide their caret. `runOverlayChecks()` checks stacking-context `z-index` matching, top-layer promotion only inside modal dialogs/popovers, and full and partial vertical clipping behind same-layer overlays (without hiding behind transparent containers, higher-`z-index` overlays handled natively, closed shadow hosts, or highlighted spans inside contenteditable).
- `dev/test/rtl.html` has right-to-left and mixed-direction text: Hebrew and Arabic in fields that say `dir="rtl"` and in plain ones that don't, English and numbers inside Hebrew, `dir=auto`, long inputs that scroll sideways, wrapping textareas and contenteditables. In bidi text one point can be two caret offsets, so a `caretPositionFromPoint` round trip can't check it. `node dev/test/check-rtl.mjs` (with the server above running) checks it against Chrome's own caret instead: it turns that caret red, puts it at every offset in every field, screenshots the field in headless Chrome, and compares the red line with where the extension would draw. It also has typed bidi controls (embeddings, overrides, isolates), CSS `unicode-bidi` on fields and on spans, emoji and flags, brackets, numbers, password fields, runs of spaces at a soft wrap, and contenteditables wrapping at hyphens, CJK and `break-all`. Current result: 2,228 positions in 54 fields, 0 mismatches, worst error 1.3px (Chrome nudges its 1px caret inside the line at the right edge). Before 1.0.11, 418 of the first 856 were off, by up to 679px; with 1.0.11's first right-to-left fix, 302 of the rest were still off, by up to 414px.
- `dev/test/docs.html` mocks Google Docs' cursor markup. Type in it to watch the cursor glide, or run `await runDocsChecks()` to check the transition curve, which cursor gets styled, and the scrolling and off-switch behavior.
- `dev/test/popup.html` previews the popup outside the extension.
- `dev/test/inject.html` runs `smooth-caret.js` on a page with a strict Content-Security-Policy.

## Publishing an update

1. Bump `version` in `extension/manifest.json`. The Chrome Web Store won't take a version it has already seen.
2. If you changed `extension/` or `dev/inject/`, rebuild `smooth-caret.js` (see above).
3. Package it:

   ```bash
   dev/package.sh
   ```

   That writes `dev/store/smooth-caret-<version>.zip`, with `manifest.json` at the root of the zip.
4. In the [developer dashboard](https://chrome.google.com/webstore/devconsole), open Smooth Caret, go to **Package**, click **Upload new package** and pick the zip. Then click **Submit for review**.

The listing text, permission justifications and privacy answers are in `dev/store/LISTING.md`. The store images are rendered from the pages in `dev/store/art/`. The screenshots show the real popup, so if the popup changes, re-render them and upload the new ones on the **Store listing** tab:

```bash
node dev/store/art/render.mjs
```
