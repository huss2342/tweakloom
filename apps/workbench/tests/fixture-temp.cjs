'use strict';

const { realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');

// Windows runners may pass a DOS short path in TEMP. Resolve the fixture
// parent before constructing inputs for code that requires ordinary paths.
function fixtureTempDirectory() {
  return realpathSync.native(tmpdir());
}

module.exports = { fixtureTempDirectory };
