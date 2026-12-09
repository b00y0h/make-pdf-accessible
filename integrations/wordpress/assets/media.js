/**
 * Media Library: a "Make accessible" button that appears once files are selected, in the list
 * view (beside Bulk actions) and in the grid view's Bulk select mode (beside Delete permanently).
 */
(function () {
  'use strict';
  var config = window.makePdfAccessibleMedia;
  if (!config) {
    return;
  }

  function label(count) {
    return count === 1
      ? config.labelOne
      : config.labelMany.replace('%d', String(count));
  }

  function makeButton() {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-primary make-pdf-accessible-selected';
    // .button sets display, which beats the hidden attribute.
    button.style.display = 'none';
    return button;
  }

  // --- list view --------------------------------------------------------------------------
  function listView() {
    var form = document.getElementById('posts-filter');
    var apply = document.getElementById('doaction');
    var select = document.getElementById('bulk-action-selector-top');
    if (!form || !apply || !select) {
      return;
    }
    var button = makeButton();
    apply.parentNode.insertBefore(button, apply.nextSibling);

    function checked() {
      return form.querySelectorAll('#the-list input[name="media[]"]:checked')
        .length;
    }
    function update() {
      var count = checked();
      button.style.display = count === 0 ? 'none' : '';
      button.textContent = label(count);
    }
    form.addEventListener('change', update);
    form.addEventListener('click', function (event) {
      if (
        event.target.closest &&
        event.target.closest('#cb-select-all-1, #cb-select-all-2')
      ) {
        setTimeout(update, 0);
      }
    });
    button.addEventListener('click', function () {
      select.value = 'make_pdf_accessible';
      apply.click();
    });
    update();
  }

  // --- grid view --------------------------------------------------------------------------
  function post(ids) {
    var form = document.createElement('form');
    form.method = 'post';
    form.action = config.sendUrl;
    var fields = {
      action: 'make_pdf_accessible_submit_many',
      _wpnonce: config.nonce,
    };
    Object.keys(fields).forEach(function (name) {
      var input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = fields[name];
      form.appendChild(input);
    });
    ids.forEach(function (id) {
      var input = document.createElement('input');
      input.type = 'hidden';
      input.name = 'ids[]';
      input.value = String(id);
      form.appendChild(input);
    });
    document.body.appendChild(form);
    form.submit();
  }

  function gridView() {
    var media = window.wp && window.wp.media;
    var frame = media && media.frame;
    if (!frame || !frame.state) {
      return;
    }
    var button = makeButton();
    var placed = false;

    function selection() {
      var state = frame.state();
      return state && state.get ? state.get('selection') : null;
    }
    function pdfIds() {
      var chosen = selection();
      if (!chosen) {
        return [];
      }
      return chosen
        .filter(function (model) {
          return model.get('mime') === 'application/pdf';
        })
        .map(function (model) {
          return model.get('id');
        });
    }
    function update() {
      if (!placed) {
        var anchor = document.querySelector(
          '.media-toolbar .delete-selected-button'
        );
        if (!anchor) {
          return;
        }
        anchor.parentNode.insertBefore(button, anchor);
        placed = true;
      }
      var selecting = frame.isModeActive && frame.isModeActive('select');
      var count = pdfIds().length;
      button.style.display = !selecting || count === 0 ? 'none' : '';
      button.textContent = label(count);
    }
    button.addEventListener('click', function () {
      var ids = pdfIds();
      if (ids.length) {
        button.disabled = true;
        post(ids);
      }
    });
    frame.on('select:activate select:deactivate', function () {
      setTimeout(update, 0);
    });
    var chosen = selection();
    if (chosen) {
      chosen.on('add remove reset', update);
    }
    setTimeout(update, 0);
  }

  // The grid view's media frame is built in a jQuery ready callback, which can run after the
  // window's load event, so wait for the frame (up to 10 s) before adding the button.
  function whenFrame(callback, triesLeft) {
    var media = window.wp && window.wp.media;
    if (media && media.frame && media.frame.state) {
      callback();
    } else if (triesLeft > 0) {
      setTimeout(function () {
        whenFrame(callback, triesLeft - 1);
      }, 100);
    }
  }

  function start() {
    if (document.getElementById('posts-filter')) {
      listView();
    } else {
      whenFrame(gridView, 100);
    }
  }
  if (document.readyState === 'complete') {
    start();
  } else {
    window.addEventListener('load', start);
  }
})();
