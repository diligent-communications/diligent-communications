// The locked frame's own script: the one script that touches a mail's HTML.
// It runs in a sandboxed frame with an origin of its own that matches no
// other, so it cannot reach the page, its storage or its cookie; the frame's
// rules in `_headers` let it load no script but this file, connect nowhere,
// send no form, and load outside pictures only from the page the person's tap
// opens. It takes one message from the page that made it: a mail's HTML as
// Gmail sent it, base64url, with its character set. It decodes it, takes out
// every element that could run, load or move anything, and shows the rest.
// Then it tells the page its height, how many pictures the mail has and how
// many things the frame's rules held back.
(function () {
  'use strict';
  var FROM = 'diligent-mail-frame';
  // Elements taken out whole, with all they hold.
  var REMOVED = ['script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal', 'form', 'base', 'link', 'meta', 'audio', 'video', 'source', 'track'];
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
    window.parent.postMessage({ from: FROM, kind: 'shown', height: height(), pictures: document.images.length, blocked: blocked }, '*');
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

  // Takes out what could run, load or move anything, and makes every link
  // open a new tab with no opener and no referrer.
  function clean(doc) {
    REMOVED.forEach(function (tag) {
      Array.prototype.forEach.call(doc.querySelectorAll(tag), function (node) {
        node.remove();
      });
    });
    Array.prototype.forEach.call(doc.querySelectorAll('*'), function (node) {
      Array.prototype.slice.call(node.attributes).forEach(function (attribute) {
        var name = attribute.name.toLowerCase();
        if (name.indexOf('on') === 0 || name === 'formaction' || name === 'action' || name === 'ping' || name === 'srcdoc') {
          node.removeAttribute(attribute.name);
        }
      });
      if (node.tagName === 'A' || node.tagName === 'AREA') {
        var href = (node.getAttribute('href') || '').trim();
        if (/^(https?:|mailto:)/i.test(href)) {
          node.setAttribute('target', '_blank');
          node.setAttribute('rel', 'noopener noreferrer');
        } else if (href.charAt(0) !== '#') {
          node.removeAttribute('href');
        }
      }
    });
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
    clean(doc);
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

  window.parent.postMessage({ from: FROM, kind: 'ready' }, '*');
})();
