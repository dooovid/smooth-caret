# Chrome Web Store listing

Everything the developer dashboard asks for, tab by tab. Paste the text in the boxes as it is.

## Package

Upload `dev/store/smooth-caret-<version>.zip`, made by `dev/package.sh`.

## Store listing tab

**Title** and **summary** come from the package, in `extension/_locales/<language>/messages.json` (`appName`, `appDesc`), and can't be edited in the dashboard. In English:

- Title: `Smooth Caret – Smooth Cursor & Typing Animation for Any Site`
- Summary: `A smooth cursor for every website: your text cursor glides as you type, like in Microsoft Word. Set its speed, width and color.`

Most people search for "smooth cursor" (it's what competing extensions are called), not "caret". So the title keeps the brand first, then has "Smooth Cursor" as an exact phrase. The description says "cursor" throughout and explains "caret" once. Don't make "Smooth Cursor" the brand itself: that's competitors' name, and the store treats copying one as misleading. Every translated title keeps "Smooth Caret – Smooth Cursor" in English, for people who search in English whatever their language, and adds the phrase in that language.

The store's keyword-spam rule (Yellow Argon) rejects lists of sites or brands, and any keyword repeated more than 5 times. So the descriptions name kinds of fields instead of sites, mention Word once as a comparison, and use the word for "cursor" at most 3 times. Limits: title 75 characters, summary 132.

**Description**, one file per language in `dev/store/descriptions/` (`en.txt` for English). Paste each into that language's Description box.

**Languages.** The package has 20: `en` (default), `es`, `pt_BR`, `pt_PT`, `fr`, `de`, `it`, `ru`, `uk`, `pl`, `tr`, `ja`, `ko`, `zh_CN`, `zh_TW`, `id`, `vi`, `ar`, `he`, `fa`. Once the zip with `_locales` is uploaded, the Store listing tab has a language menu at the top. Pick each language and paste its `descriptions/<code>.txt`. Screenshots and promo tiles are shared by all languages unless you add per-language ones. The popup is translated too, from the same `messages.json` files, and each description names the settings (Glide, Easing and its four choices, Width, Blink, Match text, Rainbow) in the popup's own words, so the listing and the popup agree. To change the copy, edit those `messages.json` and `.txt` files directly, within the limits above, and run `node dev/test/check-popup.mjs --static`: it checks the limits, the 3-times rule for each language's word for "cursor", and that every description still uses the popup's setting names.

**Category:** Functionality & UI (under Make Chrome Yours)

**Language:** English (the default; the other languages come from the package)

**Graphic assets** (all in `dev/store/`)

| Field | File |
| --- | --- |
| Store icon (128×128) | `icon-128.png` |
| Screenshots (1280×800, up to 5) | `screenshot-1.png`, `screenshot-2.png`, `screenshot-3.png`, in that order |
| Small promo tile (440×280) | `promo-small.png` |
| Marquee promo tile (1400×560) | `promo-marquee.png` |
| YouTube video | leave empty |

**Additional fields**

- Official URL: leave as None. It needs a domain verified in Google Search Console.
- Homepage URL: `https://github.com/dooovid/smooth-caret`
- Support URL: `https://github.com/dooovid/smooth-caret/issues`
- Mature content: off

## Privacy tab

**Single purpose description**

```text
Smooth Caret replaces the text caret in web page text fields with a smoothly animated one that glides to each new caret position, with settings for its speed, easing, width and color.
```

**Permission justifications**

storage:

```text
Saves the user's caret settings (on/off, sites they turned it off for, glide time, easing, width, color, blink, rainbow) in chrome.storage.local, so every tab uses them and they survive restarts. Nothing is synced or sent anywhere.
```

activeTab:

```text
When the user opens the toolbar popup, the extension reads the current tab's URL to get its hostname, so the popup can show an "On <site>" switch that turns the caret off for that site. It uses no other tab access.
```

Host permission (the dashboard lists the content script's <all_urls> match here):

```text
The extension draws its caret in whatever text field the user is typing in, so its content script has to run on every site. It runs in all frames, including about:blank and srcdoc frames, because many rich text editors (email composers, CMS and forum editors) put their editable area in an iframe. The script only reads the focused field's text layout and caret position, in memory, to draw the caret on top of it. Email fields don't report their caret position, so while one has focus the script treats it as a plain text field and keeps the page's styles and validation as they were. A second, small script runs in the page's own context only so the page's code still sees an email field. Neither makes network requests or sends data anywhere.
```

**Are you using remote code?** No, I am not using remote code.

**Data usage**

- What user data do you plan to collect? Tick **none** of the boxes. The extension sends nothing off the device. It does read the focused field's text locally, which is why there's a privacy policy below.
- Tick all three certifications: you don't sell or transfer user data to third parties, you don't use it for anything unrelated to the single purpose, and you don't use it for creditworthiness or lending.

**Privacy policy URL**

```text
https://github.com/dooovid/smooth-caret/blob/main/PRIVACY.md
```

## Distribution tab

- Payments: Free of charge
- Visibility: Public
- Distribution: all regions

## Test instructions tab

```text
No account or setup needed. After installing, click into any text field (for example the search box on google.com, or a comment box), then type, click around and use the arrow keys: the caret glides to each new position instead of jumping. It works the same way in a Google Docs document. Click the toolbar icon to open the settings popup. It has its own test field at the top, and every change applies live in that field and in every open tab.
```
