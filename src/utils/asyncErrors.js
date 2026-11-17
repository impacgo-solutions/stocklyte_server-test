'use strict';
// Express 4 does not catch rejected promises from async route handlers. An
// uncaught DB error in any handler became an unhandledRejection, and index.js
// exits the process on those — one bad request took the API down for every
// tenant. This patches Express's Layer so a rejected promise (or sync throw)
// from any handler is forwarded to next(err) and reaches the error middleware.
// Must be required before routes handle traffic (index.js requires it first).
const Layer = require('express/lib/router/layer');

const original = Layer.prototype.handle_request;

Layer.prototype.handle_request = function handleRequestWithAsync(req, res, next) {
  const fn = this.handle;
  // Error-handling middleware (4 args) keeps Express's own behaviour.
  if (fn.length > 3) return original.call(this, req, res, next);
  try {
    const result = fn(req, res, next);
    if (result && typeof result.then === 'function') {
      result.then(undefined, (err) => next(err || new Error('Request failed')));
    }
  } catch (err) {
    next(err);
  }
};
