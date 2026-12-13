'use strict';

// Trusted main only. Brand failures only before any native spawn attempt.
// Neither serialized error fields nor renderer assertions establish this proof.
const proofs = new WeakSet();

function notStarted(code) {
  if (typeof code !== 'string') throw new TypeError('Native launch error code must be a string');
  const error = new Error('Native helper was not started.');
  error.code = code;
  proofs.add(error);
  return Object.freeze(error);
}

function wasNotStarted(error) { return proofs.has(error); }

module.exports = Object.freeze({ notStarted, wasNotStarted });
