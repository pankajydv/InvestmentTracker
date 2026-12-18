const https = require('https');

const REQUEST_TIMEOUT_MS = 30_000;

function boundRequest(req) {
  // Socket inactivity timeouts do not cover DNS, connection setup, or trickling bodies.
  const timer = setTimeout(() => {
    const error = new Error(`Provider request timed out after ${REQUEST_TIMEOUT_MS}ms`);
    error.code = 'ETIMEDOUT';
    req.destroy(error);
  }, REQUEST_TIMEOUT_MS);
  timer.unref();

  const clearDeadline = () => clearTimeout(timer);
  req.once('error', clearDeadline);
  req.once('close', clearDeadline);
  req.once('response', (res) => {
    res.once('end', clearDeadline);
    res.once('close', clearDeadline);
  });
  return req;
}

function get(url, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  return boundRequest(https.get(url, options, callback));
}

function request(options, callback) {
  return boundRequest(https.request(options, callback));
}

function fetchWithTimeout(url, options = {}) {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  return fetch(url, { ...options, signal });
}

module.exports = { get, request, fetchWithTimeout, REQUEST_TIMEOUT_MS };
