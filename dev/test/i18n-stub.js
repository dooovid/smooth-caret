// A stand-in for chrome.i18n.getMessage, for pages that show the real popup
// outside the extension (dev/test/popup.html, dev/store/art/popup-frame.html).
// It reads extension/_locales/<locale>/messages.json the way Chrome does:
// the locale, then its language without the region (pt_BR, then pt), then
// the default, en. $NAME$ placeholders take their content, $1 the
// substitution, and $$ is a dollar sign.
//
//   chrome.i18n = smoothCaretI18n('../../extension/', 'ja');
// eslint-disable-next-line no-unused-vars
function smoothCaretI18n(extensionUrl, locale = 'en') {
  const load = (code) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', `${extensionUrl}_locales/${code}/messages.json`, false);
    try {
      xhr.send();
      return xhr.status < 300 || xhr.status === 0 && xhr.responseText ? JSON.parse(xhr.responseText) : {};
    } catch {
      return {};
    }
  };
  const chain = [...new Set([locale, locale.split('_')[0], 'en'])].map(load);
  return {
    getMessage(key, subs) {
      const entry = chain.map((m) => m[key]).find(Boolean);
      if (!entry) return '';
      const args = subs === undefined ? [] : [].concat(subs).map(String);
      const fill = (text) => text.replace(/\$(\d)/g, (_, i) => args[i - 1] ?? '');
      return entry.message
        .replace(/\$([A-Za-z0-9_@]+)\$/g, (m, name) => {
          const p = entry.placeholders?.[name.toLowerCase()];
          return p ? fill(p.content) : m;
        })
        .replace(/\$\$/g, '$');
    },
    getUILanguage: () => locale.replace('_', '-'),
  };
}
