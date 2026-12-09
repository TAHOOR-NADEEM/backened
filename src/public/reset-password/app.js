// Reset page: A5 on load, A6 on submit. A separate file because the CSP blocks inline scripts.
(function () {
  'use strict';

  var API = '/api/v1/auth';
  var $ = function (id) { return document.getElementById(id); };
  var show = function (id) { $(id).hidden = false; };
  var hide = function (id) { $(id).hidden = true; };

  var token = new URLSearchParams(window.location.search).get('token') || '';
  // Keep the token out of the address bar and browser history once it is read.
  if (window.history && window.history.replaceState) {
    window.history.replaceState(null, '', window.location.pathname);
  }

  function request(method, path, body) {
    return fetch(API + path, {
      method: method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Client': 'cipher-web' },
      body: body ? JSON.stringify(body) : undefined,
    })
      .then(function (res) { return res.json(); })
      .catch(function () {
        return { success: false, error: { code: 'NETWORK_ERROR', message: 'Cannot reach the server. Please try again.' } };
      });
  }

  // RESET_TOKEN_INVALID: already used, or replaced by a newer link (each request keeps only the newest).
  var INVALID_LINK_MESSAGE =
    'This link is no longer valid. If you asked for more than one link, open the newest email. ' +
    'If you already changed your password, log in with the new one.';

  function showInvalid(message) {
    hide('loading');
    hide('form');
    $('invalid-message').textContent = message || 'Link expired, request a new one.';
    show('invalid');
  }

  function clearErrors() {
    $('newPassword-error').textContent = '';
    $('confirmPassword-error').textContent = '';
    hide('form-error');
  }

  // A5: validate the link on load.
  if (!token) {
    showInvalid('This reset link is not valid. Request a new one.');
  } else {
    request('GET', '/reset-password/validate?token=' + encodeURIComponent(token)).then(function (res) {
      if (!res.success) {
        var code = res.error && res.error.code;
        if (code === 'RESET_TOKEN_EXPIRED') {
          showInvalid('Link expired, request a new one.');
        } else if (code === 'RESET_TOKEN_INVALID') {
          showInvalid(INVALID_LINK_MESSAGE);
        } else {
          showInvalid(res.error && res.error.message);
        }
        return;
      }
      hide('loading');
      $('email').textContent = res.data.email;
      show('form');
      $('newPassword').focus();
    });
  }

  // A6: submit the new password.
  $('form').addEventListener('submit', function (event) {
    event.preventDefault();
    clearErrors();

    var newPassword = $('newPassword').value;
    var confirmPassword = $('confirmPassword').value;
    if (!newPassword) {
      $('newPassword-error').textContent = 'Password is required';
      return;
    }
    if (newPassword !== confirmPassword) {
      $('confirmPassword-error').textContent = 'Passwords do not match';
      return;
    }

    $('submit').disabled = true;
    request('POST', '/reset-password', { token: token, newPassword: newPassword }).then(function (res) {
      $('submit').disabled = false;

      if (res.success) {
        hide('form');
        $('done-message').textContent = res.data.message;
        if (res.data.accountType === 'user') {
          show('done-user');
        } else {
          $('login-link').href = document.body.getAttribute('data-login-url');
          show('done-web');
        }
        show('done');
        return;
      }

      var error = res.error || {};
      if (error.code === 'RESET_TOKEN_EXPIRED') {
        showInvalid('Link expired, request a new one.');
      } else if (error.code === 'RESET_TOKEN_INVALID') {
        showInvalid(INVALID_LINK_MESSAGE);
      } else if (error.fields && error.fields.newPassword) {
        $('newPassword-error').textContent = error.fields.newPassword;
      } else {
        $('form-error').textContent = error.message || 'Something went wrong. Please try again.';
        show('form-error');
      }
    });
  });
})();
