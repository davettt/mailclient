/**
 * Copies this install's API token to the clipboard, ready to paste into the
 * app's unlock screen. The token itself is never printed.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const file = path.resolve(__dirname, '..', process.env.DATA_DIR || './local_data', 'api-token');
if (!fs.existsSync(file)) {
  console.error(`No token at ${file}. Start the server once to create it.`);
  process.exit(1);
}
if (process.platform === 'darwin') {
  execFileSync('/usr/bin/pbcopy', { input: fs.readFileSync(file, 'utf8').trim() });
  console.log('Access token copied. Paste it into the Mail unlock screen.');
} else {
  console.log(`Copy the token from ${file} into the Mail unlock screen.`);
}
