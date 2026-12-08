/**
 * Make PDF Accessible screens: runs the free scan on the welcome screen (no account needed)
 * and keeps the setup step's page total and button in step with the PDFs picked.
 */
(function () {
  'use strict';

  var config = window.makePdfAccessibleAdmin;
  if (!config) {
    return;
  }

  // --- the welcome screen's scan ---------------------------------------------------------
  var scan = document.getElementById('mpa-scan');
  if (scan && scan.getAttribute('data-scanned') === '0') {
    var status = document.getElementById('mpa-scan-status');
    var percent = document.getElementById('mpa-scan-percent');
    var bar = document.getElementById('mpa-scan-bar');
    // The three phases share the bar: files, then links, then PDFs outside the library.
    var phases = { files: 0, links: 1, other: 2 };
    var lastLabel = '';

    var show = function (data) {
      var within = data.total ? data.current / data.total : 1;
      var value = Math.min(99, Math.round(((phases[data.phase] + within) / 3) * 100));
      bar.setAttribute('aria-valuenow', String(value));
      bar.firstElementChild.style.width = value + '%';
      percent.textContent = value + '%';
      if (data.label !== lastLabel) {
        lastLabel = data.label;
        status.textContent = data.label + '…';
      }
    };

    var step = function (phase, offset) {
      return window
        .fetch(config.restUrl, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': config.nonce },
          body: JSON.stringify({ phase: phase, offset: offset }),
        })
        .then(function (response) {
          return response.json().then(function (body) {
            if (!response.ok) {
              throw new Error(body && body.message ? body.message : 'HTTP ' + response.status);
            }
            return body;
          });
        })
        .then(function (data) {
          if (data.done) {
            bar.setAttribute('aria-valuenow', '100');
            bar.firstElementChild.style.width = '100%';
            percent.textContent = '100%';
            status.textContent = config.i18n.done;
            window.location.reload();
            return null;
          }
          show(data);
          return step(data.phase, data.offset);
        });
    };

    step('files', 0).catch(function (error) {
      status.textContent = config.i18n.failed + ' ' + error.message;
    });
  }

  // --- the setup step's picker -------------------------------------------------------------
  var form = document.getElementById('mpa-setup');
  if (form) {
    var submit = document.getElementById('mpa-setup-submit');
    var total = document.getElementById('mpa-total');
    var meter = document.getElementById('mpa-meter');
    var boxes = form.querySelectorAll('input[name="ids[]"]');
    var update = function () {
      var pages = 0;
      var count = 0;
      Array.prototype.forEach.call(boxes, function (box) {
        if (box.checked && !box.disabled) {
          pages += parseInt(box.getAttribute('data-pages'), 10) || 0;
          count += 1;
        }
      });
      if (total) {
        total.textContent = String(pages);
      }
      if (meter) {
        meter.style.width = Math.min(100, pages * 2) + '%';
      }
      submit.textContent = count === 0
        ? config.i18n.finish
        : count === 1
          ? config.i18n.makeOne.replace('%d', pages)
          : config.i18n.makeMany.replace('%1$d', count).replace('%2$d', pages);
    };
    Array.prototype.forEach.call(boxes, function (box) {
      box.addEventListener('change', update);
    });
    update();

    // The redirect only applies when a page is made.
    var redirect = document.getElementById('mpa-redirect');
    var policies = form.querySelectorAll('input[name="policy"]');
    var toggle = function () {
      var checked = form.querySelector('input[name="policy"]:checked');
      redirect.hidden = !checked || checked.value === 'replace_pdf';
    };
    Array.prototype.forEach.call(policies, function (radio) {
      radio.addEventListener('change', toggle);
    });
    if (redirect) {
      toggle();
    }
  }
})();
