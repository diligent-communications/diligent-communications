// The locked frame's own script: the one script that touches a mail's HTML.
// It runs in a sandboxed frame with an origin of its own that matches no
// other, so it cannot reach the page, its storage or its cookie; the frame's
// rules in `_headers` let it load no script but this file, connect nowhere,
// send no form, and load outside pictures only from the page the person's tap
// opens. It takes one message from the page that made it: a mail's HTML as
// Gmail sent it, base64url, with its character set. It decodes it, takes out
// every element that could run, load or move anything, and shows the rest.
// Then it tells the page its height, how many pictures the mail has and how
// many things the frame's rules held back. Escape tells the page only which
// intent was pressed. Everything the frame says carries the
// one-time value the page put in this frame's address, so the page hears this
// frame and no document the frame could be moved to.

// Elements taken out whole, with all they hold, by their name in any case and
// any namespace: what runs, loads, frames, sends, or, as SVG's animations,
// could set a link after this cleaning.
var MAIL_REMOVED = ['script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal', 'form', 'base', 'link', 'meta', 'audio', 'video', 'source', 'track', 'set', 'animate', 'animatemotion', 'animatetransform', 'discard'];
var MAIL_HTML = 'http://www.w3.org/1999/xhtml';

// Whether an attribute is a link: `href` or any `…:href`, such as
// `xlink:href`, in any case and any namespace.
function mailLinkAttribute(attribute) {
  var local = String(attribute.localName || attribute.name).toLowerCase();
  var name = String(attribute.name).toLowerCase();
  return local === 'href' || name === 'href' || name.slice(-5) === ':href';
}

// Takes out of a parsed mail what could run, load or move anything. A link
// stays only on an HTML `a` or `area` whose address is the web's or mail's,
// and then opens a new tab with no opener and no referrer; every other link,
// on any element in any namespace, an SVG or MathML anchor among them, is
// taken away, so nothing in the mail can open a page inside this frame.
function cleanMail(doc) {
  Array.prototype.forEach.call(doc.querySelectorAll('*'), function (node) {
    var tag = String(node.localName || node.tagName || '').toLowerCase();
    if (MAIL_REMOVED.indexOf(tag) !== -1) {
      node.remove();
      return;
    }
    var htmlLink = node.namespaceURI === MAIL_HTML && (tag === 'a' || tag === 'area');
    Array.prototype.slice.call(node.attributes).forEach(function (attribute) {
      var name = String(attribute.localName || attribute.name).toLowerCase();
      if (name.indexOf('on') === 0 || name === 'formaction' || name === 'action' || name === 'ping' || name === 'srcdoc' || name === 'target') {
        node.removeAttributeNode(attribute);
        return;
      }
      if (!mailLinkAttribute(attribute)) {
        return;
      }
      var href = String(attribute.value || '').trim();
      if (htmlLink && String(attribute.name).toLowerCase() === 'href' && /^(https?:|mailto:)/i.test(href)) {
        return;
      }
      if (htmlLink && String(attribute.name).toLowerCase() === 'href' && href.charAt(0) === '#') {
        return;
      }
      node.removeAttributeNode(attribute);
    });
    if (htmlLink && /^(https?:|mailto:)/i.test(String(node.getAttribute('href') || '').trim())) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
      node.setAttribute('referrerpolicy', 'no-referrer');
    }
  });
}

(function () {
  'use strict';
  var FROM = 'diligent-mail-frame';
  // The value the page made this frame with, from its address's fragment,
  // which never leaves the browser.
  var NONCE = String(window.location.hash || '').slice(1);
  var shown = false;
  var blocked = 0;

  // The mail's own height: the body and its margins. The whole document's
  // height is never less than the frame itself, so measured that way a frame
  // could grow but never shrink.
  function height() {
    var style = window.getComputedStyle(document.body);
    return Math.ceil(document.body.scrollHeight + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0));
  }

  function report() {
    if (!shown) {
      return;
    }
    window.parent.postMessage({ from: FROM, nonce: NONCE, kind: 'shown', height: height(), pictures: document.images.length, blocked: blocked }, '*');
  }

  // What the frame's rules held back: an outside picture, a script, a
  // stylesheet from elsewhere.
  document.addEventListener('securitypolicyviolation', function () {
    blocked += 1;
    report();
  });

  function decode(data, charset) {
    var binary = atob(data.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((data.length + 3) % 4));
    var bytes = new Uint8Array(binary.length);
    for (var index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    var decoder;
    try {
      decoder = new TextDecoder(charset || 'utf-8');
    } catch (unknown) {
      decoder = new TextDecoder('utf-8');
    }
    return decoder.decode(bytes);
  }

  window.addEventListener('message', function (event) {
    // One mail, from the page that made this frame, once.
    if (shown || event.source !== window.parent) {
      return;
    }
    var message = event.data;
    if (message === null || typeof message !== 'object' || message.to !== FROM || typeof message.data !== 'string') {
      return;
    }
    shown = true;
    var html;
    try {
      html = decode(message.data, typeof message.charset === 'string' ? message.charset : null);
    } catch (broken) {
      html = '';
    }
    var doc = new DOMParser().parseFromString(html, 'text/html');
    cleanMail(doc);
    var styles = doc.head === null ? [] : Array.prototype.slice.call(doc.head.querySelectorAll('style'));
    styles.forEach(function (style) {
      document.head.appendChild(document.importNode(style, true));
    });
    var nodes = doc.body === null ? [] : Array.prototype.slice.call(doc.body.childNodes);
    document.body.replaceChildren.apply(
      document.body,
      nodes.map(function (node) {
        return document.importNode(node, true);
      }),
    );
    report();
    // The height again as pictures arrive, or fail.
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(report).observe(document.body);
    }
  });

  // Tab and link activation keep their browser behavior inside the frame.
  // Escape is an intent only. The parent decides whether Mail handles it.
  document.addEventListener('keydown', function (event) {
    if (shown && event.key === 'Escape' && !event.defaultPrevented && !event.repeat &&
        !event.ctrlKey && !event.metaKey && !event.altKey) {
      window.parent.postMessage({ from: FROM, nonce: NONCE, kind: 'escape' }, '*');
    }
  });

  window.parent.postMessage({ from: FROM, nonce: NONCE, kind: 'ready' }, '*');
})();
